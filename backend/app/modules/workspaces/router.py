from __future__ import annotations

import uuid

from fastapi import APIRouter, Depends, Query, Response

from app.api.context import RequestContext, require_api_context
from app.api.deps import member_service, workspace_service
from app.core.exceptions import LocalExecutionRequired
from app.modules.archive.guard import reject_archived_mutation
from app.modules.members.service import MemberService
from app.modules.workspaces.schemas import (
    CreateWorkspaceRequest,
    MountReceiptRequest,
    MountReceiptResponse,
    PaginatedWorkspacesResponse,
    UpdateWorkspaceRequest,
    WorkspaceResponse,
)
from app.modules.workspaces.service import WorkspaceService

router = APIRouter(
    prefix="/workspaces",
    tags=["workspaces"],
    dependencies=[Depends(reject_archived_mutation)],
)


@router.get("", response_model=PaginatedWorkspacesResponse)
async def list_workspaces(
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=100),
    include_archived: bool = False,
    owner: str | None = Query(default=None, max_length=64),
    ctx: RequestContext = Depends(require_api_context),
    service: WorkspaceService = Depends(workspace_service),
    members: MemberService = Depends(member_service),
) -> PaginatedWorkspacesResponse:
    resolved_owner = await members.resolve_member_slug(owner) if owner is not None else None
    rows, total = await service.list_workspaces(
        page,
        page_size,
        include_archived=include_archived,
        owner=resolved_owner,
    )
    return PaginatedWorkspacesResponse(
        items=await service.present_many(rows, device_id=ctx.device_id),
        total=total,
        page=page,
        page_size=page_size,
    )


@router.get("/{workspace_id}", response_model=WorkspaceResponse)
async def get_workspace(
    workspace_id: uuid.UUID,
    ctx: RequestContext = Depends(require_api_context),
    service: WorkspaceService = Depends(workspace_service),
) -> WorkspaceResponse:
    row = await service.get_workspace(workspace_id)
    return await service.present(row, device_id=ctx.device_id)


@router.post("", response_model=WorkspaceResponse, status_code=201)
async def create_workspace(
    body: CreateWorkspaceRequest,
    ctx: RequestContext = Depends(require_api_context),
    service: WorkspaceService = Depends(workspace_service),
) -> WorkspaceResponse:
    row = await service.create_workspace(body, default_owner=ctx.member)
    return await service.present(row, device_id=ctx.device_id)


@router.patch("/{workspace_id}", response_model=WorkspaceResponse)
async def update_workspace(
    workspace_id: uuid.UUID,
    body: UpdateWorkspaceRequest,
    ctx: RequestContext = Depends(require_api_context),
    service: WorkspaceService = Depends(workspace_service),
) -> WorkspaceResponse:
    row = await service.update_workspace(workspace_id, body)
    return await service.present(row, device_id=ctx.device_id)


@router.delete("/{workspace_id}", status_code=204)
async def delete_workspace(
    workspace_id: uuid.UUID,
    service: WorkspaceService = Depends(workspace_service),
) -> Response:
    await service.delete_workspace(workspace_id)
    return Response(status_code=204)


@router.post("/{workspace_id}/archive", response_model=WorkspaceResponse)
async def archive_workspace(
    workspace_id: uuid.UUID,
    ctx: RequestContext = Depends(require_api_context),
    service: WorkspaceService = Depends(workspace_service),
) -> WorkspaceResponse:
    row = await service.archive_workspace(workspace_id)
    return await service.present(row, device_id=ctx.device_id)


@router.post("/{workspace_id}/restore", response_model=WorkspaceResponse)
async def restore_workspace(
    workspace_id: uuid.UUID,
    ctx: RequestContext = Depends(require_api_context),
    service: WorkspaceService = Depends(workspace_service),
) -> WorkspaceResponse:
    row = await service.restore_workspace(workspace_id)
    return await service.present(row, device_id=ctx.device_id)


@router.post(
    "/{workspace_id}/mount-receipts",
    response_model=MountReceiptResponse,
    status_code=201,
)
async def record_mount(
    workspace_id: uuid.UUID,
    body: MountReceiptRequest,
    ctx: RequestContext = Depends(require_api_context),
    service: WorkspaceService = Depends(workspace_service),
) -> MountReceiptResponse:
    row = await service.record_mount(
        workspace_id,
        body,
        device_id=ctx.device_id,
        member=ctx.member,
    )
    return MountReceiptResponse.model_validate(row, from_attributes=True)


@router.post("/{workspace_id}/materialize")
async def materialize_workspace(workspace_id: uuid.UUID) -> None:
    raise LocalExecutionRequired("克隆仓库和创建 worktree 由客户端执行")
