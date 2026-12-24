from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field

WatchMode = Literal["mcp_watch", "webhook", "hybrid"]
CiStageStatus = Literal["skipped", "pending", "running", "succeeded", "failed", "timeout"]
DeployStageStatus = Literal["skipped", "pending", "syncing", "synced", "degraded", "failed", "timeout"]
WatchOverallStatus = Literal["watching", "succeeded", "failed", "timeout", "cancelled"]
PipelineStage = Literal["ci", "deploy"]
PipelineEventSource = Literal[
    "mcp_ci",
    "mcp_argocd",
    "webhook_gitlab",
    "webhook_github",
    "webhook_argocd",
    "webhook_generic",
    "manual",
]


class CreateDeployWatchRequest(BaseModel):
    repository_id: uuid.UUID | None = None
    repo_alias: str = Field(default="", max_length=120)
    workspace_id: uuid.UUID | None = None
    requirement_id: uuid.UUID | None = None
    release_id: uuid.UUID | None = None
    source_branch: str = Field(default="", max_length=120)
    target_branch: str = Field(default="test", max_length=64)
    environment: str = Field(default="test", max_length=64)
    commit_sha: str = Field(default="", max_length=64)
    watch_mode: WatchMode = "hybrid"
    track_ci: bool = True
    track_deploy: bool = True
    notify_members: list[str] = Field(default_factory=list, max_length=20)


class RecordPipelineEventRequest(BaseModel):
    source: PipelineEventSource = "manual"
    stage: PipelineStage = "ci"
    status: str = Field(min_length=1, max_length=24)
    summary: str = Field(default="", max_length=2000)
    external_url: str = Field(default="", max_length=1000)
    commit_sha: str = Field(default="", max_length=64)
    branch: str = Field(default="", max_length=120)
    raw_payload: dict[str, Any] = Field(default_factory=dict)


class PipelineEventResponse(BaseModel):
    id: uuid.UUID
    watch_id: uuid.UUID | None = None
    source: str
    stage: str
    status: str
    repo_alias: str = ""
    branch: str = ""
    commit_sha: str = ""
    summary: str = ""
    external_url: str = ""
    created_at: datetime


class DeployWatchResponse(BaseModel):
    id: uuid.UUID
    owner: str = ""
    owner_display_name: str = ""
    repository_id: uuid.UUID | None = None
    repo_alias: str = ""
    workspace_id: uuid.UUID | None = None
    requirement_id: uuid.UUID | None = None
    release_id: uuid.UUID | None = None
    source_branch: str = ""
    target_branch: str = "test"
    environment: str = "test"
    commit_sha: str = ""
    watch_mode: str = "hybrid"
    ci_status: str = "pending"
    ci_summary: str = ""
    ci_url: str = ""
    deploy_status: str = "pending"
    deploy_summary: str = ""
    deploy_url: str = ""
    overall_status: str = "watching"
    notify_members: list[str] = Field(default_factory=list)
    last_checked_at: datetime | None = None
    finished_at: datetime | None = None
    created_at: datetime
    updated_at: datetime
    events: list[PipelineEventResponse] = Field(default_factory=list)


class PaginatedDeployWatchesResponse(BaseModel):
    items: list[DeployWatchResponse]
    total: int
    page: int
    page_size: int


class WebhookIngestResponse(BaseModel):
    accepted: bool = True
    matched_watch_id: uuid.UUID | None = None
    overall_status: str = ""
    unlocked_handoff_ids: list[str] = Field(default_factory=list)
    notification_state: str = ""
    message: str = ""
