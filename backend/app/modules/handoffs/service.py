from __future__ import annotations

import json
import uuid

from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.exceptions import AppError, ConflictError, NotFoundError
from app.infra.db.base import utcnow
from app.modules.handoffs.models import AgentHandoffModel
from app.modules.handoffs.schemas import (
    AgentHandoffResponse,
    CreateHandoffRequest,
    HandoffActionRequest,
    HandoffDeployWatchBrief,
    HandoffPayload,
    HandoffSummaryResponse,
    PaginatedHandoffsResponse,
)
from app.modules.members.models import MemberModel
from app.modules.members.service import MemberService
from app.modules.notifications.delivery import notify_team_members
from app.modules.pipelines.models import DeployWatchModel
from app.modules.requirements.models import RequirementModel
from app.modules.workspaces.models import WorkspaceModel


def parse_handoff_payload(raw: str | None) -> HandoffPayload:
    if not raw:
        return HandoffPayload()
    try:
        parsed = json.loads(raw)
    except ValueError:
        return HandoffPayload()
    if not isinstance(parsed, dict):
        return HandoffPayload()
    try:
        return HandoffPayload.model_validate(parsed)
    except Exception:
        return HandoffPayload()


class HandoffService:
    def __init__(self, session: AsyncSession) -> None:
        self.session = session

    async def _member_display_names(self, slugs: set[str]) -> dict[str, str]:
        cleaned = {slug for slug in slugs if slug}
        if not cleaned:
            return {}
        m_rows = (
            await self.session.scalars(select(MemberModel).where(MemberModel.slug.in_(cleaned)))
        ).all()
        return {m.slug: (m.display_name or m.slug) for m in m_rows}

    async def _present_many(
        self,
        rows: list[AgentHandoffModel],
        *,
        notification_state: str = "",
        missing_im_handles: list[str] | None = None,
    ) -> list[AgentHandoffResponse]:
        if not rows:
            return []
        member_slugs = {
            slug for row in rows for slug in (row.from_member, row.to_member) if slug
        }
        req_ids = {row.requirement_id for row in rows if row.requirement_id is not None}
        ws_ids = {
            ws_id
            for row in rows
            for ws_id in (row.source_workspace_id, row.target_workspace_id)
            if ws_id is not None
        }
        watch_ids = {row.deploy_watch_id for row in rows if row.deploy_watch_id is not None}

        members_map: dict[str, str] = {}
        if member_slugs:
            m_rows = (
                await self.session.scalars(
                    select(MemberModel).where(MemberModel.slug.in_(member_slugs))
                )
            ).all()
            members_map = {m.slug: (m.display_name or m.slug) for m in m_rows}

        reqs_map: dict[uuid.UUID, RequirementModel] = {}
        if req_ids:
            r_rows = (
                await self.session.scalars(
                    select(RequirementModel).where(RequirementModel.id.in_(req_ids))
                )
            ).all()
            reqs_map = {r.id: r for r in r_rows}

        ws_map: dict[uuid.UUID, WorkspaceModel] = {}
        if ws_ids:
            w_rows = (
                await self.session.scalars(
                    select(WorkspaceModel).where(WorkspaceModel.id.in_(ws_ids))
                )
            ).all()
            ws_map = {w.id: w for w in w_rows}

        watch_map: dict[uuid.UUID, DeployWatchModel] = {}
        if watch_ids:
            dw_rows = (
                await self.session.scalars(
                    select(DeployWatchModel).where(DeployWatchModel.id.in_(watch_ids))
                )
            ).all()
            watch_map = {dw.id: dw for dw in dw_rows}

        items: list[AgentHandoffResponse] = []
        for row in rows:
            req = reqs_map.get(row.requirement_id) if row.requirement_id else None
            src_ws = ws_map.get(row.source_workspace_id) if row.source_workspace_id else None
            dst_ws = ws_map.get(row.target_workspace_id) if row.target_workspace_id else None
            dw = watch_map.get(row.deploy_watch_id) if row.deploy_watch_id else None
            items.append(
                AgentHandoffResponse(
                    id=row.id,
                    from_member=row.from_member,
                    from_display_name=members_map.get(row.from_member, row.from_member),
                    to_member=row.to_member,
                    to_display_name=members_map.get(row.to_member, row.to_member),
                    title=row.title,
                    summary_md=row.summary_md,
                    payload=parse_handoff_payload(row.payload_json),
                    requirement_id=row.requirement_id,
                    requirement_key=req.key if req else "",
                    requirement_title=req.title if req else "",
                    source_workspace_id=row.source_workspace_id,
                    source_workspace_slug=src_ws.slug if src_ws else "",
                    target_workspace_id=row.target_workspace_id,
                    target_workspace_slug=dst_ws.slug if dst_ws else "",
                    release_id=row.release_id,
                    deploy_watch_id=row.deploy_watch_id,
                    deploy_watch=(
                        HandoffDeployWatchBrief(
                            id=dw.id,
                            repo_alias=dw.repo_alias,
                            environment=dw.environment,
                            commit_sha=dw.commit_sha,
                            ci_status=dw.ci_status,
                            deploy_status=dw.deploy_status,
                            overall_status=dw.overall_status,
                            ci_summary=dw.ci_summary,
                            deploy_summary=dw.deploy_summary,
                            ci_url=dw.ci_url,
                            deploy_url=dw.deploy_url,
                        )
                        if dw
                        else None
                    ),
                    status=row.status,  # type: ignore[arg-type]
                    response_note=row.response_note,
                    notified_at=row.notified_at,
                    accepted_at=row.accepted_at,
                    completed_at=row.completed_at,
                    created_at=row.created_at,
                    updated_at=row.updated_at,
                    notification_state=notification_state,
                    missing_im_handles=list(missing_im_handles or []),
                )
            )
        return items

    async def list_handoffs(
        self,
        *,
        box: str = "all",
        member: str = "",
        status: str | None = None,
        requirement_id: uuid.UUID | None = None,
        workspace_id: uuid.UUID | None = None,
        page: int = 1,
        page_size: int = 30,
    ) -> PaginatedHandoffsResponse:
        stmt = select(AgentHandoffModel)
        count_stmt = select(func.count()).select_from(AgentHandoffModel)

        resolved_member = ""
        if member.strip():
            resolved_member = (
                await MemberService(self.session).resolve_member_slug(member.strip()) or ""
            )

        if box == "inbox" and resolved_member:
            stmt = stmt.where(AgentHandoffModel.to_member == resolved_member)
            count_stmt = count_stmt.where(AgentHandoffModel.to_member == resolved_member)
        elif box == "outbox" and resolved_member:
            stmt = stmt.where(AgentHandoffModel.from_member == resolved_member)
            count_stmt = count_stmt.where(AgentHandoffModel.from_member == resolved_member)
        elif box == "mine" and resolved_member:
            cond = or_(
                AgentHandoffModel.to_member == resolved_member,
                AgentHandoffModel.from_member == resolved_member,
            )
            stmt = stmt.where(cond)
            count_stmt = count_stmt.where(cond)

        if status:
            statuses = [part.strip().lower() for part in status.split(",") if part.strip()]
            if len(statuses) == 1:
                stmt = stmt.where(AgentHandoffModel.status == statuses[0])
                count_stmt = count_stmt.where(AgentHandoffModel.status == statuses[0])
            elif statuses:
                stmt = stmt.where(AgentHandoffModel.status.in_(statuses))
                count_stmt = count_stmt.where(AgentHandoffModel.status.in_(statuses))

        if requirement_id is not None:
            stmt = stmt.where(AgentHandoffModel.requirement_id == requirement_id)
            count_stmt = count_stmt.where(AgentHandoffModel.requirement_id == requirement_id)
        if workspace_id is not None:
            ws_cond = or_(
                AgentHandoffModel.source_workspace_id == workspace_id,
                AgentHandoffModel.target_workspace_id == workspace_id,
            )
            stmt = stmt.where(ws_cond)
            count_stmt = count_stmt.where(ws_cond)

        total = int((await self.session.scalar(count_stmt)) or 0)
        rows = (
            await self.session.scalars(
                stmt.order_by(AgentHandoffModel.created_at.desc())
                .offset((page - 1) * page_size)
                .limit(page_size)
            )
        ).all()
        items = await self._present_many(list(rows))
        return PaginatedHandoffsResponse(items=items, total=total, page=page, page_size=page_size)

    async def summary(self, member: str) -> HandoffSummaryResponse:
        if not member:
            return HandoffSummaryResponse(member="")
        inbox_pending = int(
            (
                await self.session.scalar(
                    select(func.count())
                    .select_from(AgentHandoffModel)
                    .where(
                        AgentHandoffModel.to_member == member,
                        AgentHandoffModel.status == "pending",
                    )
                )
            )
            or 0
        )
        inbox_waiting = int(
            (
                await self.session.scalar(
                    select(func.count())
                    .select_from(AgentHandoffModel)
                    .where(
                        AgentHandoffModel.to_member == member,
                        AgentHandoffModel.status == "waiting_deploy",
                    )
                )
            )
            or 0
        )
        inbox_accepted = int(
            (
                await self.session.scalar(
                    select(func.count())
                    .select_from(AgentHandoffModel)
                    .where(
                        AgentHandoffModel.to_member == member,
                        AgentHandoffModel.status == "accepted",
                    )
                )
            )
            or 0
        )
        outbox_active = int(
            (
                await self.session.scalar(
                    select(func.count())
                    .select_from(AgentHandoffModel)
                    .where(
                        AgentHandoffModel.from_member == member,
                        AgentHandoffModel.status.in_(
                            ["waiting_deploy", "pending", "accepted", "changes_requested"]
                        ),
                    )
                )
            )
            or 0
        )
        return HandoffSummaryResponse(
            member=member,
            inbox_pending=inbox_pending,
            inbox_waiting_deploy=inbox_waiting,
            inbox_accepted=inbox_accepted,
            outbox_active=outbox_active,
        )

    async def get_handoff(self, handoff_id: uuid.UUID) -> AgentHandoffResponse:
        row = await self.session.get(AgentHandoffModel, handoff_id)
        if row is None:
            raise NotFoundError("交付单不存在")
        return (await self._present_many([row]))[0]

    async def create_handoff(
        self, body: CreateHandoffRequest, *, sender_member: str
    ) -> AgentHandoffResponse:
        member_svc = MemberService(self.session)
        to_slug = await member_svc.resolve_member_slug(body.to_member)
        if not to_slug or to_slug == "__unowned__":
            raise AppError("请指定有效的接收成员标识", code="INVALID_RECIPIENT", status_code=400)
        from_slug = (
            await member_svc.resolve_member_slug(body.from_member)
            if body.from_member
            else sender_member
        ) or ""

        initial_status = "pending"
        if body.wait_for_deploy and body.deploy_watch_id is not None:
            watch = await self.session.get(DeployWatchModel, body.deploy_watch_id)
            if watch is not None and watch.overall_status == "watching":
                initial_status = "waiting_deploy"

        now = utcnow()
        row = AgentHandoffModel(
            from_member=from_slug,
            to_member=to_slug,
            title=body.title.strip(),
            summary_md=body.summary_md.strip(),
            payload_json=json.dumps(body.payload.model_dump(), ensure_ascii=False),
            requirement_id=body.requirement_id,
            source_workspace_id=body.source_workspace_id,
            target_workspace_id=body.target_workspace_id,
            release_id=body.release_id,
            deploy_watch_id=body.deploy_watch_id,
            status=initial_status,
            created_at=now,
            updated_at=now,
        )
        self.session.add(row)
        await self.session.commit()
        await self.session.refresh(row)

        notification_state = ""
        missing_handles: list[str] = []
        if body.notify_group and initial_status == "pending":
            repos_brief = "、".join(
                f"{r.alias}({r.branch or r.target_branch or 'main'})"
                for r in body.payload.repositories[:4]
            )
            display_map = await self._member_display_names({from_slug, to_slug})
            from_label = display_map.get(from_slug, from_slug) if from_slug else "团队成员"
            to_label = display_map.get(to_slug, to_slug)
            lines = [
                f"上游成员：{from_label} → 接收人：{to_label}",
            ]
            if repos_brief:
                lines.append(f"涉及仓库：{repos_brief}")
            if body.summary_md.strip():
                lines.append(f"交付摘要：{body.summary_md.strip()[:280]}")
            lines.append("请打开 Code Workspace「协作收件箱」一键交给你的 Agent 签收并接力。")
            try:
                res = await notify_team_members(
                    self.session,
                    target_members=[to_slug],
                    title=f"📦 新 Agent 交付单：{row.title}",
                    content="\n".join(lines),
                    event_type="handoff_created",
                    ref_id=str(row.id),
                    strict=False,
                )
                notification_state = str(res.get("state") or "")
                missing_handles = list(res.get("missing_im_handles") or [])
                if notification_state == "sent":
                    row.notified_at = utcnow()
                    await self.session.commit()
                    await self.session.refresh(row)
            except Exception:
                notification_state = "failed"

        return (
            await self._present_many(
                [row],
                notification_state=notification_state,
                missing_im_handles=missing_handles,
            )
        )[0]

    async def apply_action(
        self, handoff_id: uuid.UUID, body: HandoffActionRequest, *, actor_member: str
    ) -> AgentHandoffResponse:
        row = await self.session.get(AgentHandoffModel, handoff_id)
        if row is None:
            raise NotFoundError("交付单不存在")
        if row.status in {"completed", "cancelled"}:
            raise ConflictError("该交付单已终结，无法继续流转")

        now = utcnow()
        note = body.note.strip()
        if body.target_workspace_id is not None:
            row.target_workspace_id = body.target_workspace_id

        notify_target: str | None = None
        notify_title = ""
        notify_content = ""

        display_map = await self._member_display_names({row.from_member, row.to_member})
        from_label = display_map.get(row.from_member, row.from_member)
        to_label = display_map.get(row.to_member, row.to_member)

        if body.action == "accept":
            row.status = "accepted"
            row.accepted_at = now
            if note:
                row.response_note = note
            if body.notify_group and row.from_member and row.from_member != actor_member:
                notify_target = row.from_member
                notify_title = f"✅ 交付单已签收：{row.title}"
                notify_content = (
                    f"{to_label} 已签收并交由 Agent 接力处理。"
                    + (f"\n备注：{note}" if note else "")
                )
        elif body.action == "request_changes":
            if not note:
                raise AppError("退回补充时请填写说明原因", code="NOTE_REQUIRED", status_code=400)
            row.status = "changes_requested"
            row.response_note = note
            if body.notify_group and row.from_member:
                notify_target = row.from_member
                notify_title = f"🔁 交付单需补充：{row.title}"
                notify_content = f"{to_label} 反馈需要补充：\n{note}"
        elif body.action == "complete":
            row.status = "completed"
            row.completed_at = now
            if note:
                row.response_note = note
            if body.notify_group and row.from_member and row.from_member != actor_member:
                notify_target = row.from_member
                notify_title = f"🎉 交付协作已闭环：{row.title}"
                notify_content = (
                    f"{to_label} 已完成下游联调并闭环交付单。"
                    + (f"\n备注：{note}" if note else "")
                )
        elif body.action == "deliver_now":
            row.status = "pending"
            if note:
                row.response_note = note
            if body.notify_group and row.to_member:
                notify_target = row.to_member
                notify_title = f"📦 交付单已提前放行：{row.title}"
                notify_content = (
                    f"{from_label} 已手动放行交付单，请打开 Code Workspace「协作收件箱」签收并接力。"
                )
        elif body.action == "cancel":
            row.status = "cancelled"
            if note:
                row.response_note = note

        row.updated_at = now
        await self.session.commit()
        await self.session.refresh(row)

        notification_state = ""
        missing_handles: list[str] = []
        if notify_target:
            try:
                res = await notify_team_members(
                    self.session,
                    target_members=[notify_target],
                    title=notify_title,
                    content=notify_content,
                    event_type=f"handoff_{body.action}",
                    ref_id=str(row.id),
                    strict=False,
                )
                notification_state = str(res.get("state") or "")
                missing_handles = list(res.get("missing_im_handles") or [])
                if body.action == "deliver_now" and notification_state == "sent":
                    row.notified_at = utcnow()
                    await self.session.commit()
                    await self.session.refresh(row)
            except Exception:
                notification_state = "failed"

        return (
            await self._present_many(
                [row],
                notification_state=notification_state,
                missing_im_handles=missing_handles,
            )
        )[0]
