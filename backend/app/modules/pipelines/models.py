from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, Index, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.infra.db.base import Base, TimestampMixin


class DeployWatchModel(TimestampMixin, Base):
    __tablename__ = "deploy_watches"
    __table_args__ = (
        Index("ix_deploy_watches_owner_status", "owner", "overall_status"),
        Index("ix_deploy_watches_repo_env", "repo_alias", "environment"),
        Index("ix_deploy_watches_commit_sha", "commit_sha"),
    )

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    owner: Mapped[str] = mapped_column(String(64), default="", server_default="")
    repository_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("repositories.id", ondelete="SET NULL"), nullable=True
    )
    repo_alias: Mapped[str] = mapped_column(String(120), default="", server_default="")
    workspace_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("workspaces.id", ondelete="SET NULL"), nullable=True
    )
    requirement_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("requirements.id", ondelete="SET NULL"), nullable=True
    )
    release_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("releases.id", ondelete="SET NULL"), nullable=True
    )
    source_branch: Mapped[str] = mapped_column(String(120), default="", server_default="")
    target_branch: Mapped[str] = mapped_column(String(64), default="test", server_default="test")
    environment: Mapped[str] = mapped_column(String(64), default="test", server_default="test")
    commit_sha: Mapped[str] = mapped_column(String(64), default="", server_default="")
    watch_mode: Mapped[str] = mapped_column(String(24), default="hybrid", server_default="hybrid")
    ci_status: Mapped[str] = mapped_column(String(24), default="pending", server_default="pending")
    ci_summary: Mapped[str] = mapped_column(Text, default="", server_default="")
    ci_url: Mapped[str] = mapped_column(Text, default="", server_default="")
    deploy_status: Mapped[str] = mapped_column(
        String(24), default="pending", server_default="pending"
    )
    deploy_summary: Mapped[str] = mapped_column(Text, default="", server_default="")
    deploy_url: Mapped[str] = mapped_column(Text, default="", server_default="")
    overall_status: Mapped[str] = mapped_column(
        String(24), default="watching", server_default="watching"
    )
    notify_members_json: Mapped[str] = mapped_column(Text, default="[]", server_default="[]")
    last_checked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class PipelineEventModel(Base):
    __tablename__ = "pipeline_events"
    __table_args__ = (Index("ix_pipeline_events_watch_created", "watch_id", "created_at"),)

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    watch_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("deploy_watches.id", ondelete="CASCADE"), nullable=True
    )
    source: Mapped[str] = mapped_column(
        String(32), default="webhook_generic", server_default="webhook_generic"
    )
    stage: Mapped[str] = mapped_column(String(24), default="ci", server_default="ci")
    status: Mapped[str] = mapped_column(String(24), default="running", server_default="running")
    repo_alias: Mapped[str] = mapped_column(String(120), default="", server_default="")
    branch: Mapped[str] = mapped_column(String(120), default="", server_default="")
    commit_sha: Mapped[str] = mapped_column(String(64), default="", server_default="")
    summary: Mapped[str] = mapped_column(Text, default="", server_default="")
    external_url: Mapped[str] = mapped_column(Text, default="", server_default="")
    raw_payload_json: Mapped[str] = mapped_column(Text, default="{}", server_default="{}")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
