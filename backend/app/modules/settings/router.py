from __future__ import annotations

from fastapi import APIRouter, Depends

from app.api.deps import release_service
from app.core.exceptions import LocalExecutionRequired
from app.modules.archive.guard import reject_archived_mutation
from app.modules.releases.push_plan import push_plan_settings, save_push_plan_settings
from app.modules.releases.schemas import (
    PlanPreviewResponse,
    PushPlanSettingsResponse,
    UpdatePushPlanSettingsRequest,
    UpdateVersionBaselineRequest,
    VersionNumberingResponse,
)
from app.modules.releases.service import ReleaseService

router = APIRouter(
    tags=["settings"],
    dependencies=[Depends(reject_archived_mutation)],
)


@router.get("/settings/version-numbering", response_model=VersionNumberingResponse)
async def version_numbering(
    service: ReleaseService = Depends(release_service),
) -> VersionNumberingResponse:
    return await service.numbering()


@router.get("/settings/version-numbering/preview", response_model=PlanPreviewResponse)
async def preview_version_baseline(
    baseline: str,
    service: ReleaseService = Depends(release_service),
) -> PlanPreviewResponse:
    return PlanPreviewResponse.model_validate(await service.preview_baseline(baseline))


@router.put("/settings/version-numbering", response_model=VersionNumberingResponse)
async def update_version_baseline(
    body: UpdateVersionBaselineRequest,
    service: ReleaseService = Depends(release_service),
) -> VersionNumberingResponse:
    return await service.set_baseline(body.baseline)


@router.get("/settings/push-plan", response_model=PushPlanSettingsResponse)
async def read_push_plan_settings(
    service: ReleaseService = Depends(release_service),
) -> PushPlanSettingsResponse:
    return await push_plan_settings(service.session)


@router.patch("/settings/push-plan", response_model=PushPlanSettingsResponse)
async def update_push_plan_settings(
    body: UpdatePushPlanSettingsRequest,
    service: ReleaseService = Depends(release_service),
) -> PushPlanSettingsResponse:
    return await save_push_plan_settings(service.session, body)


@router.post("/dialogs/select-directory")
async def select_directory() -> None:
    raise LocalExecutionRequired("目录选择由客户端执行")


@router.post("/launches")
async def launch_tool() -> None:
    raise LocalExecutionRequired("打开工具由客户端执行")
