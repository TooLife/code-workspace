from __future__ import annotations

import uuid

from fastapi import APIRouter, Depends, Query

from app.api.context import RequestContext, require_api_context
from app.api.deps import handoff_service
from app.modules.handoffs.schemas import (
    AgentHandoffResponse,
    CreateHandoffRequest,
    HandoffActionRequest,
    HandoffSummaryResponse,
    PaginatedHandoffsResponse,
)
from app.modules.handoffs.service import HandoffService

router = APIRouter(prefix="/handoffs", tags=["handoffs"])


@router.get("/summary", response_model=HandoffSummaryResponse)
async def get_handoff_summary(
    ctx: RequestContext = Depends(require_api_context),
    service: HandoffService = Depends(handoff_service),
) -> HandoffSummaryResponse:
    return await service.summary(ctx.member)


@router.get("", response_model=PaginatedHandoffsResponse)
async def list_handoffs(
    box: str = Query(default="all"),
    member: str | None = Query(default=None),
    status: str | None = Query(default=None),
    requirement_id: uuid.UUID | None = Query(default=None),
    workspace_id: uuid.UUID | None = Query(default=None),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=30, ge=1, le=100),
    ctx: RequestContext = Depends(require_api_context),
    service: HandoffService = Depends(handoff_service),
) -> PaginatedHandoffsResponse:
    target_member = member if member is not None else ctx.member
    return await service.list_handoffs(
        box=box,
        member=target_member,
        status=status,
        requirement_id=requirement_id,
        workspace_id=workspace_id,
        page=page,
        page_size=page_size,
    )


@router.post("", response_model=AgentHandoffResponse, status_code=201)
async def create_handoff(
    body: CreateHandoffRequest,
    ctx: RequestContext = Depends(require_api_context),
    service: HandoffService = Depends(handoff_service),
) -> AgentHandoffResponse:
    return await service.create_handoff(body, sender_member=ctx.member)


@router.get("/{handoff_id}", response_model=AgentHandoffResponse)
async def get_handoff(
    handoff_id: uuid.UUID,
    service: HandoffService = Depends(handoff_service),
) -> AgentHandoffResponse:
    return await service.get_handoff(handoff_id)


@router.patch("/{handoff_id}/action", response_model=AgentHandoffResponse)
async def apply_handoff_action(
    handoff_id: uuid.UUID,
    body: HandoffActionRequest,
    ctx: RequestContext = Depends(require_api_context),
    service: HandoffService = Depends(handoff_service),
) -> AgentHandoffResponse:
    return await service.apply_action(handoff_id, body, actor_member=ctx.member)
