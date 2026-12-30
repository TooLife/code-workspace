from __future__ import annotations

import json

from sqlalchemy import and_, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.context import normalize_member_slug
from app.core.exceptions import AppError
from app.infra.db.base import utcnow
from app.modules.chats.models import (
    ChatAttachmentModel,
    ChatSessionLinkModel,
    ChatSessionModel,
    ChatTopicDigestModel,
)
from app.modules.members.models import MemberModel
from app.modules.members.schemas import (
    ClaimUnownedResponse,
    MemberImHandles,
    MemberResponse,
    UpdateMemberRequest,
)
from app.modules.releases.models import ReleaseModel, ReleaseRequirementModel
from app.modules.requirements.models import RequirementModel
from app.modules.workspaces.models import WorkspaceModel


def strip_member_mention_prefix(raw: str) -> str:
    return raw.strip().lstrip("@＠").strip()


def parse_member_aliases(raw: str) -> list[str]:
    if not raw:
        return []
    try:
        parsed = json.loads(raw)
    except ValueError:
        return []
    if not isinstance(parsed, list):
        return []
    return [str(item).strip() for item in parsed if isinstance(item, str) and item.strip()]


def parse_member_im_handles(raw: str | None) -> MemberImHandles:
    if not raw:
        return MemberImHandles()
    try:
        parsed = json.loads(raw)
    except ValueError:
        return MemberImHandles()
    if not isinstance(parsed, dict):
        return MemberImHandles()
    return MemberImHandles(
        wecom_userid=str(parsed.get("wecom_userid") or "").strip()[:120],
        mobile=str(parsed.get("mobile") or "").strip()[:32],
        feishu_open_id=str(parsed.get("feishu_open_id") or "").strip()[:120],
    )


def sanitize_member_im_handles(handles: MemberImHandles | None) -> MemberImHandles:
    if handles is None:
        return MemberImHandles()
    return MemberImHandles(
        wecom_userid=handles.wecom_userid.strip()[:120],
        mobile=handles.mobile.strip()[:32],
        feishu_open_id=handles.feishu_open_id.strip()[:120],
    )


def sanitize_member_aliases(items: list[str] | None) -> list[str]:
    if not items:
        return []
    seen: set[str] = set()
    cleaned: list[str] = []
    for raw in items:
        text = raw.strip()
        if not text:
            continue
        if len(text) > 64:
            raise AppError("单个成员别名不能超过 64 字符", code="INVALID_MEMBER_ALIAS")
        key = text.lower()
        if key in seen:
            continue
        seen.add(key)
        cleaned.append(text)
        if len(cleaned) >= 20:
            break
    return cleaned


class MemberService:
    def __init__(self, session: AsyncSession) -> None:
        self.session = session

    async def list_members(self) -> list[MemberResponse]:
        archived_req_ids = (
            select(ReleaseRequirementModel.requirement_id)
            .join(ReleaseModel, ReleaseModel.id == ReleaseRequirementModel.release_id)
            .where(ReleaseModel.archived_at.is_not(None))
        )
        cancelled_req_ids = select(RequirementModel.id).where(
            RequirementModel.cancelled_at.is_not(None)
        )

        req_counts_rows = (
            await self.session.execute(
                select(RequirementModel.owner, func.count(RequirementModel.id))
                .where(
                    RequirementModel.owner != "",
                    RequirementModel.cancelled_at.is_(None),
                    RequirementModel.id.not_in(archived_req_ids),
                )
                .group_by(RequirementModel.owner)
            )
        ).all()
        req_counts = {str(owner): int(count) for owner, count in req_counts_rows}

        ws_counts_rows = (
            await self.session.execute(
                select(WorkspaceModel.owner, func.count(WorkspaceModel.id))
                .where(
                    WorkspaceModel.owner != "",
                    WorkspaceModel.archived_at.is_(None),
                    or_(
                        WorkspaceModel.requirement_id.is_(None),
                        and_(
                            WorkspaceModel.requirement_id.not_in(archived_req_ids),
                            WorkspaceModel.requirement_id.not_in(cancelled_req_ids),
                        ),
                    ),
                )
                .group_by(WorkspaceModel.owner)
            )
        ).all()
        ws_counts = {str(owner): int(count) for owner, count in ws_counts_rows}

        member_rows = (
            await self.session.scalars(select(MemberModel).order_by(MemberModel.slug.asc()))
        ).all()
        by_slug: dict[str, MemberResponse] = {}
        for row in member_rows:
            by_slug[row.slug] = MemberResponse(
                slug=row.slug,
                display_name=row.display_name or row.slug,
                aliases=parse_member_aliases(row.aliases_json),
                im_handles=parse_member_im_handles(row.im_handles_json),
                active_requirement_count=req_counts.get(row.slug, 0),
                active_workspace_count=ws_counts.get(row.slug, 0),
                last_seen_at=row.last_seen_at,
                created_at=row.created_at,
                updated_at=row.updated_at,
            )

        for owner in sorted(set(req_counts) | set(ws_counts)):
            if owner not in by_slug:
                by_slug[owner] = MemberResponse(
                    slug=owner,
                    display_name=owner,
                    aliases=[],
                    active_requirement_count=req_counts.get(owner, 0),
                    active_workspace_count=ws_counts.get(owner, 0),
                )

        return sorted(by_slug.values(), key=lambda item: item.slug)

    async def resolve_member_slug(self, raw: str | None) -> str | None:
        if raw is None:
            return None
        needle = strip_member_mention_prefix(raw)
        if not needle:
            return None
        if needle == "__unowned__":
            return "__unowned__"
        low = needle.lower()

        rows = (await self.session.scalars(select(MemberModel))).all()
        for row in rows:
            if row.slug.lower() == low:
                return row.slug
        for row in rows:
            if (row.display_name or "").strip().lower() == low:
                return row.slug
            for alias in parse_member_aliases(row.aliases_json):
                if alias.lower() == low:
                    return row.slug
        return normalize_member_slug(needle)

    async def extract_mentioned_member_slugs(self, text: str) -> list[str]:
        if not text or ("@" not in text and "＠" not in text):
            return []
        rows = (await self.session.scalars(select(MemberModel))).all()
        if not rows:
            return []
        terms: list[tuple[str, str]] = []
        for row in rows:
            terms.append((row.slug, row.slug))
            if row.display_name and row.display_name.strip():
                terms.append((row.display_name.strip(), row.slug))
            for alias in parse_member_aliases(row.aliases_json):
                terms.append((alias, row.slug))
        # 按词长降序优先匹配，避免短昵称误抢长显示名
        terms.sort(key=lambda item: len(item[0]), reverse=True)
        low_text = text.lower()
        found: list[str] = []
        seen: set[str] = set()
        for term, slug in terms:
            if slug in seen:
                continue
            low_term = term.lower()
            if f"@{low_term}" in low_text or f"＠{low_term}" in low_text:
                seen.add(slug)
                found.append(slug)
        return found

    async def get_me(self, member_slug: str) -> MemberResponse:
        if not member_slug:
            raise AppError("当前客户端未配置成员标识", code="MEMBER_NOT_CONFIGURED", status_code=400)
        members = await self.list_members()
        for item in members:
            if item.slug == member_slug:
                return item
        return MemberResponse(slug=member_slug, display_name=member_slug)

    async def update_me(self, member_slug: str, body: UpdateMemberRequest) -> MemberResponse:
        if not member_slug:
            raise AppError("当前客户端未配置成员标识", code="MEMBER_NOT_CONFIGURED", status_code=400)
        now = utcnow()
        row = await self.session.get(MemberModel, member_slug)
        if row is None:
            row = MemberModel(
                slug=member_slug,
                display_name=member_slug,
                aliases_json="[]",
                last_seen_at=now,
            )
            self.session.add(row)
        if body.display_name is not None:
            row.display_name = body.display_name.strip() or member_slug
        if body.aliases is not None:
            row.aliases_json = json.dumps(
                sanitize_member_aliases(body.aliases), ensure_ascii=False
            )
        if body.im_handles is not None:
            row.im_handles_json = json.dumps(
                sanitize_member_im_handles(body.im_handles).model_dump(), ensure_ascii=False
            )
        row.last_seen_at = now
        row.updated_at = now
        await self.session.commit()
        return await self.get_me(member_slug)

    async def claim_unowned(self, member_slug: str) -> ClaimUnownedResponse:
        if not member_slug:
            raise AppError(
                "请先配置成员标识，再认领历史无主数据",
                code="MEMBER_NOT_CONFIGURED",
                status_code=400,
            )
        now = utcnow()
        req_res = await self.session.execute(
            update(RequirementModel)
            .where(RequirementModel.owner == "")
            .values(owner=member_slug, updated_at=now)
        )
        ws_res = await self.session.execute(
            update(WorkspaceModel)
            .where(WorkspaceModel.owner == "")
            .values(owner=member_slug, updated_at=now)
        )
        chat_res = await self.session.execute(
            update(ChatSessionModel)
            .where(ChatSessionModel.owner == "")
            .values(owner=member_slug, updated_at=now)
        )
        att_res = await self.session.execute(
            update(ChatAttachmentModel)
            .where(ChatAttachmentModel.owner == "")
            .values(owner=member_slug, updated_at=now)
        )
        await self.session.execute(
            update(ChatSessionLinkModel)
            .where(ChatSessionLinkModel.owner == "")
            .values(owner=member_slug, updated_at=now)
        )
        await self.session.execute(
            update(ChatTopicDigestModel)
            .where(ChatTopicDigestModel.owner == "")
            .values(owner=member_slug, updated_at=now)
        )
        await self.session.commit()
        return ClaimUnownedResponse(
            member=member_slug,
            requirements=int(req_res.rowcount or 0),
            workspaces=int(ws_res.rowcount or 0),
            chat_sessions=int(chat_res.rowcount or 0),
            chat_attachments=int(att_res.rowcount or 0),
        )
