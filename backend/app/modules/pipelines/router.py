from __future__ import annotations

import uuid

from fastapi import APIRouter, Depends, Query

from app.api.context import RequestContext, require_api_context
from app.api.deps import pipeline_service
from app.modules.pipelines.schemas import (
    CreateDeployWatchRequest,
    DeployWatchResponse,
    PaginatedDeployWatchesResponse,
    RecordPipelineEventRequest,
)
from app.modules.pipelines.service import PipelineService

router = APIRouter(prefix="/pipelines", tags=["pipelines"])


@router.get("/watches", response_model=PaginatedDeployWatchesResponse)
async def list_deploy_watches(
    owner: str | None = Query(default=None),
    repo_alias: str | None = Query(default=None),
    environment: str | None = Query(default=None),
    status: str | None = Query(default=None),
    workspace_id: uuid.UUID | None = Query(default=None),
    requirement_id: uuid.UUID | None = Query(default=None),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=30, ge=1, le=100),
    service: PipelineService = Depends(pipeline_service),
) -> PaginatedDeployWatchesResponse:
    return await service.list_watches(
        owner=owner,
        repo_alias=repo_alias,
        environment=environment,
        status=status,
        workspace_id=workspace_id,
        requirement_id=requirement_id,
        page=page,
        page_size=page_size,
    )


@router.post("/watches", response_model=DeployWatchResponse, status_code=201)
async def create_deploy_watch(
    body: CreateDeployWatchRequest,
    ctx: RequestContext = Depends(require_api_context),
    service: PipelineService = Depends(pipeline_service),
) -> DeployWatchResponse:
    return await service.create_watch(body, owner=ctx.member)


@router.get("/watches/{watch_id}", response_model=DeployWatchResponse)
async def get_deploy_watch(
    watch_id: uuid.UUID,
    service: PipelineService = Depends(pipeline_service),
) -> DeployWatchResponse:
    return await service.get_watch(watch_id)


@router.post("/watches/{watch_id}/events", response_model=DeployWatchResponse)
async def record_deploy_watch_event(
    watch_id: uuid.UUID,
    body: RecordPipelineEventRequest,
    service: PipelineService = Depends(pipeline_service),
) -> DeployWatchResponse:
    watch, _unlocked, _notify = await service.record_event(watch_id, body)
    return watch


@router.post("/watches/{watch_id}/cancel", response_model=DeployWatchResponse)
async def cancel_deploy_watch(
    watch_id: uuid.UUID,
    service: PipelineService = Depends(pipeline_service),
) -> DeployWatchResponse:
    return await service.cancel_watch(watch_id)
