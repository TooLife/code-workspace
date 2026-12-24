from __future__ import annotations

import uuid
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field


class WorkspaceRepositoryResponse(BaseModel):
    repository_id: uuid.UUID
    branch: str
    from_ref: str
    mode: str
    subpath: str = ""
    sort_order: int


class WorkspaceResponse(BaseModel):
    id: uuid.UUID
    slug: str
    owner: str = ""
    description: str
    kind: str
    requirement_id: uuid.UUID | None
    archived_at: datetime | None
    created_at: datetime
    updated_at: datetime
    local_state: str = "not_created"
    repositories: list[WorkspaceRepositoryResponse] = Field(default_factory=list)


class PaginatedWorkspacesResponse(BaseModel):
    items: list[WorkspaceResponse]
    total: int
    page: int
    page_size: int


class WorkspaceRepositoryInput(BaseModel):
    repository_id: uuid.UUID
    branch: str = Field(min_length=1, max_length=200)
    from_ref: str = Field(default="", max_length=200)
    mode: Literal["worktree", "checkout"]
    subpath: str = Field(default="", max_length=200)


class UpdateWorkspaceRequest(BaseModel):
    slug: str | None = Field(
        default=None,
        min_length=1,
        max_length=120,
        pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]*$",
    )
    owner: str | None = Field(default=None, max_length=64)
    description: str | None = Field(default=None, max_length=4000)
    requirement_id: uuid.UUID | None = None
    repositories: list[WorkspaceRepositoryInput] | None = None


class CreateWorkspaceRequest(BaseModel):
    slug: str = Field(min_length=1, max_length=120, pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
    owner: str | None = Field(default=None, max_length=64)
    description: str = ""
    kind: Literal["local", "virtual"] = "local"
    requirement_id: uuid.UUID | None = None
    repositories: list[WorkspaceRepositoryInput] = Field(default_factory=list)


class MountReceiptRequest(BaseModel):
    state: Literal["ready", "removed"]
    directory: str = ""


class MountReceiptResponse(BaseModel):
    id: uuid.UUID
    workspace_id: uuid.UUID
    device_id: str = ""
    member: str = ""
    state: str
    directory: str
    created_at: datetime
