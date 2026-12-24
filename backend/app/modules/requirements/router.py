from __future__ import annotations

import uuid

from fastapi import APIRouter, Depends, Query, Response

from app.api.context import RequestContext, require_api_context
from app.api.deps import member_service, release_service, requirement_service
from app.core.exceptions import AppError
from app.modules.archive.guard import reject_archived_mutation
from app.modules.members.service import MemberService
from app.modules.releases.schemas import (
    PlanPreviewResponse,
    ReleaseResponse,
    ScheduleRequirementRequest,
)
from app.modules.releases.service import ReleaseService
from app.modules.requirements.schemas import (
    CreateAcceptanceItemRequest,
    CreateRequirementRequest,
    ImportRequirementsRequest,
    ImportRequirementsResponse,
    NextDraftKeyResponse,
    PaginatedRequirementsResponse,
    RequirementCollisionsResponse,
    RequirementResponse,
    SavePredevAnalysisRequest,
    UpdateRequirementRequest,
)
from app.modules.requirements.service import RequirementService

router = APIRouter(
    prefix="/requirements",
    tags=["requirements"],
    dependencies=[Depends(reject_archived_mutation)],
)


@router.get("", response_model=PaginatedRequirementsResponse)
async def list_requirements(
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=100),
    include_archived: bool = False,
    owner: str | None = Query(default=None, max_length=64),
    q: str | None = Query(default=None, max_length=200),
    service: RequirementService = Depends(requirement_service),
    members: MemberService = Depends(member_service),
) -> PaginatedRequirementsResponse:
    resolved_owner = await members.resolve_member_slug(owner) if owner is not None else None
    rows, total = await service.list_requirements(
        page,
        page_size,
        include_archived=include_archived,
        owner=resolved_owner,
        query=q,
    )
    return PaginatedRequirementsResponse(
        items=[RequirementResponse.model_validate(row, from_attributes=True) for row in rows],
        total=total,
        page=page,
        page_size=page_size,
    )


@router.post("", response_model=RequirementResponse, status_code=201)
async def create_requirement(
    body: CreateRequirementRequest,
    ctx: RequestContext = Depends(require_api_context),
    service: RequirementService = Depends(requirement_service),
) -> RequirementResponse:
    row = await service.create_requirement(body, default_owner=ctx.member)
    return RequirementResponse.model_validate(row, from_attributes=True)


@router.get("/next-draft-key", response_model=NextDraftKeyResponse)
async def get_next_draft_key(
    service: RequirementService = Depends(requirement_service),
) -> NextDraftKeyResponse:
    return await service.next_draft_key()


@router.post("/import", response_model=ImportRequirementsResponse)
async def import_requirements(
    body: ImportRequirementsRequest,
    ctx: RequestContext = Depends(require_api_context),
    service: RequirementService = Depends(requirement_service),
) -> ImportRequirementsResponse:
    return await service.import_requirements(body, default_owner=ctx.member)


@router.get("/collisions", response_model=RequirementCollisionsResponse)
async def list_requirement_collisions(
    requirement_id: uuid.UUID | None = None,
    repository_ids: str | None = Query(default=None),
    service: RequirementService = Depends(requirement_service),
) -> RequirementCollisionsResponse:
    parsed_repo_ids: list[uuid.UUID] = []
    if repository_ids:
        for raw in repository_ids.split(","):
            token = raw.strip()
            if not token:
                continue
            try:
                parsed_repo_ids.append(uuid.UUID(token))
            except ValueError as exc:
                raise AppError(f"仓库 ID 无效：{token}") from exc
    return await service.find_collisions(
        requirement_id=requirement_id,
        repository_ids=parsed_repo_ids,
    )


@router.get("/{requirement_id}", response_model=RequirementResponse)
async def get_requirement(
    requirement_id: uuid.UUID,
    service: RequirementService = Depends(requirement_service),
) -> RequirementResponse:
    row = await service.get_requirement(requirement_id)
    return RequirementResponse.model_validate(row, from_attributes=True)


@router.patch("/{requirement_id}", response_model=RequirementResponse)
async def update_requirement(
    requirement_id: uuid.UUID,
    body: UpdateRequirementRequest,
    service: RequirementService = Depends(requirement_service),
) -> RequirementResponse:
    row = await service.update_requirement(requirement_id, body)
    return RequirementResponse.model_validate(row, from_attributes=True)


@router.post("/{requirement_id}/cancel", response_model=RequirementResponse)
async def cancel_requirement(
    requirement_id: uuid.UUID,
    service: RequirementService = Depends(requirement_service),
) -> RequirementResponse:
    row = await service.cancel_requirement(requirement_id)
    return RequirementResponse.model_validate(row, from_attributes=True)


@router.post("/{requirement_id}/restore", response_model=RequirementResponse)
async def restore_requirement(
    requirement_id: uuid.UUID,
    service: RequirementService = Depends(requirement_service),
) -> RequirementResponse:
    row = await service.restore_requirement(requirement_id)
    return RequirementResponse.model_validate(row, from_attributes=True)


@router.delete("/{requirement_id}", status_code=204)
async def delete_requirement(
    requirement_id: uuid.UUID,
    service: RequirementService = Depends(requirement_service),
) -> Response:
    await service.delete_requirement(requirement_id)
    return Response(status_code=204)


@router.get("/{requirement_id}/schedule-preview", response_model=PlanPreviewResponse)
async def preview_schedule(
    requirement_id: uuid.UUID,
    release_date: str = Query(min_length=10, max_length=32),
    service: ReleaseService = Depends(release_service),
) -> PlanPreviewResponse:
    return PlanPreviewResponse.model_validate(
        await service.preview_schedule(requirement_id, release_date)
    )


@router.post("/{requirement_id}/schedule", response_model=ReleaseResponse)
async def schedule_requirement(
    requirement_id: uuid.UUID,
    body: ScheduleRequirementRequest,
    service: ReleaseService = Depends(release_service),
) -> ReleaseResponse:
    row, links = await service.schedule_requirement(requirement_id, body)
    payload = ReleaseResponse.model_validate(row, from_attributes=True)
    return payload.model_copy(update={"requirement_ids": links})


@router.post("/{requirement_id}/acceptance-items", response_model=RequirementResponse)
async def add_acceptance_item(
    requirement_id: uuid.UUID,
    body: CreateAcceptanceItemRequest,
    service: RequirementService = Depends(requirement_service),
) -> RequirementResponse:
    row = await service.add_acceptance_item(requirement_id, body)
    return RequirementResponse.model_validate(row, from_attributes=True)


@router.put("/{requirement_id}/predev-analysis", response_model=RequirementResponse)
async def save_predev_analysis(
    requirement_id: uuid.UUID,
    body: SavePredevAnalysisRequest,
    service: RequirementService = Depends(requirement_service),
) -> RequirementResponse:
    row = await service.save_predev_analysis(requirement_id, body)
    return RequirementResponse.model_validate(row, from_attributes=True)


@router.delete("/{requirement_id}/predev-analysis", response_model=RequirementResponse)
async def clear_predev_analysis(
    requirement_id: uuid.UUID,
    service: RequirementService = Depends(requirement_service),
) -> RequirementResponse:
    row = await service.clear_predev_analysis(requirement_id)
    return RequirementResponse.model_validate(row, from_attributes=True)
