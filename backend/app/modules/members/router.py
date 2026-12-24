from __future__ import annotations

from fastapi import APIRouter, Depends

from app.api.context import RequestContext, require_api_context
from app.api.deps import member_service
from app.modules.members.schemas import (
    ClaimUnownedResponse,
    MemberListResponse,
    MemberResponse,
    UpdateMemberRequest,
)
from app.modules.members.service import MemberService

router = APIRouter(prefix="/members", tags=["members"])


@router.get("", response_model=MemberListResponse)
async def list_members(
    service: MemberService = Depends(member_service),
) -> MemberListResponse:
    return MemberListResponse(items=await service.list_members())


@router.get("/me", response_model=MemberResponse)
async def get_me(
    ctx: RequestContext = Depends(require_api_context),
    service: MemberService = Depends(member_service),
) -> MemberResponse:
    return await service.get_me(ctx.member)


@router.patch("/me", response_model=MemberResponse)
async def update_me(
    body: UpdateMemberRequest,
    ctx: RequestContext = Depends(require_api_context),
    service: MemberService = Depends(member_service),
) -> MemberResponse:
    return await service.update_me(ctx.member, body)


@router.post("/claim-unowned", response_model=ClaimUnownedResponse)
async def claim_unowned(
    ctx: RequestContext = Depends(require_api_context),
    service: MemberService = Depends(member_service),
) -> ClaimUnownedResponse:
    return await service.claim_unowned(ctx.member)
