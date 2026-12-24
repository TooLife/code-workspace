from __future__ import annotations

import uuid
from datetime import datetime

from pydantic import BaseModel, Field


class ReviewResponse(BaseModel):
    id: uuid.UUID
    release_id: uuid.UUID
    result: str
    reviewer: str = ""
    summary: str
    created_at: datetime


class PaginatedReviewsResponse(BaseModel):
    items: list[ReviewResponse]
    total: int
    page: int
    page_size: int


class CreateReviewRequest(BaseModel):
    release_id: uuid.UUID
    result: str = Field(pattern=r"^(pass|fail|PASS|WARN|BLOCKED|STALE|ERROR)$")
    summary: str = Field(default="", max_length=4000)
