from __future__ import annotations

from datetime import datetime

from pydantic import BaseModel, Field


class MemberImHandles(BaseModel):
    wecom_userid: str = Field(default="", max_length=120)
    mobile: str = Field(default="", max_length=32)
    feishu_open_id: str = Field(default="", max_length=120)


class MemberResponse(BaseModel):
    slug: str
    display_name: str
    aliases: list[str] = Field(default_factory=list)
    im_handles: MemberImHandles = Field(default_factory=MemberImHandles)
    active_requirement_count: int = 0
    active_workspace_count: int = 0
    last_seen_at: datetime | None = None
    created_at: datetime | None = None
    updated_at: datetime | None = None


class MemberListResponse(BaseModel):
    items: list[MemberResponse]


class UpdateMemberRequest(BaseModel):
    display_name: str | None = Field(default=None, max_length=120)
    aliases: list[str] | None = Field(default=None, max_length=20)
    im_handles: MemberImHandles | None = None


class ClaimUnownedResponse(BaseModel):
    member: str
    requirements: int
    workspaces: int
    chat_sessions: int
    chat_attachments: int
