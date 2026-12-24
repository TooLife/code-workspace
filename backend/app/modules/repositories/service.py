from __future__ import annotations

import json
import re
import uuid
from urllib.parse import urlsplit

from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.exceptions import AppError, ConflictError, NotFoundError
from app.infra.db.base import utcnow
from app.modules.repositories.group_service import groups_by_repository
from app.modules.repositories.models import RepositoryModel
from app.modules.repositories.schemas import (
    CreateRepositoryRequest,
    RepositoryPipelineConfig,
    RepositoryResponse,
    UpdateRepositoryRequest,
)
from app.modules.requirements.models import RequirementModel, RequirementRepositoryModel
from app.modules.workspaces.models import WorkspaceModel, WorkspaceRepositoryModel

_CONTROL_OR_SPACE = re.compile(r"[\s\x00-\x1f\x7f]")
_SCP_SSH = re.compile(r"^[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+:[^/].+")


def normalize_remote_url(value: str | None) -> str | None:
    if value is None:
        return None
    remote = value.strip()
    if not remote:
        return None
    if _CONTROL_OR_SPACE.search(remote):
        raise AppError("远程地址格式无效", code="INVALID_REMOTE_URL")
    if _SCP_SSH.fullmatch(remote) and "::" not in remote and "?" not in remote and "#" not in remote:
        return remote
    parsed = urlsplit(remote)
    if (
        parsed.scheme in {"https", "ssh"}
        and bool(parsed.hostname)
        and len(parsed.path) > 1
        and parsed.password is None
        and not parsed.query
        and not parsed.fragment
        and (parsed.scheme == "ssh" or parsed.username is None)
    ):
        return remote
    raise AppError(
        "远程地址仅支持 HTTPS 或 SSH，且不能包含密码或令牌",
        code="INVALID_REMOTE_URL",
    )


def normalize_subpath(value: str, message: str = "子目录必须是仓库内相对路径") -> str:
    subpath = value.strip()
    parts = subpath.replace("\\", "/").split("/")
    if (
        subpath.startswith(("/", "\\"))
        or (len(subpath) >= 2 and subpath[0].isalpha() and subpath[1] == ":")
        or ".." in parts
        or "\0" in subpath
    ):
        raise AppError(message)
    return subpath


def parse_repository_pipeline_config(raw: str | None) -> RepositoryPipelineConfig:
    if not raw:
        return RepositoryPipelineConfig()
    try:
        parsed = json.loads(raw)
    except ValueError:
        return RepositoryPipelineConfig()
    if not isinstance(parsed, dict):
        return RepositoryPipelineConfig()
    return RepositoryPipelineConfig(
        ci_project_key=str(parsed.get("ci_project_key") or "").strip()[:160],
        argocd_app_test=str(parsed.get("argocd_app_test") or "").strip()[:160],
        argocd_app_staging=str(parsed.get("argocd_app_staging") or "").strip()[:160],
        wiki_url=str(parsed.get("wiki_url") or "").strip()[:500],
    )


def sanitize_repository_pipeline_config(
    config: RepositoryPipelineConfig | None,
) -> RepositoryPipelineConfig:
    if config is None:
        return RepositoryPipelineConfig()
    return RepositoryPipelineConfig(
        ci_project_key=config.ci_project_key.strip()[:160],
        argocd_app_test=config.argocd_app_test.strip()[:160],
        argocd_app_staging=config.argocd_app_staging.strip()[:160],
        wiki_url=config.wiki_url.strip()[:500],
    )


class RepositoryService:
    def __init__(self, session: AsyncSession) -> None:
        self.session = session

    async def list_repositories(
        self, page: int, page_size: int
    ) -> tuple[list[RepositoryModel], int]:
        total = await self.session.scalar(select(func.count()).select_from(RepositoryModel))
        rows = (
            await self.session.scalars(
                select(RepositoryModel)
                .order_by(RepositoryModel.alias)
                .offset((page - 1) * page_size)
                .limit(page_size)
            )
        ).all()
        return list(rows), int(total or 0)

    async def get_repository(self, repository_id: uuid.UUID) -> RepositoryModel:
        row = await self.session.get(RepositoryModel, repository_id)
        if row is None:
            raise NotFoundError("仓库不存在")
        return row

    async def linked_requirements(self, repository_id: uuid.UUID) -> list[RequirementModel]:
        await self.get_repository(repository_id)
        from_workspace = (
            select(WorkspaceModel.requirement_id)
            .join(
                WorkspaceRepositoryModel,
                WorkspaceRepositoryModel.workspace_id == WorkspaceModel.id,
            )
            .where(
                WorkspaceRepositoryModel.repository_id == repository_id,
                WorkspaceModel.requirement_id.is_not(None),
            )
        )
        rows = (
            await self.session.scalars(
                select(RequirementModel)
                .where(RequirementModel.id.in_(from_workspace))
                .order_by(RequirementModel.key)
            )
        ).all()
        return list(rows)

    async def _assert_alias_available(
        self, alias: str, *, exclude_id: uuid.UUID | None = None
    ) -> None:
        stmt = select(RepositoryModel).where(RepositoryModel.alias == alias)
        if exclude_id is not None:
            stmt = stmt.where(RepositoryModel.id != exclude_id)
        if await self.session.scalar(stmt) is not None:
            raise ConflictError("仓库别名已存在", code="REPOSITORY_ALIAS_TAKEN")

    async def present(self, row: RepositoryModel) -> RepositoryResponse:
        return (await self.present_many([row]))[0]

    async def present_many(self, rows: list[RepositoryModel]) -> list[RepositoryResponse]:
        groups_map = await groups_by_repository(self.session, [row.id for row in rows])
        return [
            RepositoryResponse.model_validate(row, from_attributes=True).model_copy(
                update={
                    "groups": groups_map.get(row.id, []),
                    "pipeline_config": parse_repository_pipeline_config(row.pipeline_config_json),
                }
            )
            for row in rows
        ]

    async def create_repository(self, body: CreateRepositoryRequest) -> RepositoryModel:
        await self._assert_alias_available(body.alias)
        row = RepositoryModel(
            alias=body.alias,
            remote_url=normalize_remote_url(body.remote_url),
            subpath=normalize_subpath(body.subpath),
            commit_compare_branch=body.commit_compare_branch,
            review_enabled=body.review_enabled,
            ai_summary_enabled=body.ai_summary_enabled,
            pipeline_config_json=json.dumps(
                sanitize_repository_pipeline_config(body.pipeline_config).model_dump(),
                ensure_ascii=False,
            ),
        )
        self.session.add(row)
        await self.session.commit()
        await self.session.refresh(row)
        return row

    async def update_repository(
        self, repository_id: uuid.UUID, body: UpdateRepositoryRequest
    ) -> RepositoryModel:
        row = await self.get_repository(repository_id)
        if body.alias is not None and body.alias != row.alias:
            await self._assert_alias_available(body.alias, exclude_id=row.id)
            row.alias = body.alias
        if "remote_url" in body.model_fields_set:
            row.remote_url = normalize_remote_url(body.remote_url)
        if body.subpath is not None:
            row.subpath = normalize_subpath(body.subpath)
        if body.commit_compare_branch is not None:
            row.commit_compare_branch = body.commit_compare_branch
        if body.review_enabled is not None:
            row.review_enabled = body.review_enabled
        if body.ai_summary_enabled is not None:
            row.ai_summary_enabled = body.ai_summary_enabled
        if body.ai_summary_json is not None:
            row.ai_summary_json = body.ai_summary_json
            row.ai_summary_updated_at = utcnow()
            if body.ai_summary_error is None:
                row.ai_summary_error = ""
        if body.ai_summary_head is not None:
            row.ai_summary_head = body.ai_summary_head
        if body.ai_summary_error is not None:
            row.ai_summary_error = body.ai_summary_error
        if body.pipeline_config is not None:
            row.pipeline_config_json = json.dumps(
                sanitize_repository_pipeline_config(body.pipeline_config).model_dump(),
                ensure_ascii=False,
            )
        row.updated_at = utcnow()
        await self.session.commit()
        await self.session.refresh(row)
        return row

    async def delete_repository(self, repository_id: uuid.UUID) -> None:
        row = await self.get_repository(repository_id)
        workspace_ref = await self.session.scalar(
            select(WorkspaceRepositoryModel.repository_id)
            .where(WorkspaceRepositoryModel.repository_id == repository_id)
            .limit(1)
        )
        if workspace_ref is not None:
            raise ConflictError("仓库仍有 Workspace 关联，请先解除关联")
        await self.session.execute(
            delete(RequirementRepositoryModel).where(
                RequirementRepositoryModel.repository_id == repository_id
            )
        )
        await self.session.delete(row)
        await self.session.commit()
