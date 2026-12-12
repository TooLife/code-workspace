from __future__ import annotations

import uuid

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.exceptions import NotFoundError
from app.infra.db.base import utcnow
from app.modules.releases.models import (
    PushPlanModel,
    PushPlanSettingsModel,
    ReleaseModel,
    ReleaseNumberingModel,
    ReleaseRequirementModel,
)
from app.modules.releases.schemas import (
    PushPlanAiRequirementResponse,
    PushPlanAiSourceResponse,
    PushPlanRepositoryResponse,
    PushPlanRequirementResponse,
    PushPlanResponse,
    PushPlanSettingsResponse,
    SavePushPlanRequest,
    UpdatePushPlanSettingsRequest,
)
from app.modules.repositories.models import RepositoryModel
from app.modules.requirements.models import RequirementModel
from app.modules.workspaces.models import WorkspaceModel, WorkspaceRepositoryModel

DEFAULT_PROJECT = "中台 - 供端商品域"
DEFAULT_TYPE = "小版本"
MAX_REQUIREMENT_CHARS = 6000
MAX_SOURCE_CHARS = 60000


async def push_plan_settings(session: AsyncSession) -> PushPlanSettingsResponse:
    row = await session.get(PushPlanSettingsModel, 1)
    if row is None:
        return PushPlanSettingsResponse(project_name=DEFAULT_PROJECT, version_type=DEFAULT_TYPE)
    return PushPlanSettingsResponse(project_name=row.project_name, version_type=row.version_type)


async def save_push_plan_settings(
    session: AsyncSession, body: UpdatePushPlanSettingsRequest
) -> PushPlanSettingsResponse:
    current = await push_plan_settings(session)
    row = await session.get(PushPlanSettingsModel, 1)
    project_name = current.project_name if body.project_name is None else body.project_name.strip()
    version_type = current.version_type if body.version_type is None else body.version_type.strip()
    if row is None:
        row = PushPlanSettingsModel(id=1, project_name=project_name, version_type=version_type)
        session.add(row)
    else:
        row.project_name = project_name
        row.version_type = version_type
    await session.commit()
    return PushPlanSettingsResponse(project_name=project_name, version_type=version_type)


async def push_plan(session: AsyncSession, release_id: uuid.UUID) -> PushPlanResponse:
    release = await _release(session, release_id)
    numbering = await session.get(ReleaseNumberingModel, 1)
    numbering_enabled = True if numbering is None else bool(numbering.enabled)
    version_name = (
        release.name if numbering_enabled else (release.release_date or "待定批次")
    )
    saved = await session.get(PushPlanModel, release_id)
    settings = await push_plan_settings(session)
    requirements = await _requirements(session, release_id)
    return PushPlanResponse(
        version_name=version_name,
        release_date=release.release_date,
        project_name=saved.project_name if saved else settings.project_name,
        version_type=saved.version_type if saved else settings.version_type,
        wiki=saved.wiki if saved else "",
        scripts=saved.scripts if saved else "",
        configs=saved.configs if saved else "",
        requirements=[
            PushPlanRequirementResponse(key=item.key, title=item.title) for item in requirements
        ],
        repositories=await _repositories(session, [item.id for item in requirements]),
    )


async def save_push_plan(
    session: AsyncSession, release_id: uuid.UUID, body: SavePushPlanRequest
) -> PushPlanResponse:
    await _release(session, release_id)
    settings = await push_plan_settings(session)
    row = await session.get(PushPlanModel, release_id)
    project_name = settings.project_name if body.project_name is None else body.project_name
    version_type = settings.version_type if body.version_type is None else body.version_type
    wiki = "" if body.wiki is None else body.wiki
    scripts = "" if body.scripts is None else body.scripts
    configs = "" if body.configs is None else body.configs
    if row is None:
        row = PushPlanModel(
            release_id=release_id,
            project_name=project_name,
            version_type=version_type,
            wiki=wiki,
            scripts=scripts,
            configs=configs,
            updated_at=utcnow(),
        )
        session.add(row)
    else:
        row.project_name = project_name
        row.version_type = version_type
        row.wiki = wiki
        row.scripts = scripts
        row.configs = configs
        row.updated_at = utcnow()
    await session.commit()
    return await push_plan(session, release_id)


async def push_plan_ai_source(
    session: AsyncSession, release_id: uuid.UUID
) -> PushPlanAiSourceResponse:
    draft = await push_plan(session, release_id)
    requirements = await _requirements(session, release_id)
    budget = MAX_SOURCE_CHARS
    items: list[PushPlanAiRequirementResponse] = []
    for item in requirements:
        content = (item.content_md or "")[: min(MAX_REQUIREMENT_CHARS, budget)]
        budget = max(0, budget - len(content))
        items.append(
            PushPlanAiRequirementResponse(key=item.key, title=item.title, content_md=content)
        )
    return draft.model_copy(update={"requirements": items})


async def _release(session: AsyncSession, release_id: uuid.UUID) -> ReleaseModel:
    row = await session.get(ReleaseModel, release_id)
    if row is None:
        raise NotFoundError("版本不存在")
    return row


async def _requirements(session: AsyncSession, release_id: uuid.UUID) -> list[RequirementModel]:
    rows = (
        await session.scalars(
            select(RequirementModel)
            .join(
                ReleaseRequirementModel,
                ReleaseRequirementModel.requirement_id == RequirementModel.id,
            )
            .where(
                ReleaseRequirementModel.release_id == release_id,
                RequirementModel.cancelled_at.is_(None),
            )
            .order_by(ReleaseRequirementModel.sort_order, RequirementModel.key)
        )
    ).all()
    return list(rows)


async def _repositories(
    session: AsyncSession, requirement_ids: list[uuid.UUID]
) -> list[PushPlanRepositoryResponse]:
    if not requirement_ids:
        return []
    rows = (
        await session.execute(
            select(RepositoryModel, WorkspaceRepositoryModel.branch)
            .join(
                WorkspaceRepositoryModel,
                WorkspaceRepositoryModel.repository_id == RepositoryModel.id,
            )
            .join(WorkspaceModel, WorkspaceModel.id == WorkspaceRepositoryModel.workspace_id)
            .where(WorkspaceModel.requirement_id.in_(requirement_ids))
            .order_by(RepositoryModel.alias)
        )
    ).all()
    grouped: dict[uuid.UUID, PushPlanRepositoryResponse] = {}
    for repository, branch in rows:
        item = grouped.get(repository.id)
        if item is None:
            item = PushPlanRepositoryResponse(
                repository_id=repository.id,
                alias=repository.alias,
                branches=[],
                commit_compare_branch=repository.commit_compare_branch,
            )
            grouped[repository.id] = item
        if branch and branch not in item.branches:
            item.branches.append(branch)
    result = list(grouped.values())
    for item in result:
        item.branches.sort()
    return result
