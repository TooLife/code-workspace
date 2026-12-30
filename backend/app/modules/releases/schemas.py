from __future__ import annotations

import uuid
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field, field_validator


class ReleaseResponse(BaseModel):
    id: uuid.UUID
    name: str
    notes_md: str
    release_date: str | None
    published_at: datetime | None
    archived_at: datetime | None
    created_at: datetime
    updated_at: datetime
    requirement_ids: list[uuid.UUID] = Field(default_factory=list)


class PaginatedReleasesResponse(BaseModel):
    items: list[ReleaseResponse]
    total: int
    page: int
    page_size: int


class CreateReleaseRequest(BaseModel):
    name: str | None = Field(default=None, max_length=120)
    notes_md: str = ""
    release_date: str | None = Field(default=None, max_length=32)
    requirement_ids: list[uuid.UUID] = Field(default_factory=list)
    token: str | None = None

    @field_validator("name")
    @classmethod
    def name_not_blank(cls, value: str | None) -> str | None:
        if value is None:
            return None
        stripped = value.strip()
        if not stripped:
            raise ValueError("版本名称不能为空")
        return stripped


class VersionNumberingItemPreview(BaseModel):
    id: uuid.UUID
    release_date: str | None
    current_name: str
    next_name: str
    status: Literal["archived", "published", "planned", "undated"]
    frozen: bool
    changed: bool


class VersionNumberingResponse(BaseModel):
    enabled: bool
    baseline: str
    start_version: str
    latest: str
    published_count: int
    items: list[VersionNumberingItemPreview] = Field(default_factory=list)


class VersionNumberingPreviewResponse(BaseModel):
    enabled: bool
    start_version: str
    summary: str
    token: str
    merged: bool = False
    items: list[VersionNumberingItemPreview] = Field(default_factory=list)


class UpdateVersionBaselineRequest(BaseModel):
    enabled: bool | None = None
    start_version: str | None = Field(default=None, min_length=1, max_length=32)
    baseline: str | None = Field(default=None, min_length=1, max_length=32)


class PushPlanSettingsResponse(BaseModel):
    project_name: str
    version_type: str


class UpdatePushPlanSettingsRequest(BaseModel):
    project_name: str | None = Field(default=None, max_length=200)
    version_type: str | None = Field(default=None, max_length=80)


class PushPlanRequirementResponse(BaseModel):
    key: str
    title: str


class PushPlanRepositoryResponse(BaseModel):
    repository_id: uuid.UUID
    alias: str
    branches: list[str]
    commit_compare_branch: str


class PushPlanResponse(BaseModel):
    version_name: str
    release_date: str | None
    project_name: str
    version_type: str
    wiki: str
    scripts: str
    configs: str
    requirements: list[PushPlanRequirementResponse]
    repositories: list[PushPlanRepositoryResponse]


class PushPlanAiRequirementResponse(PushPlanRequirementResponse):
    content_md: str


class PushPlanAiSourceResponse(PushPlanResponse):
    requirements: list[PushPlanAiRequirementResponse]


class SavePushPlanRequest(BaseModel):
    project_name: str | None = Field(default=None, max_length=200)
    version_type: str | None = Field(default=None, max_length=80)
    wiki: str | None = None
    scripts: str | None = None
    configs: str | None = None


class UpdateReleaseRequest(BaseModel):
    notes_md: str | None = None
    release_date: str | None = Field(default=None, max_length=32)
    token: str | None = None


class SplitReleaseRequest(BaseModel):
    release_date: str = Field(min_length=10, max_length=32)
    requirement_ids: list[uuid.UUID] = Field(min_length=1)
    token: str | None = None


class PlanChangeResponse(BaseModel):
    id: uuid.UUID
    release_date: str | None = None
    from_name: str
    to_name: str


class PlanPreviewResponse(BaseModel):
    summary: str
    token: str
    merged: bool = False
    name: str = ""
    expected_release_id: uuid.UUID | None = None
    changes: list[PlanChangeResponse] = Field(default_factory=list)


class LinkRequirementRequest(BaseModel):
    requirement_id: uuid.UUID


class ReplaceReleaseRequirementsRequest(BaseModel):
    requirement_ids: list[uuid.UUID] = Field(default_factory=list)


class ScheduleRequirementRequest(BaseModel):
    release_date: str = Field(min_length=10, max_length=32)
    expected_release_id: uuid.UUID | None = None
    token: str | None = None
