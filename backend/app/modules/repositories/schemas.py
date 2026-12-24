from __future__ import annotations

import uuid
from datetime import datetime

from pydantic import BaseModel, Field


class LinkedRequirementResponse(BaseModel):
    id: uuid.UUID
    key: str
    title: str
    owner: str = ""


class RepositoryGroupBrief(BaseModel):
    id: uuid.UUID
    name: str
    is_primary: bool = True


class RepositoryPipelineConfig(BaseModel):
    ci_project_key: str = Field(default="", max_length=160)
    argocd_app_test: str = Field(default="", max_length=160)
    argocd_app_staging: str = Field(default="", max_length=160)
    wiki_url: str = Field(default="", max_length=500)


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
    pipeline_config: RepositoryPipelineConfig = Field(default_factory=RepositoryPipelineConfig)
    groups: list[RepositoryGroupBrief] = Field(default_factory=list)
    created_at: datetime
    updated_at: datetime


class PaginatedRepositoriesResponse(BaseModel):
    items: list[RepositoryResponse]
    total: int
    page: int
    page_size: int


class RepositoryGroupMemberInput(BaseModel):
    repository_id: uuid.UUID
    is_primary: bool = True
    sort_order: int | None = None


class RepositoryGroupMemberResponse(BaseModel):
    repository_id: uuid.UUID
    alias: str
    remote_url: str | None
    subpath: str = ""
    commit_compare_branch: str
    review_enabled: bool
    ai_summary_enabled: bool = False
    is_primary: bool = True
    sort_order: int = 0


class RepositoryGroupResponse(BaseModel):
    id: uuid.UUID
    name: str
    description: str
    sort_order: int
    primary_count: int
    total_count: int
    members: list[RepositoryGroupMemberResponse] = Field(default_factory=list)
    created_at: datetime
    updated_at: datetime


class RepositoryGroupListResponse(BaseModel):
    items: list[RepositoryGroupResponse]
    total: int


class CreateRepositoryGroupRequest(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    description: str = Field(default="", max_length=500)
    sort_order: int = 0
    members: list[RepositoryGroupMemberInput] = Field(default_factory=list)


class UpdateRepositoryGroupRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    description: str | None = Field(default=None, max_length=500)
    sort_order: int | None = None
    members: list[RepositoryGroupMemberInput] | None = None


class CreateRepositoryRequest(BaseModel):
    alias: str = Field(min_length=1, max_length=120, pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
    remote_url: str | None = Field(default=None, max_length=500)
    subpath: str = Field(default="", max_length=200)
    commit_compare_branch: str = Field(default="production", min_length=1, max_length=200)
    review_enabled: bool = True
    ai_summary_enabled: bool = False
    pipeline_config: RepositoryPipelineConfig | None = None


class UpdateRepositoryRequest(BaseModel):
    alias: str | None = Field(
        default=None,
        min_length=1,
        max_length=120,
        pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]*$",
    )
    remote_url: str | None = Field(default=None, max_length=500)
    subpath: str | None = Field(default=None, max_length=200)
    commit_compare_branch: str | None = Field(default=None, min_length=1, max_length=200)
    review_enabled: bool | None = None
    ai_summary_enabled: bool | None = None
    ai_summary_json: str | None = Field(default=None, max_length=200_000)
    ai_summary_head: str | None = Field(default=None, max_length=64)
    ai_summary_error: str | None = Field(default=None, max_length=500)
    pipeline_config: RepositoryPipelineConfig | None = None
