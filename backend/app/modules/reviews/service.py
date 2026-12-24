from __future__ import annotations

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.exceptions import NotFoundError
from app.infra.db.base import utcnow
from app.modules.releases.models import ReleaseModel
from app.modules.reviews.models import ReviewModel
from app.modules.reviews.schemas import CreateReviewRequest


class ReviewService:
    def __init__(self, session: AsyncSession) -> None:
        self.session = session

    async def list_reviews(self, page: int, page_size: int) -> tuple[list[ReviewModel], int]:
        total = await self.session.scalar(select(func.count()).select_from(ReviewModel))
        rows = (
            await self.session.scalars(
                select(ReviewModel)
                .order_by(ReviewModel.created_at.desc())
                .offset((page - 1) * page_size)
                .limit(page_size)
            )
        ).all()
        return list(rows), int(total or 0)

    async def create_review(
        self, body: CreateReviewRequest, *, reviewer: str = ""
    ) -> ReviewModel:
        release = await self.session.get(ReleaseModel, body.release_id)
        if release is None:
            raise NotFoundError("版本不存在")
        row = ReviewModel(
            release_id=body.release_id,
            result=body.result,
            reviewer=reviewer,
            summary=body.summary,
            created_at=utcnow(),
        )
        self.session.add(row)
        await self.session.commit()
        await self.session.refresh(row)
        return row
