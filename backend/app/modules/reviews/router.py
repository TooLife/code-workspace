from __future__ import annotations

from fastapi import APIRouter, Depends, Query

from app.api.context import RequestContext, require_api_context
from app.api.deps import review_service
from app.modules.archive.guard import reject_archived_mutation
from app.modules.reviews.schemas import (
    CreateReviewRequest,
    PaginatedReviewsResponse,
    ReviewResponse,
)
from app.modules.reviews.service import ReviewService

router = APIRouter(
    prefix="/reviews",
    tags=["reviews"],
    dependencies=[Depends(reject_archived_mutation)],
)


@router.get("", response_model=PaginatedReviewsResponse)
async def list_reviews(
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=100),
    service: ReviewService = Depends(review_service),
) -> PaginatedReviewsResponse:
    rows, total = await service.list_reviews(page, page_size)
    return PaginatedReviewsResponse(
        items=[ReviewResponse.model_validate(row, from_attributes=True) for row in rows],
        total=total,
        page=page,
        page_size=page_size,
    )


@router.post("", response_model=ReviewResponse, status_code=201)
async def create_review(
    body: CreateReviewRequest,
    ctx: RequestContext = Depends(require_api_context),
    service: ReviewService = Depends(review_service),
) -> ReviewResponse:
    row = await service.create_review(body, reviewer=ctx.member)
    return ReviewResponse.model_validate(row, from_attributes=True)
