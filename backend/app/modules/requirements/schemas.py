from __future__ import annotations

import uuid
from datetime import datetime

from pydantic import BaseModel, Field


class AcceptanceItemResponse(BaseModel):
    id: uuid.UUID
    content: str
    checked_at: datetime | None
    sort_order: int


class RequirementResponse(BaseModel):
    id: uuid.UUID
    key: str
    title: str
    owner: str = ""
    content_md: str
    predev_analysis_md: str = ""
    predev_analysis_json: str = ""
    predev_analysis_updated_at: datetime | None = None
    cancelled_at: datetime | None
    created_at: datetime
    updated_at: datetime
    acceptance_items: list[AcceptanceItemResponse] = Field(default_factory=list)


class PaginatedRequirementsResponse(BaseModel):
    items: list[RequirementResponse]
    total: int
    page: int
    page_size: int


class NextDraftKeyResponse(BaseModel):
    key: str
    next_number: int


class CreateRequirementRequest(BaseModel):
    key: str | None = Field(
        default=None,
        max_length=64,
        pattern=r"^(?:|#[A-Za-z0-9][A-Za-z0-9._-]*|[A-Za-z0-9][A-Za-z0-9._-]*)$",
    )
    title: str = Field(min_length=1, max_length=200)
    owner: str | None = Field(default=None, max_length=64)
    content_md: str = ""


class UpdateRequirementRequest(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=200)
    owner: str | None = Field(default=None, max_length=64)
    content_md: str | None = None
    key: str | None = Field(default=None, max_length=64)
    acceptance_items: list[str] | None = None


class ImportRequirementRow(BaseModel):
    key: str = Field(default="", max_length=64)
    title: str = Field(min_length=1, max_length=200)


class ImportRequirementsRequest(BaseModel):
    rows: list[ImportRequirementRow] = Field(min_length=1, max_length=1000)
    update_existing: bool = False
    release_id: uuid.UUID | None = None
    owner: str | None = Field(default=None, max_length=64)


class ImportRequirementsResponse(BaseModel):
    created: int
    updated: int
    skipped: int


class CreateAcceptanceItemRequest(BaseModel):
    content: str = Field(min_length=1, max_length=500)


class SavePredevAnalysisRequest(BaseModel):
    markdown: str = Field(default="", max_length=200_000)
    analysis_json: str = Field(default="", max_length=100_000)


class RequirementCollisionItem(BaseModel):
    requirement_id: uuid.UUID
    requirement_key: str
    requirement_title: str
    owner: str = ""
    shared_repository_ids: list[uuid.UUID]
    shared_repository_aliases: list[str]
    workspace_slugs: list[str] = Field(default_factory=list)
    release_id: uuid.UUID | None = None
    release_name: str | None = None
    release_date: str | None = None
    has_predev_analysis: bool = False
    overlapping_code_anchors: list[str] = Field(default_factory=list)


class RequirementCollisionsResponse(BaseModel):
    repository_ids: list[uuid.UUID]
    repository_aliases: list[str]
    items: list[RequirementCollisionItem]
