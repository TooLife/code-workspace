from __future__ import annotations

from fastapi import APIRouter, Depends

from app.api.deps import release_service
from app.core.exceptions import LocalExecutionRequired
from app.modules.archive.guard import reject_archived_mutation
from app.modules.releases.push_plan import push_plan_settings, save_push_plan_settings
from app.modules.releases.schemas import (
    PushPlanSettingsResponse,
    UpdatePushPlanSettingsRequest,
    UpdateVersionBaselineRequest,
    VersionNumberingPreviewResponse,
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


@router.get("/settings/version-numbering/preview", response_model=VersionNumberingPreviewResponse)
async def preview_version_baseline(
    enabled: bool | None = None,
    start_version: str | None = None,
    baseline: str | None = None,
    service: ReleaseService = Depends(release_service),
) -> VersionNumberingPreviewResponse:
    return await service.preview_numbering(
        enabled=enabled,
        start_version=start_version,
        baseline=baseline,
    )


@router.put("/settings/version-numbering", response_model=VersionNumberingResponse)
async def update_version_baseline(
    body: UpdateVersionBaselineRequest,
    service: ReleaseService = Depends(release_service),
) -> VersionNumberingResponse:
    return await service.update_numbering(
        enabled=body.enabled,
        start_version=body.start_version,
        baseline=body.baseline,
    )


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
