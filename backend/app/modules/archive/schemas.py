from __future__ import annotations

import uuid

from pydantic import BaseModel, Field


class ArchivePreviewRequirement(BaseModel):
    id: uuid.UUID
    key: str
    title: str
    workspace_slug: str = ""
    affected: bool = True


class ArchivePreviewResponse(BaseModel):
    name: str
    archived: bool
    requirements: list[ArchivePreviewRequirement] = Field(default_factory=list)
    requirement_count: int
    workspace_count: int
    retained_count: int
