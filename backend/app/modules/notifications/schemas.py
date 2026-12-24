from __future__ import annotations

import uuid
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field


class NotificationChannelResponse(BaseModel):
    id: uuid.UUID
    platform: str
    purpose: str
    webhook: str
    secret_set: bool


class NotificationChannelInput(BaseModel):
    platform: Literal["wecom", "feishu"]
    purpose: Literal["plan", "review", "team"] = "plan"
    webhook: str = Field(min_length=8, max_length=500)
    secret: str = ""


class PushPlanNotificationPreview(BaseModel):
    content: str
    token: str
    previous: str | None
    platform: str
    stale: bool = False


class NotifyPushPlanRequest(BaseModel):
    token: str = ""
    content: str = ""
    confirm_repeat: bool = False
    confirm_stale: bool = False


class NotifyPushPlanResponse(BaseModel):
    state: str
    message: str


class NotificationDeliveryResponse(BaseModel):
    id: uuid.UUID
    state: str
    message: str
    created_at: datetime
    content: str


class ReplaceNotificationsRequest(BaseModel):
    channels: list[NotificationChannelInput] = Field(default_factory=list, max_length=10)


class TeamReminderRequest(BaseModel):
    target_members: list[str] = Field(default_factory=list, max_length=20)
    title: str = Field(default="", max_length=200)
    content: str = Field(min_length=1, max_length=4000)
    event_type: str = Field(default="team_remind", max_length=40)
    ref_id: str | None = Field(default=None, max_length=120)
    confirm_repeat: bool = False


class TeamReminderResponse(BaseModel):
    state: str
    message: str
    platform: str = ""
    mentioned_members: list[str] = Field(default_factory=list)
    missing_im_handles: list[str] = Field(default_factory=list)
