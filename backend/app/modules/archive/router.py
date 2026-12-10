from __future__ import annotations

from fastapi import APIRouter, Depends

from app.api.deps import archive_service, workspace_service
from app.modules.archive.guard import reject_archived_mutation
from app.modules.archive.service import ArchiveService
from app.modules.requirements.schemas import PaginatedRequirementsResponse, RequirementResponse
from app.modules.workspaces.schemas import PaginatedWorkspacesResponse
from app.modules.workspaces.service import WorkspaceService

router = APIRouter(
    prefix="/archive",
    tags=["archive"],
    dependencies=[Depends(reject_archived_mutation)],
)


@router.get("/requirements", response_model=PaginatedRequirementsResponse)
async def archived_requirements(
    service: ArchiveService = Depends(archive_service),
) -> PaginatedRequirementsResponse:
    rows = await service.archived_requirements()
    items = [RequirementResponse.model_validate(row, from_attributes=True) for row in rows]
    return PaginatedRequirementsResponse(
        items=items, total=len(items), page=1, page_size=max(len(items), 1)
    )


@router.get("/workspaces", response_model=PaginatedWorkspacesResponse)
async def archived_workspaces(
    service: ArchiveService = Depends(archive_service),
    workspaces: WorkspaceService = Depends(workspace_service),
) -> PaginatedWorkspacesResponse:
    rows = await service.archived_workspaces()
    items = await workspaces.present_many(rows)
    return PaginatedWorkspacesResponse(
        items=items, total=len(items), page=1, page_size=max(len(items), 1)
    )
