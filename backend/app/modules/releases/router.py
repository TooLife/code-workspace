from __future__ import annotations

import uuid

from fastapi import APIRouter, Depends, Query

from app.api.deps import archive_service, release_service
from app.core.exceptions import LocalExecutionRequired
from app.modules.archive.guard import reject_archived_mutation
from app.modules.archive.schemas import ArchivePreviewResponse
from app.modules.archive.service import ArchiveService
from app.modules.notifications.delivery import (
    list_push_plan_deliveries,
    notify_push_plan,
    notify_review,
    preview_push_plan_notification,
    preview_review_notification,
)
from app.modules.notifications.schemas import (
    NotificationDeliveryResponse,
    NotifyPushPlanRequest,
    NotifyPushPlanResponse,
    PushPlanNotificationPreview,
)
from app.modules.releases.push_plan import (
    push_plan,
    push_plan_ai_source,
    save_push_plan,
)
from app.modules.releases.schemas import (
    CreateReleaseRequest,
    LinkRequirementRequest,
    PaginatedReleasesResponse,
    PlanPreviewResponse,
    PushPlanAiSourceResponse,
    PushPlanResponse,
    ReleaseResponse,
    ReplaceReleaseRequirementsRequest,
    SavePushPlanRequest,
    SplitReleaseRequest,
    UpdateReleaseRequest,
)
from app.modules.releases.service import ReleaseService

router = APIRouter(
    prefix="/releases",
    tags=["releases"],
    dependencies=[Depends(reject_archived_mutation)],
)


def _release(row_and_links: tuple) -> ReleaseResponse:
    row, links = row_and_links
    payload = ReleaseResponse.model_validate(row, from_attributes=True)
    return payload.model_copy(update={"requirement_ids": links})


@router.get("", response_model=PaginatedReleasesResponse)
async def list_releases(
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=100),
    include_archived: bool = False,
    service: ReleaseService = Depends(release_service),
) -> PaginatedReleasesResponse:
    rows, total = await service.list_releases(page, page_size, include_archived=include_archived)
    return PaginatedReleasesResponse(
        items=[_release(item) for item in rows],
        total=total,
        page=page,
        page_size=page_size,
    )


@router.get("/create-preview", response_model=PlanPreviewResponse)
async def preview_create_release(
    release_date: str,
    requirement_ids: list[uuid.UUID] = Query(default=[]),
    service: ReleaseService = Depends(release_service),
) -> PlanPreviewResponse:
    return PlanPreviewResponse.model_validate(
        await service.preview_create(release_date, requirement_ids)
    )


@router.post("", response_model=ReleaseResponse, status_code=201)
async def create_release(
    body: CreateReleaseRequest,
    service: ReleaseService = Depends(release_service),
) -> ReleaseResponse:
    return _release(await service.create_release(body))


@router.get("/{release_id}", response_model=ReleaseResponse)
async def get_release(
    release_id: uuid.UUID,
    service: ReleaseService = Depends(release_service),
) -> ReleaseResponse:
    return _release(await service.get_release(release_id))


@router.get("/{release_id}/plan-preview", response_model=PlanPreviewResponse)
async def preview_release_plan(
    release_id: uuid.UUID,
    operation: str = Query(pattern="^(edit|split|publish)$"),
    release_date: str | None = None,
    requirement_ids: list[uuid.UUID] = Query(default=[]),
    service: ReleaseService = Depends(release_service),
) -> PlanPreviewResponse:
    return PlanPreviewResponse.model_validate(
        await service.preview_plan(release_id, operation, release_date, requirement_ids)
    )


@router.patch("/{release_id}", response_model=ReleaseResponse)
async def update_release(
    release_id: uuid.UUID,
    body: UpdateReleaseRequest,
    service: ReleaseService = Depends(release_service),
) -> ReleaseResponse:
    return _release(await service.update_release(release_id, body))


@router.post("/{release_id}/split", response_model=ReleaseResponse)
async def split_release(
    release_id: uuid.UUID,
    body: SplitReleaseRequest,
    service: ReleaseService = Depends(release_service),
) -> ReleaseResponse:
    return _release(await service.split_release(release_id, body))


@router.get("/{release_id}/archive-preview", response_model=ArchivePreviewResponse)
async def archive_preview(
    release_id: uuid.UUID,
    service: ArchiveService = Depends(archive_service),
) -> ArchivePreviewResponse:
    return await service.archive_preview(release_id)


@router.post("/{release_id}/archive", response_model=ReleaseResponse)
async def archive_release(
    release_id: uuid.UUID,
    service: ReleaseService = Depends(release_service),
) -> ReleaseResponse:
    return _release(await service.archive_release(release_id))


@router.post("/{release_id}/restore", response_model=ReleaseResponse)
async def restore_release(
    release_id: uuid.UUID,
    service: ReleaseService = Depends(release_service),
) -> ReleaseResponse:
    return _release(await service.restore_release(release_id))


@router.post("/{release_id}/requirements", response_model=ReleaseResponse)
async def link_requirement(
    release_id: uuid.UUID,
    body: LinkRequirementRequest,
    service: ReleaseService = Depends(release_service),
) -> ReleaseResponse:
    return _release(await service.link_requirement(release_id, body))


@router.put("/{release_id}/requirements", response_model=ReleaseResponse)
async def replace_release_requirements(
    release_id: uuid.UUID,
    body: ReplaceReleaseRequirementsRequest,
    service: ReleaseService = Depends(release_service),
) -> ReleaseResponse:
    return _release(await service.replace_requirements(release_id, body))


@router.get("/{release_id}/push-plan", response_model=PushPlanResponse)
async def read_push_plan(
    release_id: uuid.UUID,
    service: ReleaseService = Depends(release_service),
) -> PushPlanResponse:
    return await push_plan(service.session, release_id)


@router.put("/{release_id}/push-plan", response_model=PushPlanResponse)
async def update_push_plan(
    release_id: uuid.UUID,
    body: SavePushPlanRequest,
    service: ReleaseService = Depends(release_service),
) -> PushPlanResponse:
    return await save_push_plan(service.session, release_id, body)


@router.get("/{release_id}/push-plan/ai-source", response_model=PushPlanAiSourceResponse)
async def read_push_plan_ai_source(
    release_id: uuid.UUID,
    service: ReleaseService = Depends(release_service),
) -> PushPlanAiSourceResponse:
    return await push_plan_ai_source(service.session, release_id)


@router.get(
    "/{release_id}/push-plan/notification-preview",
    response_model=PushPlanNotificationPreview,
)
async def preview_push_plan_notify(
    release_id: uuid.UUID,
    service: ReleaseService = Depends(release_service),
) -> PushPlanNotificationPreview:
    return PushPlanNotificationPreview.model_validate(
        await preview_push_plan_notification(service.session, release_id)
    )


@router.post("/{release_id}/push-plan/notify", response_model=NotifyPushPlanResponse)
async def send_push_plan(
    release_id: uuid.UUID,
    body: NotifyPushPlanRequest,
    service: ReleaseService = Depends(release_service),
) -> NotifyPushPlanResponse:
    result = await notify_push_plan(
        service.session,
        release_id,
        token=body.token,
        content=body.content,
        confirm_repeat=body.confirm_repeat,
    )
    return NotifyPushPlanResponse.model_validate(result)


@router.get(
    "/{release_id}/push-plan/deliveries",
    response_model=list[NotificationDeliveryResponse],
)
async def push_plan_deliveries(
    release_id: uuid.UUID,
    service: ReleaseService = Depends(release_service),
) -> list[NotificationDeliveryResponse]:
    rows = await list_push_plan_deliveries(service.session, release_id)
    return [NotificationDeliveryResponse.model_validate(row, from_attributes=True) for row in rows]


@router.get(
    "/{release_id}/review/notification-preview",
    response_model=PushPlanNotificationPreview,
)
async def preview_review_notify(
    release_id: uuid.UUID,
    service: ReleaseService = Depends(release_service),
) -> PushPlanNotificationPreview:
    return PushPlanNotificationPreview.model_validate(
        await preview_review_notification(service.session, release_id)
    )


@router.post("/{release_id}/review/notify", response_model=NotifyPushPlanResponse)
async def send_review(
    release_id: uuid.UUID,
    body: NotifyPushPlanRequest,
    service: ReleaseService = Depends(release_service),
) -> NotifyPushPlanResponse:
    result = await notify_review(
        service.session,
        release_id,
        token=body.token,
        confirm_repeat=body.confirm_repeat,
        confirm_stale=body.confirm_stale,
    )
    return NotifyPushPlanResponse.model_validate(result)


@router.get(
    "/{release_id}/review/deliveries",
    response_model=list[NotificationDeliveryResponse],
)
async def review_deliveries(
    release_id: uuid.UUID,
    service: ReleaseService = Depends(release_service),
) -> list[NotificationDeliveryResponse]:
    rows = await list_push_plan_deliveries(service.session, release_id, "review")
    return [NotificationDeliveryResponse.model_validate(row, from_attributes=True) for row in rows]


@router.post("/{release_id}/audits")
async def run_audit(release_id: uuid.UUID) -> None:
    raise LocalExecutionRequired("版本审查的 Git 比对由客户端执行")
