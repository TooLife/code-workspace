from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field

HandoffStatus = Literal[
    "waiting_deploy", "pending", "accepted", "changes_requested", "completed", "cancelled"
]
HandoffActionKind = Literal["accept", "request_changes", "complete", "deliver_now", "cancel"]


class HandoffRepoRef(BaseModel):
    alias: str = Field(min_length=1, max_length=120)
    branch: str = Field(default="", max_length=120)
    target_branch: str = Field(default="", max_length=64)
    commit_sha: str = Field(default="", max_length=64)
    changed_files: list[str] = Field(default_factory=list, max_length=60)
    api_contracts: list[str] = Field(default_factory=list, max_length=30)


class HandoffWikiLink(BaseModel):
    title: str = Field(default="", max_length=200)
    url: str = Field(min_length=1, max_length=1000)


class HandoffChecklistItem(BaseModel):
    text: str = Field(min_length=1, max_length=300)
    done: bool = False


class HandoffPayload(BaseModel):
    repositories: list[HandoffRepoRef] = Field(default_factory=list, max_length=20)
    wiki_links: list[HandoffWikiLink] = Field(default_factory=list, max_length=20)
    checklist: list[HandoffChecklistItem] = Field(default_factory=list, max_length=30)
    downstream_prompt: str = Field(default="", max_length=4000)
    test_env: dict[str, Any] = Field(default_factory=dict)


class CreateHandoffRequest(BaseModel):
    to_member: str = Field(min_length=1, max_length=120)
    from_member: str | None = Field(default=None, max_length=120)
    title: str = Field(min_length=1, max_length=200)
    summary_md: str = Field(default="", max_length=20000)
    payload: HandoffPayload = Field(default_factory=HandoffPayload)
    requirement_id: uuid.UUID | None = None
    source_workspace_id: uuid.UUID | None = None
    target_workspace_id: uuid.UUID | None = None
    release_id: uuid.UUID | None = None
    deploy_watch_id: uuid.UUID | None = None
    wait_for_deploy: bool = False
    notify_group: bool = True


class HandoffActionRequest(BaseModel):
    action: HandoffActionKind
    note: str = Field(default="", max_length=4000)
    target_workspace_id: uuid.UUID | None = None
    notify_group: bool = True


class HandoffDeployWatchBrief(BaseModel):
    id: uuid.UUID
    repo_alias: str = ""
    environment: str = "test"
    commit_sha: str = ""
    ci_status: str = "pending"
    deploy_status: str = "pending"
    overall_status: str = "watching"
    ci_summary: str = ""
    deploy_summary: str = ""
    ci_url: str = ""
    deploy_url: str = ""


class AgentHandoffResponse(BaseModel):
    id: uuid.UUID
    from_member: str = ""
    from_display_name: str = ""
    to_member: str = ""
    to_display_name: str = ""
    title: str
    summary_md: str = ""
    payload: HandoffPayload = Field(default_factory=HandoffPayload)
    requirement_id: uuid.UUID | None = None
    requirement_key: str = ""
    requirement_title: str = ""
    source_workspace_id: uuid.UUID | None = None
    source_workspace_slug: str = ""
    target_workspace_id: uuid.UUID | None = None
    target_workspace_slug: str = ""
    release_id: uuid.UUID | None = None
    deploy_watch_id: uuid.UUID | None = None
    deploy_watch: HandoffDeployWatchBrief | None = None
    status: HandoffStatus = "pending"
    response_note: str = ""
    notified_at: datetime | None = None
    accepted_at: datetime | None = None
    completed_at: datetime | None = None
    created_at: datetime
    updated_at: datetime
    notification_state: str = ""
    missing_im_handles: list[str] = Field(default_factory=list)


class PaginatedHandoffsResponse(BaseModel):
    items: list[AgentHandoffResponse]
    total: int
    page: int
    page_size: int


class HandoffSummaryResponse(BaseModel):
    member: str = ""
    inbox_pending: int = 0
    inbox_waiting_deploy: int = 0
    inbox_accepted: int = 0
    outbox_active: int = 0
