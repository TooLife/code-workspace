from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, String, Text
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.infra.db.base import Base, TimestampMixin


class RequirementModel(TimestampMixin, Base):
    __tablename__ = "requirements"

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    key: Mapped[str] = mapped_column(String(64), unique=True)
    title: Mapped[str] = mapped_column(String(200))
    owner: Mapped[str] = mapped_column(String(64), default="", server_default="", index=True)
    content_md: Mapped[str] = mapped_column(Text, default="")
    predev_analysis_md: Mapped[str] = mapped_column(Text, default="")
    predev_analysis_json: Mapped[str] = mapped_column(Text, default="")
    predev_analysis_updated_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    cancelled_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

    acceptance_items: Mapped[list[AcceptanceItemModel]] = relationship(
        back_populates="requirement",
        cascade="all, delete-orphan",
        order_by="AcceptanceItemModel.sort_order",
    )


class AcceptanceItemModel(Base):
    __tablename__ = "acceptance_items"

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    requirement_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("requirements.id", ondelete="CASCADE")
    )
    content: Mapped[str] = mapped_column(Text)
    checked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    sort_order: Mapped[int] = mapped_column(default=0)

    requirement: Mapped[RequirementModel] = relationship(back_populates="acceptance_items")


class RequirementRepositoryModel(Base):
    """Legacy table retained for historical data safety; no longer written by domain logic."""

    __tablename__ = "requirement_repositories"

    requirement_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("requirements.id", ondelete="CASCADE"), primary_key=True
    )
    repository_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("repositories.id", ondelete="RESTRICT"), primary_key=True
    )
    branch: Mapped[str] = mapped_column(String(200))
    from_ref: Mapped[str] = mapped_column(String(200), default="")
    mode: Mapped[str] = mapped_column(String(16), default="worktree")
