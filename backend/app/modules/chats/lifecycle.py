from __future__ import annotations

import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.infra.db.base import utcnow
from app.modules.chats.models import ChatSessionLinkModel, ChatSessionModel
from app.modules.releases.models import ReleaseModel, ReleaseRequirementModel
from app.modules.repositories.models import RepositoryModel
from app.modules.requirements.models import RequirementModel
from app.modules.workspaces.models import WorkspaceModel

# 无活跃业务实体锚定的会话，超过该天数未交互则自动沉降。
INACTIVITY_SETTLE_DAYS = 7

_LIFECYCLE_ENTITY_TYPES = frozenset({"workspace", "requirement", "release"})


@dataclass(frozen=True)
class SessionLifecycleStatus:
    state: str  # "active" | "settled"
    reason: str  # "" | "manual_archived" | "entity_completed" | "inactive_decay"


@dataclass(frozen=True)
class EntityCompletionMap:
    workspaces_completed: set[str]
    requirements_completed: set[str]
    releases_completed: set[str]
    known_workspaces: set[str]
    known_requirements: set[str]
    known_releases: set[str]

    def is_completed(self, entity_type: str, entity_id: str) -> bool | None:
        """返回 True=已终态, False=进行中, None=非生命周期实体或记录已不存在。"""
        if entity_type == "workspace":
            if entity_id not in self.known_workspaces:
                return True
            return entity_id in self.workspaces_completed
        if entity_type == "requirement":
            if entity_id not in self.known_requirements:
                return True
            return entity_id in self.requirements_completed
        if entity_type == "release":
            if entity_id not in self.known_releases:
                return True
            return entity_id in self.releases_completed
        return None


def _parse_uuids(raw_ids: set[str]) -> list[uuid.UUID]:
    parsed: list[uuid.UUID] = []
    for raw in raw_ids:
        try:
            parsed.append(uuid.UUID(raw))
        except ValueError:
            continue
    return parsed


def _ensure_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


async def load_entity_completion_map(
    db: AsyncSession, links: list[ChatSessionLinkModel]
) -> EntityCompletionMap:
    ws_ids = {lnk.entity_id for lnk in links if lnk.entity_type == "workspace"}
    req_ids = {lnk.entity_id for lnk in links if lnk.entity_type == "requirement"}
    rel_ids = {lnk.entity_id for lnk in links if lnk.entity_type == "release"}

    known_ws: set[str] = set()
    completed_ws: set[str] = set()
    ws_requirement_map: dict[str, str] = {}
    ws_uuids = _parse_uuids(ws_ids)
    if ws_uuids:
        for row_id, archived_at, req_id in (
            await db.execute(
                select(
                    WorkspaceModel.id, WorkspaceModel.archived_at, WorkspaceModel.requirement_id
                ).where(WorkspaceModel.id.in_(ws_uuids))
            )
        ).all():
            sid = str(row_id)
            known_ws.add(sid)
            if archived_at is not None:
                completed_ws.add(sid)
            elif req_id is not None:
                ws_req_sid = str(req_id)
                ws_requirement_map[sid] = ws_req_sid
                req_ids.add(ws_req_sid)

    known_rel: set[str] = set()
    completed_rel: set[str] = set()
    rel_uuids = _parse_uuids(rel_ids)
    if rel_uuids:
        for row_id, published_at, archived_at in (
            await db.execute(
                select(ReleaseModel.id, ReleaseModel.published_at, ReleaseModel.archived_at).where(
                    ReleaseModel.id.in_(rel_uuids)
                )
            )
        ).all():
            sid = str(row_id)
            known_rel.add(sid)
            if archived_at is not None or published_at is not None:
                completed_rel.add(sid)

    known_req: set[str] = set()
    completed_req: set[str] = set()
    req_uuids = _parse_uuids(req_ids)
    if req_uuids:
        req_cancelled: dict[str, bool] = {}
        for row_id, cancelled_at in (
            await db.execute(
                select(RequirementModel.id, RequirementModel.cancelled_at).where(
                    RequirementModel.id.in_(req_uuids)
                )
            )
        ).all():
            sid = str(row_id)
            known_req.add(sid)
            req_cancelled[sid] = cancelled_at is not None

        # 检查需求所属版本状态：若关联了版本且全部版本已发布/归档，则视需求为已终态。
        req_releases: dict[str, list[bool]] = {}
        for req_id, pub_at, arch_at in (
            await db.execute(
                select(
                    ReleaseRequirementModel.requirement_id,
                    ReleaseModel.published_at,
                    ReleaseModel.archived_at,
                )
                .join(ReleaseModel, ReleaseRequirementModel.release_id == ReleaseModel.id)
                .where(ReleaseRequirementModel.requirement_id.in_(req_uuids))
            )
        ).all():
            sid = str(req_id)
            req_releases.setdefault(sid, []).append(arch_at is not None or pub_at is not None)

        for sid in known_req:
            if req_cancelled.get(sid):
                completed_req.add(sid)
                continue
            rel_states = req_releases.get(sid)
            if rel_states and all(rel_states):
                completed_req.add(sid)

    # 与工作台既有不变量对齐：Workspace 挂载的需求已取消或所属版本已归档/发布时，该 Workspace 也视为已结束。
    for ws_sid, ws_req_sid in ws_requirement_map.items():
        if ws_req_sid not in known_req or ws_req_sid in completed_req:
            completed_ws.add(ws_sid)

    return EntityCompletionMap(
        workspaces_completed=completed_ws,
        requirements_completed=completed_req,
        releases_completed=completed_rel,
        known_workspaces=known_ws,
        known_requirements=known_req,
        known_releases=known_rel,
    )


async def resolve_entity_display_labels(
    db: AsyncSession, pairs: list[tuple[str, str]]
) -> dict[tuple[str, str], str]:
    """批量将 (entity_type, entity_id) 解析为实时可读名称（对齐工作台 workspaceDisplayTitle）。"""
    ws_ids = {eid for et, eid in pairs if et == "workspace"}
    req_ids = {eid for et, eid in pairs if et == "requirement"}
    rel_ids = {eid for et, eid in pairs if et == "release"}
    repo_ids = {eid for et, eid in pairs if et == "repository"}

    labels: dict[tuple[str, str], str] = {}
    ws_rows: list[tuple[uuid.UUID, str, str, uuid.UUID | None]] = []
    ws_uuids = _parse_uuids(ws_ids)
    if ws_uuids:
        ws_rows = list(
            (
                await db.execute(
                    select(
                        WorkspaceModel.id,
                        WorkspaceModel.slug,
                        WorkspaceModel.description,
                        WorkspaceModel.requirement_id,
                    ).where(WorkspaceModel.id.in_(ws_uuids))
                )
            ).all()
        )
        for _, _, _, req_id in ws_rows:
            if req_id is not None:
                req_ids.add(str(req_id))

    req_label_by_id: dict[str, str] = {}
    req_uuids = _parse_uuids(req_ids)
    if req_uuids:
        for row_id, key, title in (
            await db.execute(
                select(RequirementModel.id, RequirementModel.key, RequirementModel.title).where(
                    RequirementModel.id.in_(req_uuids)
                )
            )
        ).all():
            clean_key = (key or "").strip()
            clean_title = (title or "").strip()
            if clean_key and clean_title and not clean_title.startswith(clean_key):
                full = f"{clean_key} {clean_title}"
            else:
                full = clean_title or clean_key or str(row_id)
            req_label_by_id[str(row_id)] = full
            labels[("requirement", str(row_id))] = full

    for row_id, slug, description, req_id in ws_rows:
        desc_line = (description or "").strip().splitlines()[0].strip() if (description or "").strip() else ""
        req_title = req_label_by_id.get(str(req_id), "") if req_id is not None else ""
        labels[("workspace", str(row_id))] = desc_line or req_title or (slug or str(row_id))

    rel_uuids = _parse_uuids(rel_ids)
    if rel_uuids:
        for row_id, name, rel_date in (
            await db.execute(
                select(ReleaseModel.id, ReleaseModel.name, ReleaseModel.release_date).where(
                    ReleaseModel.id.in_(rel_uuids)
                )
            )
        ).all():
            labels[("release", str(row_id))] = (name or "").strip() or (str(rel_date) if rel_date else str(row_id))

    repo_uuids = _parse_uuids(repo_ids)
    if repo_uuids:
        for row_id, alias in (
            await db.execute(
                select(RepositoryModel.id, RepositoryModel.alias).where(
                    RepositoryModel.id.in_(repo_uuids)
                )
            )
        ).all():
            if alias and alias.strip():
                labels[("repository", str(row_id))] = alias.strip()

    return labels


def evaluate_session_lifecycle(
    chat: ChatSessionModel,
    links: list[ChatSessionLinkModel],
    completion: EntityCompletionMap,
    *,
    now: datetime | None = None,
) -> SessionLifecycleStatus:
    """按第一性原理判定单条会话生命周期：手动归档 > 置顶保活 > 实体终态级联 > 闲置时间衰减。"""
    if chat.archived_at is not None:
        return SessionLifecycleStatus(state="settled", reason="manual_archived")
    if chat.pinned:
        return SessionLifecycleStatus(state="active", reason="")

    lifecycle_states: list[bool] = []
    for lnk in links:
        if lnk.entity_type not in _LIFECYCLE_ENTITY_TYPES:
            continue
        done = completion.is_completed(lnk.entity_type, lnk.entity_id)
        if done is not None:
            lifecycle_states.append(done)

    # 若关联了至少一个生命周期实体：只要有一个还活着就保活，全部终态则自动沉降。
    if lifecycle_states:
        if all(lifecycle_states):
            return SessionLifecycleStatus(state="settled", reason="entity_completed")
        return SessionLifecycleStatus(state="active", reason="")

    # 无生命周期实体锚定（纯问答/临时对话/仅关联长期仓库）：按闲置天数自动沉降。
    current = _ensure_utc(now or utcnow())
    last_active = _ensure_utc(chat.last_message_at or chat.updated_at or chat.created_at)
    if current - last_active >= timedelta(days=INACTIVITY_SETTLE_DAYS):
        return SessionLifecycleStatus(state="settled", reason="inactive_decay")
    return SessionLifecycleStatus(state="active", reason="")
