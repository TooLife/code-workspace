from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field

ChatRole = Literal["user", "assistant"]
ChatMessageStatus = Literal["completed", "streaming", "error"]
ActionCardStatus = Literal[
    "pending", "executing", "succeeded", "partial_failed", "failed", "cancelled"
]
ActionIntent = Literal[
    "task_plan",
    "create_requirement",
    "create_workspace",
    "schedule_requirement",
    "create_repository",
    "delete_requirement",
    "delete_workspace",
    "update_requirement",
    "update_workspace",
    "update_release",
    "update_repository",
    "save_repo_summary",
    "save_push_plan",
    "open_workspace_tool",
    "dispatch_workers",
    "archive_release",
    "send_notification",
    "manage_repository_group",
    "call_mcp_tool",
    "upsert_mcp_server",
    "system_upgrade",
    "configure_user",
    "create_handoff",
    "send_team_reminder",
    "start_deploy_watch",
    "system_control",
]


class ChatMention(BaseModel):
    type: Literal["requirement", "repository", "workspace", "release", "member"]
    id: str = Field(min_length=1, max_length=120)
    label: str = Field(min_length=1, max_length=200)


class ChatStep(BaseModel):
    id: str = Field(min_length=1, max_length=120)
    kind: Literal["thinking", "tool", "mcp", "sub_agent"]
    title: str = Field(min_length=1, max_length=200)
    subtitle: str = Field(default="", max_length=200)
    tool_name: str = Field(default="", max_length=200)
    server_name: str = Field(default="", max_length=200)
    duration_ms: int = Field(default=0, ge=0)
    status: Literal["running", "completed", "error"] = "completed"
    summary: str = ""
    detail: str = ""
    sub_agent: dict[str, Any] | None = None


class CreateActionCardInput(BaseModel):
    intent: ActionIntent
    title: str = Field(min_length=1, max_length=200)
    payload: dict[str, Any] = Field(default_factory=dict)
    preview: dict[str, Any] = Field(default_factory=dict)


class ChatActionCardResponse(BaseModel):
    id: uuid.UUID
    session_id: uuid.UUID
    message_id: uuid.UUID
    intent: str
    title: str
    status: str
    payload: dict[str, Any] = Field(default_factory=dict)
    preview: dict[str, Any] = Field(default_factory=dict)
    result: dict[str, Any] = Field(default_factory=dict)
    error_message: str = ""
    created_at: datetime
    updated_at: datetime


class UpdateActionCardRequest(BaseModel):
    status: ActionCardStatus | None = None
    title: str | None = Field(default=None, min_length=1, max_length=200)
    payload: dict[str, Any] | None = None
    preview: dict[str, Any] | None = None
    result: dict[str, Any] | None = None
    error_message: str | None = None


class ChatAttachmentResponse(BaseModel):
    id: uuid.UUID
    session_id: uuid.UUID | None = None
    message_id: uuid.UUID | None = None
    filename: str
    mime_type: str
    size_bytes: int
    width: int = 0
    height: int = 0
    vision_summary: str = ""
    vision_model: str = ""
    vision_analyzed_at: datetime | None = None
    url: str
    created_at: datetime


class UpdateChatAttachmentRequest(BaseModel):
    vision_summary: str = Field(min_length=1, max_length=4000)
    vision_model: str = Field(default="", max_length=120)


class CreateChatMessageRequest(BaseModel):
    role: ChatRole
    content_md: str = ""
    mentions: list[ChatMention] = Field(default_factory=list)
    steps: list[ChatStep] = Field(default_factory=list)
    status: ChatMessageStatus = "completed"
    error_message: str = ""
    action_cards: list[CreateActionCardInput] = Field(default_factory=list)
    attachment_ids: list[uuid.UUID] = Field(default_factory=list, max_length=5)


class ChatMessageResponse(BaseModel):
    id: uuid.UUID
    session_id: uuid.UUID
    seq: int
    role: str
    content_md: str
    mentions: list[dict[str, Any]] = Field(default_factory=list)
    steps: list[dict[str, Any]] = Field(default_factory=list)
    status: str
    error_message: str
    action_cards: list[ChatActionCardResponse] = Field(default_factory=list)
    attachments: list[ChatAttachmentResponse] = Field(default_factory=list)
    created_at: datetime
    updated_at: datetime


class CreateChatSessionRequest(BaseModel):
    title: str = Field(default="新对话", min_length=1, max_length=200)


class UpdateChatSessionRequest(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=200)
    pinned: bool | None = None
    archived: bool | None = None
    summary_md: str | None = None
    summary_upto_seq: int | None = Field(default=None, ge=0)


TopicEntityType = Literal["workspace", "requirement", "release", "repository"]
TopicRelationKind = Literal["mentioned", "artifact", "manual"]
TopicDigestStatus = Literal["fresh", "stale", "missing"]
ChatLifecycleState = Literal["active", "settled"]
ChatLifecycleScope = Literal["active", "settled", "all"]
ChatSettledReason = Literal["", "manual_archived", "entity_completed", "inactive_decay"]


class ChatSessionLinkResponse(BaseModel):
    id: uuid.UUID
    session_id: uuid.UUID
    entity_type: TopicEntityType
    entity_id: str
    entity_label: str
    relation_kind: TopicRelationKind
    source: str
    updated_at: datetime


class UpsertChatSessionLinkRequest(BaseModel):
    entity_type: TopicEntityType
    entity_id: str = Field(min_length=1, max_length=120)
    entity_label: str = Field(default="", max_length=200)


class ChatSessionSummaryResponse(BaseModel):
    id: uuid.UUID
    owner: str = ""
    title: str
    pinned: bool
    archived_at: datetime | None = None
    lifecycle_state: ChatLifecycleState = "active"
    settled_reason: ChatSettledReason = ""
    last_message_at: datetime | None = None
    summary_md: str = ""
    summary_upto_seq: int = 0
    compacted_at: datetime | None = None
    links: list[ChatSessionLinkResponse] = Field(default_factory=list)
    created_at: datetime
    updated_at: datetime


class ChatSessionDetailResponse(ChatSessionSummaryResponse):
    messages: list[ChatMessageResponse] = Field(default_factory=list)


class ChatTopicSummaryResponse(BaseModel):
    entity_type: TopicEntityType
    entity_id: str
    entity_label: str
    session_count: int
    active_session_count: int = 0
    settled_session_count: int = 0
    lifecycle_state: ChatLifecycleState = "active"
    is_entity_completed: bool = False
    last_message_at: datetime | None = None
    digest_status: TopicDigestStatus
    digest_preview: str = ""
    source_fingerprint: str = ""
    generated_by: str = ""
    generated_at: datetime | None = None
    sessions: list[ChatSessionSummaryResponse] = Field(default_factory=list)


class ChatTopicListResponse(BaseModel):
    items: list[ChatTopicSummaryResponse]
    unlinked_count: int = 0
    unlinked_active_count: int = 0
    unlinked_settled_count: int = 0
    total_topics: int = 0
    active_topic_count: int = 0
    settled_topic_count: int = 0


class ChatTopicSourceSession(BaseModel):
    session_id: uuid.UUID
    title: str
    relation_kind: TopicRelationKind
    last_message_at: datetime | None = None
    summary_md: str = ""
    recent_messages: list[str] = Field(default_factory=list)
    action_summaries: list[str] = Field(default_factory=list)
    other_entities: list[str] = Field(default_factory=list)


class ChatTopicDetailResponse(BaseModel):
    entity_type: TopicEntityType
    entity_id: str
    entity_label: str
    session_count: int
    digest_status: TopicDigestStatus
    digest_md: str = ""
    source_session_count: int = 0
    source_fingerprint: str = ""
    generated_by: str = ""
    generated_at: datetime | None = None
    sessions: list[ChatSessionSummaryResponse] = Field(default_factory=list)
    source_sessions: list[ChatTopicSourceSession] = Field(default_factory=list)


class SaveChatTopicDigestRequest(BaseModel):
    entity_label: str = Field(default="", max_length=200)
    digest_md: str = Field(min_length=1, max_length=20000)
    source_session_count: int = Field(ge=0)
    source_fingerprint: str = Field(min_length=1, max_length=64)
    generated_by: Literal["llm", "fallback"] = "llm"


class BackfillChatLinksResponse(BaseModel):
    sessions_scanned: int
    links_changed: int


class PaginatedChatSessionsResponse(BaseModel):
    items: list[ChatSessionSummaryResponse]
    total: int
    active_count: int = 0
    settled_count: int = 0
    page: int
    page_size: int


class ChatMessageSearchHit(BaseModel):
    message_id: uuid.UUID
    session_id: uuid.UUID
    session_title: str
    seq: int
    role: str
    snippet: str
    created_at: datetime


class ChatMessageSearchResponse(BaseModel):
    query: str
    items: list[ChatMessageSearchHit]
    total: int
