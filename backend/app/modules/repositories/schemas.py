from __future__ import annotations

import uuid
from datetime import datetime

from pydantic import BaseModel, Field


class LinkedRequirementResponse(BaseModel):
    id: uuid.UUID
    key: str
    title: str


class RepositoryResponse(BaseModel):
    id: uuid.UUID
    alias: str
    remote_url: str | None
    subpath: str = ""
    commit_compare_branch: str
    review_enabled: bool
    ai_summary_enabled: bool = False
    ai_summary_json: str = ""
    ai_summary_head: str = ""
    ai_summary_error: str = ""
    ai_summary_updated_at: datetime | None = None
    created_at: datetime
    updated_at: datetime


class PaginatedRepositoriesResponse(BaseModel):
    items: list[RepositoryResponse]
    total: int
    page: int
    page_size: int


class CreateRepositoryRequest(BaseModel):
    alias: str = Field(min_length=1, max_length=120, pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
    remote_url: str | None = Field(default=None, max_length=500)
    subpath: str = Field(default="", max_length=200)
    commit_compare_branch: str = Field(default="production", min_length=1, max_length=200)
    review_enabled: bool = True
    ai_summary_enabled: bool = False


class UpdateRepositoryRequest(BaseModel):
    remote_url: str | None = Field(default=None, max_length=500)
    subpath: str | None = Field(default=None, max_length=200)
    commit_compare_branch: str | None = Field(default=None, min_length=1, max_length=200)
    review_enabled: bool | None = None
    ai_summary_enabled: bool | None = None
    ai_summary_json: str | None = Field(default=None, max_length=200_000)
    ai_summary_head: str | None = Field(default=None, max_length=64)
    ai_summary_error: str | None = Field(default=None, max_length=500)
