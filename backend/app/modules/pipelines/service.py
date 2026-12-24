from __future__ import annotations

import json
import uuid
from typing import Any

from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.exceptions import AppError, NotFoundError
from app.infra.db.base import utcnow
from app.modules.handoffs.models import AgentHandoffModel
from app.modules.members.models import MemberModel
from app.modules.members.service import MemberService
from app.modules.notifications.delivery import notify_team_members
from app.modules.pipelines.models import DeployWatchModel, PipelineEventModel
from app.modules.pipelines.normalizers import (
    normalize_ci_status,
    normalize_deploy_status,
    normalize_webhook_payload,
)
from app.modules.pipelines.schemas import (
    CreateDeployWatchRequest,
    DeployWatchResponse,
    PaginatedDeployWatchesResponse,
    PipelineEventResponse,
    RecordPipelineEventRequest,
    WebhookIngestResponse,
)
from app.modules.repositories.models import RepositoryModel
from app.modules.repositories.service import parse_repository_pipeline_config


def _parse_str_list(raw: str) -> list[str]:
    if not raw:
        return []
    try:
        parsed = json.loads(raw)
    except ValueError:
        return []
    if not isinstance(parsed, list):
        return []
    return [str(item).strip() for item in parsed if str(item).strip()]


def _compute_overall_status(ci_status: str, deploy_status: str) -> str:
    if ci_status == "failed" or deploy_status in {"failed", "degraded"}:
        return "failed"
    if ci_status == "timeout" or deploy_status == "timeout":
        return "timeout"
    ci_done = ci_status in {"succeeded", "skipped"}
    deploy_done = deploy_status in {"synced", "skipped"}
    if ci_done and deploy_done and not (ci_status == "skipped" and deploy_status == "skipped"):
        return "succeeded"
    return "watching"


class PipelineService:
    def __init__(self, session: AsyncSession) -> None:
        self.session = session

    async def _member_display_map(self, slugs: set[str]) -> dict[str, str]:
        cleaned = {slug for slug in slugs if slug}
        if not cleaned:
            return {}
        rows = (await self.session.scalars(select(MemberModel).where(MemberModel.slug.in_(cleaned)))).all()
        return {row.slug: (row.display_name or row.slug) for row in rows}

    async def _present_watch(
        self, row: DeployWatchModel, *, include_events: bool = False
    ) -> DeployWatchResponse:
        display_map = await self._member_display_map({row.owner})
        events: list[PipelineEventResponse] = []
        if include_events:
            event_rows = (
                await self.session.scalars(
                    select(PipelineEventModel)
                    .where(PipelineEventModel.watch_id == row.id)
                    .order_by(PipelineEventModel.created_at.desc())
                    .limit(30)
                )
            ).all()
            events = [
                PipelineEventResponse.model_validate(item, from_attributes=True)
                for item in event_rows
            ]
        return DeployWatchResponse(
            id=row.id,
            owner=row.owner,
            owner_display_name=display_map.get(row.owner, row.owner),
            repository_id=row.repository_id,
            repo_alias=row.repo_alias,
            workspace_id=row.workspace_id,
            requirement_id=row.requirement_id,
            release_id=row.release_id,
            source_branch=row.source_branch,
            target_branch=row.target_branch,
            environment=row.environment,
            commit_sha=row.commit_sha,
            watch_mode=row.watch_mode,
            ci_status=row.ci_status,
            ci_summary=row.ci_summary,
            ci_url=row.ci_url,
            deploy_status=row.deploy_status,
            deploy_summary=row.deploy_summary,
            deploy_url=row.deploy_url,
            overall_status=row.overall_status,
            notify_members=_parse_str_list(row.notify_members_json),
            last_checked_at=row.last_checked_at,
            finished_at=row.finished_at,
            created_at=row.created_at,
            updated_at=row.updated_at,
            events=events,
        )

    async def list_watches(
        self,
        *,
        owner: str | None = None,
        repo_alias: str | None = None,
        environment: str | None = None,
        status: str | None = None,
        workspace_id: uuid.UUID | None = None,
        requirement_id: uuid.UUID | None = None,
        page: int = 1,
        page_size: int = 30,
    ) -> PaginatedDeployWatchesResponse:
        stmt = select(DeployWatchModel)
        count_stmt = select(func.count()).select_from(DeployWatchModel)

        if owner:
            resolved_owner = await MemberService(self.session).resolve_member_slug(owner)
            if resolved_owner:
                stmt = stmt.where(DeployWatchModel.owner == resolved_owner)
                count_stmt = count_stmt.where(DeployWatchModel.owner == resolved_owner)
        if repo_alias:
            stmt = stmt.where(DeployWatchModel.repo_alias == repo_alias.strip())
            count_stmt = count_stmt.where(DeployWatchModel.repo_alias == repo_alias.strip())
        if environment:
            stmt = stmt.where(DeployWatchModel.environment == environment.strip().lower())
            count_stmt = count_stmt.where(DeployWatchModel.environment == environment.strip().lower())
        if status:
            stmt = stmt.where(DeployWatchModel.overall_status == status.strip().lower())
            count_stmt = count_stmt.where(DeployWatchModel.overall_status == status.strip().lower())
        if workspace_id is not None:
            stmt = stmt.where(DeployWatchModel.workspace_id == workspace_id)
            count_stmt = count_stmt.where(DeployWatchModel.workspace_id == workspace_id)
        if requirement_id is not None:
            stmt = stmt.where(DeployWatchModel.requirement_id == requirement_id)
            count_stmt = count_stmt.where(DeployWatchModel.requirement_id == requirement_id)

        total = int((await self.session.scalar(count_stmt)) or 0)
        rows = (
            await self.session.scalars(
                stmt.order_by(DeployWatchModel.created_at.desc())
                .offset((page - 1) * page_size)
                .limit(page_size)
            )
        ).all()
        display_map = await self._member_display_map({row.owner for row in rows})
        items = [
            DeployWatchResponse(
                id=row.id,
                owner=row.owner,
                owner_display_name=display_map.get(row.owner, row.owner),
                repository_id=row.repository_id,
                repo_alias=row.repo_alias,
                workspace_id=row.workspace_id,
                requirement_id=row.requirement_id,
                release_id=row.release_id,
                source_branch=row.source_branch,
                target_branch=row.target_branch,
                environment=row.environment,
                commit_sha=row.commit_sha,
                watch_mode=row.watch_mode,
                ci_status=row.ci_status,
                ci_summary=row.ci_summary,
                ci_url=row.ci_url,
                deploy_status=row.deploy_status,
                deploy_summary=row.deploy_summary,
                deploy_url=row.deploy_url,
                overall_status=row.overall_status,
                notify_members=_parse_str_list(row.notify_members_json),
                last_checked_at=row.last_checked_at,
                finished_at=row.finished_at,
                created_at=row.created_at,
                updated_at=row.updated_at,
            )
            for row in rows
        ]
        return PaginatedDeployWatchesResponse(items=items, total=total, page=page, page_size=page_size)

    async def get_watch(self, watch_id: uuid.UUID) -> DeployWatchResponse:
        row = await self.session.get(DeployWatchModel, watch_id)
        if row is None:
            raise NotFoundError("构建部署追踪记录不存在")
        return await self._present_watch(row, include_events=True)

    async def create_watch(
        self, body: CreateDeployWatchRequest, *, owner: str
    ) -> DeployWatchResponse:
        repo: RepositoryModel | None = None
        if body.repository_id is not None:
            repo = await self.session.get(RepositoryModel, body.repository_id)
        elif body.repo_alias.strip():
            repo = await self.session.scalar(
                select(RepositoryModel).where(RepositoryModel.alias == body.repo_alias.strip())
            )
        repo_alias = (repo.alias if repo else body.repo_alias.strip())
        if not repo_alias:
            raise AppError("请指定要追踪的仓库别名或仓库 ID", code="REPO_REQUIRED", status_code=400)

        member_svc = MemberService(self.session)
        notify_slugs: list[str] = []
        raw_targets = body.notify_members or ([owner] if owner else [])
        for target in raw_targets:
            slug = await member_svc.resolve_member_slug(target)
            if slug and slug != "__unowned__" and slug not in notify_slugs:
                notify_slugs.append(slug)

        now = utcnow()
        ci_init = "pending" if body.track_ci else "skipped"
        deploy_init = "pending" if body.track_deploy else "skipped"
        row = DeployWatchModel(
            owner=owner,
            repository_id=repo.id if repo else None,
            repo_alias=repo_alias,
            workspace_id=body.workspace_id,
            requirement_id=body.requirement_id,
            release_id=body.release_id,
            source_branch=body.source_branch.strip(),
            target_branch=body.target_branch.strip() or "test",
            environment=(body.environment or body.target_branch or "test").strip().lower(),
            commit_sha=body.commit_sha.strip(),
            watch_mode=body.watch_mode,
            ci_status=ci_init,
            deploy_status=deploy_init,
            overall_status="watching",
            notify_members_json=json.dumps(notify_slugs, ensure_ascii=False),
            created_at=now,
            updated_at=now,
        )
        self.session.add(row)
        await self.session.commit()
        await self.session.refresh(row)
        return await self._present_watch(row, include_events=True)

    async def cancel_watch(self, watch_id: uuid.UUID) -> DeployWatchResponse:
        row = await self.session.get(DeployWatchModel, watch_id)
        if row is None:
            raise NotFoundError("构建部署追踪记录不存在")
        if row.overall_status == "watching":
            now = utcnow()
            row.overall_status = "cancelled"
            row.finished_at = now
            row.updated_at = now
            await self.session.commit()
            await self.session.refresh(row)
        return await self._present_watch(row, include_events=True)

    async def _on_watch_terminal(
        self, row: DeployWatchModel
    ) -> tuple[list[str], str]:
        unlocked_ids: list[str] = []
        notify_state = ""
        targets = _parse_str_list(row.notify_members_json)
        if not targets and row.owner:
            targets = [row.owner]

        short_sha = row.commit_sha[:7] if row.commit_sha else "latest"
        is_ok = row.overall_status == "succeeded"
        icon = "✅" if is_ok else ("⏱️" if row.overall_status == "timeout" else "❌")
        title = f"{icon} {row.repo_alias} ({row.environment}) 构建部署{'成功' if is_ok else ('超时' if row.overall_status == 'timeout' else '失败')}"
        detail_lines = [
            f"分支：{row.target_branch} · 提交：{short_sha}",
            f"CI 构建：{row.ci_status}" + (f"（{row.ci_summary}）" if row.ci_summary else ""),
            f"ArgoCD 部署：{row.deploy_status}"
            + (f"（{row.deploy_summary}）" if row.deploy_summary else ""),
        ]
        links = [url for url in [row.ci_url, row.deploy_url] if url]
        if links:
            detail_lines.append("详情链接：" + " | ".join(links))
        try:
            res = await notify_team_members(
                self.session,
                target_members=targets,
                title=title,
                content="\n".join(detail_lines),
                event_type="deploy_watch_terminal",
                ref_id=str(row.id),
                strict=False,
            )
            notify_state = str(res.get("state") or "")
        except Exception:
            notify_state = "failed"

        waiting_handoffs = (
            await self.session.scalars(
                select(AgentHandoffModel).where(
                    AgentHandoffModel.deploy_watch_id == row.id,
                    AgentHandoffModel.status == "waiting_deploy",
                )
            )
        ).all()
        now = utcnow()
        handoff_display_map = await self._member_display_map(
            {
                slug
                for handoff in waiting_handoffs
                for slug in (handoff.from_member, handoff.to_member)
                if slug
            }
        )
        for handoff in waiting_handoffs:
            from_label = handoff_display_map.get(handoff.from_member, handoff.from_member)
            to_label = handoff_display_map.get(handoff.to_member, handoff.to_member)
            if is_ok:
                handoff.status = "pending"
                handoff.notified_at = now
                handoff.updated_at = now
                unlocked_ids.append(str(handoff.id))
                await self.session.commit()
                try:
                    await notify_team_members(
                        self.session,
                        target_members=[handoff.to_member],
                        title=f"🚀 上游交付已就绪：{handoff.title}",
                        content=(
                            f"上游 {from_label} 的 {row.repo_alias} ({row.environment} · {short_sha}) 已构建并部署成功，"
                            f"交付单已自动解锁。请打开 Code Workspace「协作收件箱」签收并交给你的 Agent 接力联调。"
                        ),
                        event_type="handoff_unlocked",
                        ref_id=str(handoff.id),
                        strict=False,
                    )
                except Exception:
                    pass
            else:
                reason = row.deploy_summary or row.ci_summary or row.overall_status
                handoff.response_note = (
                    f"{row.repo_alias} ({row.environment}) 构建部署未通过（{reason}），交付单保持挂起"
                )
                handoff.updated_at = now
                await self.session.commit()
                if handoff.from_member:
                    try:
                        await notify_team_members(
                            self.session,
                            target_members=[handoff.from_member],
                            title=f"⚠️ 交付单暂未解锁：{handoff.title}",
                            content=(
                                f"关联的 {row.repo_alias} ({row.environment}) 追踪结果为 {row.overall_status}（{reason}），"
                                f"发给 {to_label} 的交付单仍保持挂起，修复后重新追踪或手动放行即可。"
                            ),
                            event_type="handoff_deploy_failed",
                            ref_id=str(handoff.id),
                            strict=False,
                        )
                    except Exception:
                        pass
        return unlocked_ids, notify_state

    async def record_event(
        self, watch_id: uuid.UUID, body: RecordPipelineEventRequest
    ) -> tuple[DeployWatchResponse, list[str], str]:
        row = await self.session.get(DeployWatchModel, watch_id)
        if row is None:
            raise NotFoundError("构建部署追踪记录不存在")

        now = utcnow()
        previous_overall = row.overall_status
        norm_status = (
            normalize_deploy_status(body.status)
            if body.stage == "deploy"
            else normalize_ci_status(body.status)
        )

        event = PipelineEventModel(
            watch_id=row.id,
            source=body.source,
            stage=body.stage,
            status=norm_status,
            repo_alias=row.repo_alias,
            branch=body.branch.strip() or row.target_branch,
            commit_sha=body.commit_sha.strip() or row.commit_sha,
            summary=body.summary.strip(),
            external_url=body.external_url.strip(),
            raw_payload_json=json.dumps(body.raw_payload, ensure_ascii=False)[:16000],
            created_at=now,
        )
        self.session.add(event)

        if body.commit_sha.strip() and not row.commit_sha:
            row.commit_sha = body.commit_sha.strip()
        if body.stage == "ci":
            row.ci_status = norm_status
            if body.summary.strip():
                row.ci_summary = body.summary.strip()
            if body.external_url.strip():
                row.ci_url = body.external_url.strip()
        else:
            row.deploy_status = norm_status
            if body.summary.strip():
                row.deploy_summary = body.summary.strip()
            if body.external_url.strip():
                row.deploy_url = body.external_url.strip()

        row.last_checked_at = now
        if row.overall_status != "cancelled":
            row.overall_status = _compute_overall_status(row.ci_status, row.deploy_status)
            if row.overall_status in {"succeeded", "failed", "timeout"} and row.finished_at is None:
                row.finished_at = now
        row.updated_at = now
        await self.session.commit()
        await self.session.refresh(row)

        unlocked_ids: list[str] = []
        notify_state = ""
        if previous_overall == "watching" and row.overall_status in {
            "succeeded",
            "failed",
            "timeout",
        }:
            unlocked_ids, notify_state = await self._on_watch_terminal(row)
        return await self._present_watch(row, include_events=True), unlocked_ids, notify_state

    async def _match_repository_for_webhook(
        self, repo_hint: str, argocd_app: str
    ) -> RepositoryModel | None:
        hint = repo_hint.strip()
        app_name = argocd_app.strip()
        short_hint = hint.split("/")[-1].removesuffix(".git") if hint else ""
        if short_hint:
            exact = await self.session.scalar(
                select(RepositoryModel).where(
                    or_(RepositoryModel.alias == hint, RepositoryModel.alias == short_hint)
                )
            )
            if exact is not None:
                return exact
        if not hint and not app_name:
            return None
        # 回退检查 pipeline_config_json 绑定（仓库数通常数十个，且仅在别名未直接命中时执行）
        candidates = (
            await self.session.scalars(
                select(RepositoryModel).where(RepositoryModel.pipeline_config_json != "{}")
            )
        ).all()
        low_hint = hint.lower()
        low_short = short_hint.lower()
        low_app = app_name.lower()
        for repo in candidates:
            cfg = parse_repository_pipeline_config(repo.pipeline_config_json)
            if low_hint and cfg.ci_project_key.lower() in {low_hint, low_short}:
                return repo
            if low_app and low_app in {
                cfg.argocd_app_test.lower(),
                cfg.argocd_app_staging.lower(),
            }:
                return repo
        return None

    async def ingest_webhook(
        self, provider: str, payload: dict[str, Any]
    ) -> WebhookIngestResponse:
        norm = normalize_webhook_payload(provider, payload)
        repo = await self._match_repository_for_webhook(norm.repo_hint, norm.argocd_app)
        resolved_alias = (
            repo.alias
            if repo
            else (
                norm.repo_hint.split("/")[-1].removesuffix(".git")
                or norm.argocd_app
                or "unknown-repo"
            )
        )

        matched: DeployWatchModel | None = None
        if norm.commit_sha:
            sha_prefix = norm.commit_sha[:7]
            matched = await self.session.scalar(
                select(DeployWatchModel)
                .where(
                    DeployWatchModel.overall_status == "watching",
                    or_(
                        DeployWatchModel.commit_sha == norm.commit_sha,
                        DeployWatchModel.commit_sha.like(f"{sha_prefix}%"),
                    ),
                )
                .order_by(DeployWatchModel.created_at.desc())
                .limit(1)
            )
        if matched is None:
            matched = await self.session.scalar(
                select(DeployWatchModel)
                .where(
                    DeployWatchModel.overall_status == "watching",
                    DeployWatchModel.repo_alias == resolved_alias,
                    DeployWatchModel.environment == norm.environment,
                )
                .order_by(DeployWatchModel.created_at.desc())
                .limit(1)
            )

        if matched is None:
            now = utcnow()
            matched = DeployWatchModel(
                owner="",
                repository_id=repo.id if repo else None,
                repo_alias=resolved_alias,
                target_branch=norm.branch or norm.environment,
                environment=norm.environment,
                commit_sha=norm.commit_sha,
                watch_mode="webhook",
                ci_status="pending" if norm.stage == "ci" else "skipped",
                deploy_status="pending" if norm.stage == "deploy" else "skipped",
                overall_status="watching",
                notify_members_json="[]",
                created_at=now,
                updated_at=now,
            )
            self.session.add(matched)
            await self.session.commit()
            await self.session.refresh(matched)

        watch_resp, unlocked_ids, notify_state = await self.record_event(
            matched.id,
            RecordPipelineEventRequest(
                source=norm.source,  # type: ignore[arg-type]
                stage=norm.stage,  # type: ignore[arg-type]
                status=norm.status,
                summary=norm.summary,
                external_url=norm.external_url,
                commit_sha=norm.commit_sha,
                branch=norm.branch,
                raw_payload=payload,
            ),
        )
        return WebhookIngestResponse(
            accepted=True,
            matched_watch_id=watch_resp.id,
            overall_status=watch_resp.overall_status,
            unlocked_handoff_ids=unlocked_ids,
            notification_state=notify_state,
            message=f"已记录 {resolved_alias} ({norm.environment}) {norm.stage}={norm.status}",
        )
