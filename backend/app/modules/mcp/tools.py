from __future__ import annotations

import uuid
from datetime import date
from typing import Any

from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.api.context import MEMBER_SLUG_PATTERN
from app.modules.handoffs.service import HandoffService
from app.modules.mcp.protocol import McpToolSpec, tool_call_result
from app.modules.members.models import MemberModel
from app.modules.members.service import (
    MemberService,
    parse_member_aliases,
    strip_member_mention_prefix,
)
from app.modules.pipelines.service import PipelineService
from app.modules.releases.models import PushPlanModel, ReleaseModel, ReleaseRequirementModel
from app.modules.repositories.models import RepositoryModel
from app.modules.requirements.models import RequirementModel
from app.modules.requirements.service import RequirementService
from app.modules.reviews.models import ReviewModel
from app.modules.workspaces.models import WorkspaceModel

READONLY_MCP_TOOLS: list[McpToolSpec] = [
    McpToolSpec(
        name="list_team_members",
        title="列出团队成员",
        description="列出局域网共享工作台中的所有成员标识、显示名、常用别名以及当前活跃需求/Workspace 数量。按人查询前如不确定英文标识，可先调用本工具做人名对齐。",
        input_schema={"type": "object", "properties": {}, "additionalProperties": False},
    ),
    McpToolSpec(
        name="query_requirements",
        title="查询团队需求",
        description="按负责人（支持成员标识、显示名或别名，例如 jason / 杰森）、关键词、版本名或状态查询需求清单，聚合返回所属版本、验收项进度以及关联仓库与分支。",
        input_schema={
            "type": "object",
            "properties": {
                "owner": {
                    "type": "string",
                    "description": "可选，按负责人筛选（支持 slug、显示名或别名）",
                },
                "keyword": {
                    "type": "string",
                    "description": "可选，按需求编号、标题或正文模糊检索",
                },
                "release_name": {
                    "type": "string",
                    "description": "可选，按版本号或发布日期筛选（例如 V1.9.24 或 2026-12-30）",
                },
                "status": {
                    "type": "string",
                    "enum": ["active", "unscheduled", "scheduled", "cancelled", "all"],
                    "description": "可选，默认 active（未归档且未取消）",
                },
                "include_archived": {
                    "type": "boolean",
                    "description": "是否包含已归档版本中的需求，默认 false",
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 100,
                    "description": "最多返回条数，默认 30",
                },
            },
        },
    ),
    McpToolSpec(
        name="get_requirement_detail",
        title="获取需求详情",
        description="按需求编号（如 #1234、D-001）或 UUID 读取完整需求正文、逐条验收项状态、前置研发分析摘要、关联 Workspace 仓库分支及同仓碰撞预警。",
        input_schema={
            "type": "object",
            "properties": {
                "key_or_id": {
                    "type": "string",
                    "description": "必填，需求编号（如 #1234 / D-001）或需求 UUID",
                },
            },
            "required": ["key_or_id"],
        },
    ),
    McpToolSpec(
        name="get_release_overview",
        title="获取版本排期与内容总览",
        description="查询即将发布的下个版本或指定版本的完整内容，按发布日期排序返回版本号、发版日、倒计时、关联需求（含各自负责人）、涉及仓库/分支汇总、最新审查结论与推版计划摘要。",
        input_schema={
            "type": "object",
            "properties": {
                "release_name": {
                    "type": "string",
                    "description": "可选，指定版本号或发布日期；留空时默认查询待发布版本",
                },
                "upcoming_only": {
                    "type": "boolean",
                    "description": "是否仅返回未发布且未归档的待发版本；当未指定 release_name 时默认 true",
                },
                "owner": {
                    "type": "string",
                    "description": "可选，仅聚焦该负责人参与的需求（仍返回版本总需求数）",
                },
                "include_archived": {
                    "type": "boolean",
                    "description": "是否包含已归档版本，默认 false",
                },
            },
        },
    ),
    McpToolSpec(
        name="query_workspaces",
        title="查询团队 Workspace",
        description="按负责人、仓库别名或关联需求编号查询活跃的 Workspace 及其挂载仓库和开发分支。",
        input_schema={
            "type": "object",
            "properties": {
                "owner": {
                    "type": "string",
                    "description": "可选，按负责人筛选（支持 slug、显示名或别名）",
                },
                "repository_alias": {
                    "type": "string",
                    "description": "可选，按挂载仓库别名筛选",
                },
                "requirement_key": {
                    "type": "string",
                    "description": "可选，按关联需求编号筛选",
                },
                "include_archived": {
                    "type": "boolean",
                    "description": "是否包含已归档 Workspace，默认 false",
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 100,
                    "description": "最多返回条数，默认 30",
                },
            },
        },
    ),
    McpToolSpec(
        name="check_repo_collisions",
        title="检查跨人同仓碰撞预警",
        description="检查同一仓库或同一需求关联仓库下，团队内并行开发中的其他活跃需求及重叠代码锚点，并标出各自负责人。",
        input_schema={
            "type": "object",
            "properties": {
                "repository_alias": {
                    "type": "string",
                    "description": "可选，指定仓库别名（与 requirement_key 至少填一个）",
                },
                "requirement_key": {
                    "type": "string",
                    "description": "可选，指定需求编号或 UUID（与 repository_alias 至少填一个）",
                },
            },
        },
    ),
    McpToolSpec(
        name="list_agent_handoffs",
        title="查询团队 Agent 交付单",
        description="查询团队成员之间的结构化 Agent 交付单（如 Jason 交付给 Alice 的接口契约、分支改动、Wiki 链接与签收状态），支持按接收/发起成员或状态筛选。",
        input_schema={
            "type": "object",
            "properties": {
                "member": {
                    "type": "string",
                    "description": "可选，按成员（slug/显示名/别名）过滤",
                },
                "box": {
                    "type": "string",
                    "enum": ["inbox", "outbox", "mine", "all"],
                    "description": "可选，查询维度：inbox（收件箱）/ outbox（发出）/ mine / all（默认 all）",
                },
                "status": {
                    "type": "string",
                    "description": "可选，状态过滤（waiting_deploy / pending / accepted / changes_requested / completed）",
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 50,
                    "description": "最多返回条数，默认 20",
                },
            },
        },
    ),
    McpToolSpec(
        name="list_deploy_watches",
        title="查询 CI/CD 与 ArgoCD 部署追踪状态",
        description="查询团队仓库合入 test / staging 后的 CI/CD 构建与 ArgoCD 部署追踪状态（含提交号、阶段状态、摘要与外部链接）。",
        input_schema={
            "type": "object",
            "properties": {
                "owner": {
                    "type": "string",
                    "description": "可选，按触发成员（slug/显示名/别名）筛选",
                },
                "repo_alias": {
                    "type": "string",
                    "description": "可选，按仓库别名筛选",
                },
                "environment": {
                    "type": "string",
                    "description": "可选，按环境筛选（如 test / staging）",
                },
                "status": {
                    "type": "string",
                    "description": "可选，按总状态筛选（watching / succeeded / failed / timeout）",
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 50,
                    "description": "最多返回条数，默认 20",
                },
            },
        },
    ),
]


async def _member_display_map(session: AsyncSession) -> dict[str, str]:
    rows = (await session.scalars(select(MemberModel))).all()
    return {row.slug: (row.display_name or row.slug) for row in rows}


async def _resolve_owner_filter(
    session: AsyncSession, raw_owner: str | None
) -> tuple[str | None, bool]:
    """Resolve slug/display_name/alias to member slug.

    Returns (resolved_slug, unmatched_non_slug) where unmatched_non_slug=True indicates
    the user passed a non-ASCII/non-slug alias that matched no known member.
    """
    if raw_owner is None or not str(raw_owner).strip():
        return None, False
    needle = strip_member_mention_prefix(str(raw_owner))
    if not needle:
        return None, False
    low = needle.lower()
    rows = (await session.scalars(select(MemberModel))).all()
    for row in rows:
        if row.slug.lower() == low:
            return row.slug, False
    for row in rows:
        if (row.display_name or "").strip().lower() == low:
            return row.slug, False
        for alias in parse_member_aliases(row.aliases_json):
            if alias.lower() == low:
                return row.slug, False
    if MEMBER_SLUG_PATTERN.fullmatch(low):
        return low, False
    return None, True


async def _find_requirement_by_key_or_id(
    session: AsyncSession, key_or_id: str
) -> RequirementModel | None:
    needle = key_or_id.strip()
    if not needle:
        return None
    try:
        parsed_uuid = uuid.UUID(needle)
    except ValueError:
        parsed_uuid = None

    stmt = select(RequirementModel).options(selectinload(RequirementModel.acceptance_items))
    if parsed_uuid is not None:
        return (await session.execute(stmt.where(RequirementModel.id == parsed_uuid))).scalar_one_or_none()

    candidates = {needle.lower()}
    stripped = needle.lstrip("#")
    if stripped.isdigit():
        candidates.add(f"#{stripped}")
    return (
        await session.execute(stmt.where(func.lower(RequirementModel.key).in_(candidates)))
    ).scalar_one_or_none()


def _clamp_limit(raw: Any, default: int = 30, maximum: int = 100) -> int:
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return default
    return max(1, min(maximum, value))


async def _tool_list_team_members(session: AsyncSession) -> dict[str, Any]:
    members = await MemberService(session).list_members()
    items = [
        {
            "slug": item.slug,
            "display_name": item.display_name,
            "aliases": item.aliases,
            "active_requirement_count": item.active_requirement_count,
            "active_workspace_count": item.active_workspace_count,
            "last_seen_at": item.last_seen_at.isoformat() if item.last_seen_at else None,
        }
        for item in members
    ]
    if not items:
        text = "当前共享工作台尚未登记任何团队成员。"
    else:
        lines = [f"团队成员共 {len(items)} 人："]
        for item in items:
            alias_text = f"（别名：{', '.join(item['aliases'])}）" if item["aliases"] else ""
            lines.append(
                f"- {item['slug']} / {item['display_name']}{alias_text}："
                f"活跃需求 {item['active_requirement_count']} 个，活跃 Workspace {item['active_workspace_count']} 个"
            )
        text = "\n".join(lines)
    return tool_call_result(text, {"total": len(items), "members": items})


async def _tool_query_requirements(
    session: AsyncSession, args: dict[str, Any]
) -> dict[str, Any]:
    raw_owner = args.get("owner")
    resolved_owner, unmatched = await _resolve_owner_filter(session, raw_owner)
    if unmatched:
        members = await MemberService(session).list_members()
        known = ", ".join(f"{m.slug}({m.display_name})" for m in members) or "暂无"
        msg = f"未找到与「{raw_owner}」匹配的成员。已知成员：{known}"
        return tool_call_result(msg, {"total": 0, "items": [], "matched_owner": None})

    keyword = str(args.get("keyword") or "").strip()
    release_name = str(args.get("release_name") or "").strip()
    status = str(args.get("status") or "active").strip().lower()
    include_archived = bool(args.get("include_archived", False))
    limit = _clamp_limit(args.get("limit"), default=30)

    archived_req_ids = (
        select(ReleaseRequirementModel.requirement_id)
        .join(ReleaseModel, ReleaseModel.id == ReleaseRequirementModel.release_id)
        .where(ReleaseModel.archived_at.is_not(None))
    )
    scheduled_req_ids = select(ReleaseRequirementModel.requirement_id)

    stmt = select(RequirementModel).options(selectinload(RequirementModel.acceptance_items))
    if resolved_owner is not None:
        stmt = stmt.where(RequirementModel.owner == resolved_owner)
    if keyword:
        escaped = keyword.lower().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        pattern = f"%{escaped}%"
        stmt = stmt.where(
            or_(
                func.lower(RequirementModel.key).like(pattern, escape="\\"),
                func.lower(RequirementModel.title).like(pattern, escape="\\"),
                func.lower(RequirementModel.content_md).like(pattern, escape="\\"),
            )
        )
    if release_name:
        low_rel = release_name.lower()
        rel_req_ids = (
            select(ReleaseRequirementModel.requirement_id)
            .join(ReleaseModel, ReleaseModel.id == ReleaseRequirementModel.release_id)
            .where(
                or_(
                    func.lower(ReleaseModel.name) == low_rel,
                    func.lower(func.coalesce(ReleaseModel.release_date, "")) == low_rel,
                )
            )
        )
        stmt = stmt.where(RequirementModel.id.in_(rel_req_ids))
    if status == "cancelled":
        stmt = stmt.where(RequirementModel.cancelled_at.is_not(None))
    elif status == "unscheduled":
        stmt = stmt.where(
            RequirementModel.cancelled_at.is_(None),
            RequirementModel.id.not_in(scheduled_req_ids),
        )
    elif status == "scheduled":
        stmt = stmt.where(
            RequirementModel.cancelled_at.is_(None),
            RequirementModel.id.in_(scheduled_req_ids),
        )
        if not include_archived:
            stmt = stmt.where(RequirementModel.id.not_in(archived_req_ids))
    elif status == "active":
        stmt = stmt.where(RequirementModel.cancelled_at.is_(None))
        if not include_archived:
            stmt = stmt.where(RequirementModel.id.not_in(archived_req_ids))
    elif not include_archived:
        stmt = stmt.where(RequirementModel.id.not_in(archived_req_ids))

    total = int(
        (await session.scalar(select(func.count()).select_from(stmt.subquery()))) or 0
    )
    rows = list(
        (await session.scalars(stmt.order_by(RequirementModel.updated_at.desc()).limit(limit))).all()
    )

    req_ids = [row.id for row in rows]
    display_map = await _member_display_map(session)

    release_by_req: dict[uuid.UUID, tuple[str, str | None, bool]] = {}
    workspaces_by_req: dict[uuid.UUID, list[dict[str, Any]]] = {}
    if req_ids:
        rel_rows = (
            await session.execute(
                select(
                    ReleaseRequirementModel.requirement_id,
                    ReleaseModel.name,
                    ReleaseModel.release_date,
                    ReleaseModel.archived_at,
                )
                .join(ReleaseModel, ReleaseModel.id == ReleaseRequirementModel.release_id)
                .where(ReleaseRequirementModel.requirement_id.in_(req_ids))
            )
        ).all()
        for req_id, rel_name, rel_date, rel_archived in rel_rows:
            release_by_req[req_id] = (rel_name, rel_date, rel_archived is not None)

        repo_rows = (
            await session.execute(select(RepositoryModel.id, RepositoryModel.alias))
        ).all()
        repo_alias_map = {repo_id: alias for repo_id, alias in repo_rows}

        ws_rows = (
            await session.scalars(
                select(WorkspaceModel)
                .options(selectinload(WorkspaceModel.repositories))
                .where(
                    WorkspaceModel.requirement_id.in_(req_ids),
                    WorkspaceModel.archived_at.is_(None),
                )
            )
        ).all()
        for ws in ws_rows:
            if ws.requirement_id is None:
                continue
            workspaces_by_req.setdefault(ws.requirement_id, []).append(
                {
                    "slug": ws.slug,
                    "owner": ws.owner,
                    "repositories": [
                        {
                            "alias": repo_alias_map.get(r.repository_id, str(r.repository_id)),
                            "branch": r.branch,
                        }
                        for r in ws.repositories
                    ],
                }
            )

    items: list[dict[str, Any]] = []
    for row in rows:
        rel = release_by_req.get(row.id)
        checked = sum(1 for item in row.acceptance_items if item.checked_at is not None)
        total_acc = len(row.acceptance_items)
        items.append(
            {
                "id": str(row.id),
                "key": row.key,
                "title": row.title,
                "owner": row.owner,
                "owner_display_name": display_map.get(row.owner, row.owner) if row.owner else "",
                "release_name": rel[0] if rel else None,
                "release_date": rel[1] if rel else None,
                "archived": bool(rel[2]) if rel else False,
                "cancelled": row.cancelled_at is not None,
                "acceptance_checked": checked,
                "acceptance_total": total_acc,
                "workspaces": workspaces_by_req.get(row.id, []),
                "updated_at": row.updated_at.isoformat(),
            }
        )

    if not items:
        scope = f"（负责人：{resolved_owner}）" if resolved_owner else ""
        text = f"未查询到符合条件的需求{scope}。"
    else:
        header = f"共查询到 {total} 条需求（返回 {len(items)} 条）："
        lines = [header]
        for item in items:
            owner_tag = item["owner"] or "未指派"
            rel_tag = (
                f"{item['release_name']}({item['release_date'] or '待定'})"
                if item["release_name"]
                else "待排期"
            )
            acc_tag = f" 验收 {item['acceptance_checked']}/{item['acceptance_total']}" if item["acceptance_total"] else ""
            repo_tags = [
                f"{repo['alias']}:{repo['branch']}"
                for ws in item["workspaces"]
                for repo in ws["repositories"]
            ]
            repo_part = f" | 仓库分支：{', '.join(repo_tags)}" if repo_tags else ""
            lines.append(
                f"- {item['key']} {item['title']} | 负责人：{owner_tag} | 版本：{rel_tag}{acc_tag}{repo_part}"
            )
        text = "\n".join(lines)

    return tool_call_result(
        text,
        {"total": total, "matched_owner": resolved_owner, "items": items},
    )


async def _tool_get_requirement_detail(
    session: AsyncSession, args: dict[str, Any]
) -> dict[str, Any]:
    key_or_id = str(args.get("key_or_id") or "").strip()
    if not key_or_id:
        return tool_call_result("请提供需求编号或 UUID（key_or_id）。", {"error": "MISSING_KEY"}, is_error=True)

    row = await _find_requirement_by_key_or_id(session, key_or_id)
    if row is None:
        return tool_call_result(f"未找到需求：{key_or_id}", {"found": False}, is_error=True)

    display_map = await _member_display_map(session)
    rel_row = (
        await session.execute(
            select(ReleaseModel.id, ReleaseModel.name, ReleaseModel.release_date)
            .join(ReleaseRequirementModel, ReleaseRequirementModel.release_id == ReleaseModel.id)
            .where(ReleaseRequirementModel.requirement_id == row.id)
        )
    ).first()

    repo_rows = (await session.execute(select(RepositoryModel.id, RepositoryModel.alias))).all()
    repo_alias_map = {repo_id: alias for repo_id, alias in repo_rows}
    ws_rows = (
        await session.scalars(
            select(WorkspaceModel)
            .options(selectinload(WorkspaceModel.repositories))
            .where(WorkspaceModel.requirement_id == row.id)
        )
    ).all()
    workspaces = [
        {
            "slug": ws.slug,
            "owner": ws.owner,
            "kind": ws.kind,
            "archived": ws.archived_at is not None,
            "repositories": [
                {
                    "alias": repo_alias_map.get(r.repository_id, str(r.repository_id)),
                    "branch": r.branch,
                    "from_ref": r.from_ref,
                    "mode": r.mode,
                }
                for r in ws.repositories
            ],
        }
        for ws in ws_rows
    ]

    collisions = await RequirementService(session).find_collisions(requirement_id=row.id)
    collision_items = [
        {
            "requirement_key": item.requirement_key,
            "requirement_title": item.requirement_title,
            "owner": item.owner,
            "shared_repositories": item.shared_repository_aliases,
            "release_name": item.release_name,
            "overlapping_code_anchors": item.overlapping_code_anchors,
        }
        for item in collisions.items
    ]

    predev_excerpt = (row.predev_analysis_md or "").strip()
    if len(predev_excerpt) > 6000:
        predev_excerpt = predev_excerpt[:6000] + "\n...(已截断)"

    payload = {
        "id": str(row.id),
        "key": row.key,
        "title": row.title,
        "owner": row.owner,
        "owner_display_name": display_map.get(row.owner, row.owner) if row.owner else "",
        "cancelled": row.cancelled_at is not None,
        "release": (
            {"id": str(rel_row.id), "name": rel_row.name, "release_date": rel_row.release_date}
            if rel_row is not None
            else None
        ),
        "content_md": row.content_md or "",
        "acceptance_items": [
            {"content": item.content, "checked": item.checked_at is not None}
            for item in row.acceptance_items
        ],
        "predev_analysis_md": predev_excerpt,
        "workspaces": workspaces,
        "collisions": collision_items,
    }

    lines = [
        f"### {row.key} {row.title}",
        f"- 负责人：{row.owner or '未指派'}",
        f"- 所属版本：{f'{rel_row.name} ({rel_row.release_date or "待定"})' if rel_row else '待排期'}",
    ]
    if row.acceptance_items:
        checked = sum(1 for item in row.acceptance_items if item.checked_at is not None)
        lines.append(f"- 验收项（{checked}/{len(row.acceptance_items)}）：")
        for item in row.acceptance_items:
            mark = "x" if item.checked_at is not None else " "
            lines.append(f"  - [{mark}] {item.content}")
    if workspaces:
        lines.append("- 关联 Workspace：")
        for ws in workspaces:
            repos = ", ".join(f"{r['alias']}:{r['branch']}" for r in ws["repositories"])
            lines.append(f"  - {ws['slug']}（负责人：{ws['owner'] or '未指派'}）[{repos}]")
    if collision_items:
        lines.append(f"- 同仓碰撞预警（{len(collision_items)} 条）：")
        for item in collision_items:
            lines.append(
                f"  - {item['requirement_key']} {item['requirement_title']}（负责人：{item['owner'] or '未指派'}，共享仓：{', '.join(item['shared_repositories'])}）"
            )
    if (row.content_md or "").strip():
        lines.append("\n#### 需求说明\n" + row.content_md.strip())

    return tool_call_result("\n".join(lines), payload)


async def _tool_get_release_overview(
    session: AsyncSession, args: dict[str, Any]
) -> dict[str, Any]:
    release_name = str(args.get("release_name") or "").strip()
    upcoming_only = (
        bool(args["upcoming_only"])
        if "upcoming_only" in args and args["upcoming_only"] is not None
        else (not bool(release_name))
    )
    include_archived = bool(args.get("include_archived", False))
    raw_owner = args.get("owner")
    resolved_owner, unmatched = await _resolve_owner_filter(session, raw_owner)
    if unmatched:
        return tool_call_result(
            f"未找到与「{raw_owner}」匹配的成员。",
            {"total": 0, "releases": []},
        )

    stmt = select(ReleaseModel)
    if not include_archived:
        stmt = stmt.where(ReleaseModel.archived_at.is_(None))
    if release_name:
        low_rel = release_name.lower()
        stmt = stmt.where(
            or_(
                func.lower(ReleaseModel.name) == low_rel,
                func.lower(func.coalesce(ReleaseModel.release_date, "")) == low_rel,
            )
        )
    elif upcoming_only:
        stmt = stmt.where(ReleaseModel.published_at.is_(None))

    releases = list((await session.scalars(stmt)).all())
    releases.sort(
        key=lambda row: (row.release_date is None, row.release_date or "", row.created_at, str(row.id))
    )
    if not releases:
        return tool_call_result("当前没有符合条件的发布版本。", {"total": 0, "releases": []})

    rel_ids = [row.id for row in releases]
    display_map = await _member_display_map(session)
    repo_rows = (await session.execute(select(RepositoryModel.id, RepositoryModel.alias))).all()
    repo_alias_map = {repo_id: alias for repo_id, alias in repo_rows}

    link_rows = (
        await session.execute(
            select(ReleaseRequirementModel.release_id, ReleaseRequirementModel.requirement_id)
            .where(ReleaseRequirementModel.release_id.in_(rel_ids))
            .order_by(ReleaseRequirementModel.sort_order)
        )
    ).all()
    req_ids_by_rel: dict[uuid.UUID, list[uuid.UUID]] = {}
    all_req_ids: list[uuid.UUID] = []
    for rel_id, req_id in link_rows:
        req_ids_by_rel.setdefault(rel_id, []).append(req_id)
        all_req_ids.append(req_id)

    reqs_by_id: dict[uuid.UUID, RequirementModel] = {}
    ws_by_req: dict[uuid.UUID, list[WorkspaceModel]] = {}
    if all_req_ids:
        req_rows = (
            await session.scalars(
                select(RequirementModel)
                .options(selectinload(RequirementModel.acceptance_items))
                .where(RequirementModel.id.in_(all_req_ids))
            )
        ).all()
        reqs_by_id = {row.id: row for row in req_rows}
        ws_rows = (
            await session.scalars(
                select(WorkspaceModel)
                .options(selectinload(WorkspaceModel.repositories))
                .where(
                    WorkspaceModel.requirement_id.in_(all_req_ids),
                    WorkspaceModel.archived_at.is_(None),
                )
            )
        ).all()
        for ws in ws_rows:
            if ws.requirement_id is not None:
                ws_by_req.setdefault(ws.requirement_id, []).append(ws)

    review_rows = (
        await session.scalars(
            select(ReviewModel)
            .where(ReviewModel.release_id.in_(rel_ids))
            .order_by(ReviewModel.created_at.desc())
        )
    ).all()
    latest_review_by_rel: dict[uuid.UUID, ReviewModel] = {}
    for review in review_rows:
        latest_review_by_rel.setdefault(review.release_id, review)

    push_plan_rows = (
        await session.scalars(
            select(PushPlanModel).where(PushPlanModel.release_id.in_(rel_ids))
        )
    ).all()
    push_plan_by_rel = {row.release_id: row for row in push_plan_rows}

    today = date.today()
    overview_items: list[dict[str, Any]] = []
    for rel in releases:
        days_until: int | None = None
        if rel.release_date:
            try:
                days_until = (date.fromisoformat(rel.release_date[:10]) - today).days
            except ValueError:
                days_until = None

        rel_req_objs = [
            reqs_by_id[req_id]
            for req_id in req_ids_by_rel.get(rel.id, [])
            if req_id in reqs_by_id and reqs_by_id[req_id].cancelled_at is None
        ]
        total_req_count = len(rel_req_objs)
        filtered_reqs = (
            [r for r in rel_req_objs if r.owner == resolved_owner]
            if resolved_owner is not None
            else rel_req_objs
        )

        repo_branches: dict[str, list[str]] = {}
        req_entries: list[dict[str, Any]] = []
        for req in filtered_reqs:
            checked = sum(1 for item in req.acceptance_items if item.checked_at is not None)
            total_acc = len(req.acceptance_items)
            req_repos: list[dict[str, str]] = []
            for ws in ws_by_req.get(req.id, []):
                for wr in ws.repositories:
                    alias = repo_alias_map.get(wr.repository_id, str(wr.repository_id))
                    req_repos.append({"alias": alias, "branch": wr.branch})
                    branches = repo_branches.setdefault(alias, [])
                    if wr.branch and wr.branch not in branches:
                        branches.append(wr.branch)
            req_entries.append(
                {
                    "key": req.key,
                    "title": req.title,
                    "owner": req.owner,
                    "owner_display_name": display_map.get(req.owner, req.owner) if req.owner else "",
                    "acceptance_checked": checked,
                    "acceptance_total": total_acc,
                    "repositories": req_repos,
                }
            )

        review = latest_review_by_rel.get(rel.id)
        plan = push_plan_by_rel.get(rel.id)
        overview_items.append(
            {
                "id": str(rel.id),
                "name": rel.name,
                "release_date": rel.release_date,
                "days_until_release": days_until,
                "published_at": rel.published_at.isoformat() if rel.published_at else None,
                "archived_at": rel.archived_at.isoformat() if rel.archived_at else None,
                "notes_md": rel.notes_md or "",
                "total_requirement_count": total_req_count,
                "requirements": req_entries,
                "repositories": [
                    {"alias": alias, "branches": branches}
                    for alias, branches in sorted(repo_branches.items())
                ],
                "latest_review": (
                    {
                        "result": review.result,
                        "reviewer": review.reviewer,
                        "summary": review.summary,
                        "created_at": review.created_at.isoformat(),
                    }
                    if review is not None
                    else None
                ),
                "push_plan": (
                    {
                        "project_name": plan.project_name,
                        "version_type": plan.version_type,
                        "wiki": plan.wiki,
                        "scripts": plan.scripts,
                        "configs": plan.configs,
                    }
                    if plan is not None
                    else None
                ),
            }
        )

    lines = [f"共查询到 {len(overview_items)} 个版本："]
    for item in overview_items:
        countdown = (
            f"，距发版 {item['days_until_release']} 天"
            if isinstance(item["days_until_release"], int)
            else ""
        )
        lines.append(
            f"\n### {item['name']}（发布日：{item['release_date'] or '待定'}{countdown}，需求 {len(item['requirements'])}/{item['total_requirement_count']}）"
        )
        if item["notes_md"]:
            lines.append(f"说明：{item['notes_md']}")
        if item["requirements"]:
            for req in item["requirements"]:
                owner_tag = req["owner"] or "未指派"
                repos = ", ".join(f"{r['alias']}:{r['branch']}" for r in req["repositories"])
                repo_part = f" [{repos}]" if repos else ""
                lines.append(f"- {req['key']} {req['title']}（负责人：{owner_tag}）{repo_part}")
        else:
            lines.append("- 暂无关联需求")
        if item["latest_review"]:
            rev = item["latest_review"]
            lines.append(
                f"最新审查：{rev['result']}（审查人：{rev['reviewer'] or '未记录'}）{rev['summary'][:120]}"
            )
    return tool_call_result(
        "\n".join(lines),
        {"total": len(overview_items), "releases": overview_items},
    )


async def _tool_query_workspaces(
    session: AsyncSession, args: dict[str, Any]
) -> dict[str, Any]:
    raw_owner = args.get("owner")
    resolved_owner, unmatched = await _resolve_owner_filter(session, raw_owner)
    if unmatched:
        return tool_call_result(f"未找到与「{raw_owner}」匹配的成员。", {"total": 0, "items": []})

    repo_alias = str(args.get("repository_alias") or "").strip().lower()
    req_key = str(args.get("requirement_key") or "").strip()
    include_archived = bool(args.get("include_archived", False))
    limit = _clamp_limit(args.get("limit"), default=30)

    stmt = select(WorkspaceModel).options(selectinload(WorkspaceModel.repositories))
    if not include_archived:
        stmt = stmt.where(WorkspaceModel.archived_at.is_(None))
    if resolved_owner is not None:
        stmt = stmt.where(WorkspaceModel.owner == resolved_owner)
    if req_key:
        req = await _find_requirement_by_key_or_id(session, req_key)
        if req is None:
            return tool_call_result(f"未找到需求：{req_key}", {"total": 0, "items": []})
        stmt = stmt.where(WorkspaceModel.requirement_id == req.id)

    ws_rows = list((await session.scalars(stmt.order_by(WorkspaceModel.updated_at.desc()))).all())
    repo_rows = (await session.execute(select(RepositoryModel.id, RepositoryModel.alias))).all()
    repo_alias_map = {repo_id: alias for repo_id, alias in repo_rows}

    req_ids = [ws.requirement_id for ws in ws_rows if ws.requirement_id is not None]
    req_map: dict[uuid.UUID, tuple[str, str]] = {}
    if req_ids:
        for req_id, key, title in (
            await session.execute(
                select(RequirementModel.id, RequirementModel.key, RequirementModel.title).where(
                    RequirementModel.id.in_(req_ids)
                )
            )
        ).all():
            req_map[req_id] = (key, title)

    items: list[dict[str, Any]] = []
    for ws in ws_rows:
        repos = [
            {
                "alias": repo_alias_map.get(r.repository_id, str(r.repository_id)),
                "branch": r.branch,
                "from_ref": r.from_ref,
                "mode": r.mode,
                "subpath": r.subpath,
            }
            for r in ws.repositories
        ]
        if repo_alias and not any(r["alias"].lower() == repo_alias for r in repos):
            continue
        req_info = req_map.get(ws.requirement_id) if ws.requirement_id else None
        items.append(
            {
                "id": str(ws.id),
                "slug": ws.slug,
                "owner": ws.owner,
                "kind": ws.kind,
                "description": ws.description,
                "requirement": (
                    {"key": req_info[0], "title": req_info[1]} if req_info else None
                ),
                "repositories": repos,
            }
        )
        if len(items) >= limit:
            break

    if not items:
        text = "未查询到符合条件的 Workspace。"
    else:
        lines = [f"共查询到 {len(items)} 个 Workspace："]
        for item in items:
            req_tag = f" | 需求：{item['requirement']['key']} {item['requirement']['title']}" if item["requirement"] else ""
            repos = ", ".join(f"{r['alias']}:{r['branch']}" for r in item["repositories"])
            lines.append(
                f"- {item['slug']}（负责人：{item['owner'] or '未指派'}）{req_tag} | 仓库：{repos or '无'}"
            )
        text = "\n".join(lines)
    return tool_call_result(text, {"total": len(items), "items": items})


async def _tool_check_repo_collisions(
    session: AsyncSession, args: dict[str, Any]
) -> dict[str, Any]:
    repo_alias = str(args.get("repository_alias") or "").strip()
    req_key = str(args.get("requirement_key") or "").strip()
    if not repo_alias and not req_key:
        return tool_call_result(
            "请至少提供 repository_alias 或 requirement_key 之一。",
            {"error": "MISSING_FILTER"},
            is_error=True,
        )

    requirement_id: uuid.UUID | None = None
    repository_ids: list[uuid.UUID] = []
    if req_key:
        req = await _find_requirement_by_key_or_id(session, req_key)
        if req is None:
            return tool_call_result(f"未找到需求：{req_key}", {"items": []}, is_error=True)
        requirement_id = req.id
    if repo_alias:
        repo_id = await session.scalar(
            select(RepositoryModel.id).where(func.lower(RepositoryModel.alias) == repo_alias.lower())
        )
        if repo_id is None:
            return tool_call_result(f"未找到仓库：{repo_alias}", {"items": []}, is_error=True)
        repository_ids.append(repo_id)

    result = await RequirementService(session).find_collisions(
        requirement_id=requirement_id,
        repository_ids=repository_ids,
    )
    items = [
        {
            "requirement_id": str(item.requirement_id),
            "requirement_key": item.requirement_key,
            "requirement_title": item.requirement_title,
            "owner": item.owner,
            "shared_repositories": item.shared_repository_aliases,
            "workspace_slugs": item.workspace_slugs,
            "release_name": item.release_name,
            "release_date": item.release_date,
            "overlapping_code_anchors": item.overlapping_code_anchors,
        }
        for item in result.items
    ]
    if not items:
        text = f"未检测到同仓并行需求碰撞（检查仓库：{', '.join(result.repository_aliases) or '无'}）。"
    else:
        lines = [
            f"检测到 {len(items)} 条同仓活跃需求碰撞（涉及仓库：{', '.join(result.repository_aliases)}）："
        ]
        for item in items:
            anchor_part = (
                f" | 重叠代码：{', '.join(item['overlapping_code_anchors'][:5])}"
                if item["overlapping_code_anchors"]
                else ""
            )
            rel_part = f" | 版本：{item['release_name']}" if item["release_name"] else ""
            lines.append(
                f"- {item['requirement_key']} {item['requirement_title']}（负责人：{item['owner'] or '未指派'}，共享仓：{', '.join(item['shared_repositories'])}{rel_part}{anchor_part}）"
            )
        text = "\n".join(lines)
    return tool_call_result(
        text,
        {
            "repository_aliases": result.repository_aliases,
            "total": len(items),
            "items": items,
        },
    )


async def _tool_list_agent_handoffs(session: AsyncSession, args: dict[str, Any]) -> dict[str, Any]:
    member = str(args.get("member") or "").strip()
    box = str(args.get("box") or "all").strip()
    status = str(args.get("status") or "").strip() or None
    limit = _clamp_limit(args.get("limit"), default=20, maximum=50)
    res = await HandoffService(session).list_handoffs(
        box=box if member else "all",
        member=member,
        status=status,
        page=1,
        page_size=limit,
    )
    items = [
        {
            "id": str(item.id),
            "title": item.title,
            "from_member": item.from_member,
            "from_display_name": item.from_display_name,
            "to_member": item.to_member,
            "to_display_name": item.to_display_name,
            "status": item.status,
            "requirement_key": item.requirement_key,
            "summary_md": item.summary_md[:600],
            "repositories": [r.model_dump() for r in item.payload.repositories],
            "wiki_links": [w.model_dump() for w in item.payload.wiki_links],
            "deploy_watch": item.deploy_watch.model_dump(mode="json") if item.deploy_watch else None,
            "created_at": item.created_at.isoformat(),
        }
        for item in res.items
    ]
    if not items:
        text = "当前没有匹配的 Agent 交付单。"
    else:
        lines = [f"共查到 {res.total} 条 Agent 交付单（展示前 {len(items)} 条）："]
        for item in items:
            req_part = f" · {item['requirement_key']}" if item["requirement_key"] else ""
            lines.append(
                f"- [{item['status']}] {item['title']}（{item['from_display_name']} → {item['to_display_name']}{req_part}）"
            )
        text = "\n".join(lines)
    return tool_call_result(text, {"total": res.total, "items": items})


async def _tool_list_deploy_watches(session: AsyncSession, args: dict[str, Any]) -> dict[str, Any]:
    owner = str(args.get("owner") or "").strip() or None
    repo_alias = str(args.get("repo_alias") or "").strip() or None
    environment = str(args.get("environment") or "").strip() or None
    status = str(args.get("status") or "").strip() or None
    limit = _clamp_limit(args.get("limit"), default=20, maximum=50)
    res = await PipelineService(session).list_watches(
        owner=owner,
        repo_alias=repo_alias,
        environment=environment,
        status=status,
        page=1,
        page_size=limit,
    )
    items = [
        {
            "id": str(item.id),
            "repo_alias": item.repo_alias,
            "environment": item.environment,
            "target_branch": item.target_branch,
            "commit_sha": item.commit_sha,
            "owner": item.owner,
            "owner_display_name": item.owner_display_name,
            "ci_status": item.ci_status,
            "deploy_status": item.deploy_status,
            "overall_status": item.overall_status,
            "ci_summary": item.ci_summary,
            "deploy_summary": item.deploy_summary,
            "ci_url": item.ci_url,
            "deploy_url": item.deploy_url,
            "created_at": item.created_at.isoformat(),
        }
        for item in res.items
    ]
    if not items:
        text = "当前没有匹配的构建部署追踪记录。"
    else:
        lines = [f"共查到 {res.total} 条构建部署追踪记录（展示前 {len(items)} 条）："]
        for item in items:
            sha = item["commit_sha"][:7] if item["commit_sha"] else "latest"
            lines.append(
                f"- [{item['overall_status']}] {item['repo_alias']} ({item['environment']} · {sha}) | CI={item['ci_status']} · ArgoCD={item['deploy_status']}"
            )
        text = "\n".join(lines)
    return tool_call_result(text, {"total": res.total, "items": items})


async def execute_mcp_tool(
    session: AsyncSession, name: str, arguments: dict[str, Any] | None
) -> dict[str, Any]:
    args = arguments if isinstance(arguments, dict) else {}
    if name == "list_team_members":
        return await _tool_list_team_members(session)
    if name == "query_requirements":
        return await _tool_query_requirements(session, args)
    if name == "get_requirement_detail":
        return await _tool_get_requirement_detail(session, args)
    if name == "get_release_overview":
        return await _tool_get_release_overview(session, args)
    if name == "query_workspaces":
        return await _tool_query_workspaces(session, args)
    if name == "check_repo_collisions":
        return await _tool_check_repo_collisions(session, args)
    if name == "list_agent_handoffs":
        return await _tool_list_agent_handoffs(session, args)
    if name == "list_deploy_watches":
        return await _tool_list_deploy_watches(session, args)
    raise KeyError(name)
