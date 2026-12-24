from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import Boolean, DateTime, ForeignKey, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.infra.db.base import Base, TimestampMixin


class RepositoryModel(TimestampMixin, Base):
    __tablename__ = "repositories"

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    alias: Mapped[str] = mapped_column(String(120), unique=True)
    remote_url: Mapped[str | None] = mapped_column(Text, nullable=True)
    subpath: Mapped[str] = mapped_column(String(200), default="")
    commit_compare_branch: Mapped[str] = mapped_column(String(200), default="production")
    review_enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    ai_summary_enabled: Mapped[bool] = mapped_column(Boolean, default=False)
    ai_summary_json: Mapped[str] = mapped_column(Text, default="")
    ai_summary_head: Mapped[str] = mapped_column(String(64), default="")
    ai_summary_error: Mapped[str] = mapped_column(Text, default="")
    ai_summary_updated_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    pipeline_config_json: Mapped[str] = mapped_column(Text, default="{}", server_default="{}")


class RepositoryGroupModel(TimestampMixin, Base):
    __tablename__ = "repository_groups"

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    name: Mapped[str] = mapped_column(String(120), unique=True)
    description: Mapped[str] = mapped_column(Text, default="")
    sort_order: Mapped[int] = mapped_column(Integer, default=0)


class RepositoryGroupMemberModel(Base):
    __tablename__ = "repository_group_members"

    group_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("repository_groups.id", ondelete="CASCADE"), primary_key=True
    )
    repository_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("repositories.id", ondelete="CASCADE"), primary_key=True, index=True
    )
    is_primary: Mapped[bool] = mapped_column(Boolean, default=True)
    sort_order: Mapped[int] = mapped_column(Integer, default=0)
