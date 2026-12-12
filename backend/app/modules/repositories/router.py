from __future__ import annotations

import uuid

from fastapi import APIRouter, Depends, Query, Response

from app.api.deps import repository_group_service, repository_service
from app.core.exceptions import LocalExecutionRequired
from app.modules.archive.guard import reject_archived_mutation
from app.modules.repositories.group_service import RepositoryGroupService, groups_by_repository
from app.modules.repositories.models import RepositoryModel
from app.modules.repositories.schemas import (
    CreateRepositoryGroupRequest,
    CreateRepositoryRequest,
    LinkedRequirementResponse,
    PaginatedRepositoriesResponse,
    RepositoryGroupBrief,
    RepositoryGroupListResponse,
    RepositoryGroupResponse,
    RepositoryResponse,
    UpdateRepositoryGroupRequest,
    UpdateRepositoryRequest,
)
from app.modules.repositories.service import RepositoryService

router = APIRouter(
    prefix="/repositories",
    tags=["repositories"],
    dependencies=[Depends(reject_archived_mutation)],
)

group_router = APIRouter(
    prefix="/repository-groups",
    tags=["repository-groups"],
    dependencies=[Depends(reject_archived_mutation)],
)


def _to_repository_response(
    row: RepositoryModel,
    groups: list[RepositoryGroupBrief],
) -> RepositoryResponse:
    return RepositoryResponse.model_validate(row, from_attributes=True).model_copy(
        update={"groups": groups}
    )


@router.get("", response_model=PaginatedRepositoriesResponse)
async def list_repositories(
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=100),
    service: RepositoryService = Depends(repository_service),
) -> PaginatedRepositoriesResponse:
    rows, total = await service.list_repositories(page, page_size)
    groups_map = await groups_by_repository(service.session, [row.id for row in rows])
    return PaginatedRepositoriesResponse(
        items=[_to_repository_response(row, groups_map.get(row.id, [])) for row in rows],
        total=total,
        page=page,
        page_size=page_size,
    )


@router.post("", response_model=RepositoryResponse, status_code=201)
async def create_repository(
    body: CreateRepositoryRequest,
    service: RepositoryService = Depends(repository_service),
) -> RepositoryResponse:
    row = await service.create_repository(body)
    return _to_repository_response(row, [])


@router.get("/{repository_id}", response_model=RepositoryResponse)
async def get_repository(
    repository_id: uuid.UUID,
    service: RepositoryService = Depends(repository_service),
) -> RepositoryResponse:
    row = await service.get_repository(repository_id)
    groups_map = await groups_by_repository(service.session, [row.id])
    return _to_repository_response(row, groups_map.get(row.id, []))


@router.get("/{repository_id}/requirements", response_model=list[LinkedRequirementResponse])
async def repository_requirements(
    repository_id: uuid.UUID,
    service: RepositoryService = Depends(repository_service),
) -> list[LinkedRequirementResponse]:
    rows = await service.linked_requirements(repository_id)
    return [LinkedRequirementResponse.model_validate(row, from_attributes=True) for row in rows]


@router.post("/{repository_id}/clone")
async def clone_repository(repository_id: uuid.UUID) -> None:
    raise LocalExecutionRequired("仓库克隆由当前电脑的客户端执行")


@router.patch("/{repository_id}", response_model=RepositoryResponse)
async def update_repository(
    repository_id: uuid.UUID,
    body: UpdateRepositoryRequest,
    service: RepositoryService = Depends(repository_service),
) -> RepositoryResponse:
    row = await service.update_repository(repository_id, body)
    groups_map = await groups_by_repository(service.session, [row.id])
    return _to_repository_response(row, groups_map.get(row.id, []))


@router.delete("/{repository_id}", status_code=204)
async def delete_repository(
    repository_id: uuid.UUID,
    service: RepositoryService = Depends(repository_service),
) -> Response:
    await service.delete_repository(repository_id)
    return Response(status_code=204)


@group_router.get("", response_model=RepositoryGroupListResponse)
async def list_repository_groups(
    service: RepositoryGroupService = Depends(repository_group_service),
) -> RepositoryGroupListResponse:
    items = await service.list_groups()
    return RepositoryGroupListResponse(items=items, total=len(items))


@group_router.post("", response_model=RepositoryGroupResponse, status_code=201)
async def create_repository_group(
    body: CreateRepositoryGroupRequest,
    service: RepositoryGroupService = Depends(repository_group_service),
) -> RepositoryGroupResponse:
    return await service.create_group(body)


@group_router.get("/{group_id}", response_model=RepositoryGroupResponse)
async def get_repository_group(
    group_id: uuid.UUID,
    service: RepositoryGroupService = Depends(repository_group_service),
) -> RepositoryGroupResponse:
    return await service.get_group(group_id)


@group_router.patch("/{group_id}", response_model=RepositoryGroupResponse)
async def update_repository_group(
    group_id: uuid.UUID,
    body: UpdateRepositoryGroupRequest,
    service: RepositoryGroupService = Depends(repository_group_service),
) -> RepositoryGroupResponse:
    return await service.update_group(group_id, body)


@group_router.delete("/{group_id}", status_code=204)
async def delete_repository_group(
    group_id: uuid.UUID,
    service: RepositoryGroupService = Depends(repository_group_service),
) -> Response:
    await service.delete_group(group_id)
    return Response(status_code=204)
