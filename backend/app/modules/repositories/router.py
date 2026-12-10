from __future__ import annotations

import uuid

from fastapi import APIRouter, Depends, Query, Response

from app.api.deps import repository_service
from app.core.exceptions import LocalExecutionRequired
from app.modules.archive.guard import reject_archived_mutation
from app.modules.repositories.schemas import (
    CreateRepositoryRequest,
    LinkedRequirementResponse,
    PaginatedRepositoriesResponse,
    RepositoryResponse,
    UpdateRepositoryRequest,
)
from app.modules.repositories.service import RepositoryService

router = APIRouter(
    prefix="/repositories",
    tags=["repositories"],
    dependencies=[Depends(reject_archived_mutation)],
)


@router.get("", response_model=PaginatedRepositoriesResponse)
async def list_repositories(
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=100),
    service: RepositoryService = Depends(repository_service),
) -> PaginatedRepositoriesResponse:
    rows, total = await service.list_repositories(page, page_size)
    return PaginatedRepositoriesResponse(
        items=[RepositoryResponse.model_validate(row, from_attributes=True) for row in rows],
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
    return RepositoryResponse.model_validate(row, from_attributes=True)


@router.get("/{repository_id}", response_model=RepositoryResponse)
async def get_repository(
    repository_id: uuid.UUID,
    service: RepositoryService = Depends(repository_service),
) -> RepositoryResponse:
    row = await service.get_repository(repository_id)
    return RepositoryResponse.model_validate(row, from_attributes=True)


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
    return RepositoryResponse.model_validate(row, from_attributes=True)


@router.delete("/{repository_id}", status_code=204)
async def delete_repository(
    repository_id: uuid.UUID,
    service: RepositoryService = Depends(repository_service),
) -> Response:
    await service.delete_repository(repository_id)
    return Response(status_code=204)
