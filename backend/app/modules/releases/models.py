from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import Boolean, DateTime, ForeignKey, Integer, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from app.infra.db.base import Base, TimestampMixin


class ReleaseModel(TimestampMixin, Base):
    __tablename__ = "releases"

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    name: Mapped[str] = mapped_column(String(120), unique=True)
    notes_md: Mapped[str] = mapped_column(Text, default="")
    release_date: Mapped[str | None] = mapped_column(String(32), nullable=True)
    published_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    archived_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class ReleaseNumberingModel(Base):
    __tablename__ = "release_numbering"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=False)
    baseline: Mapped[str] = mapped_column(String(32), default="V1.9.12")
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    start_version: Mapped[str | None] = mapped_column(String(32), nullable=True, default=None)


class PushPlanSettingsModel(Base):
    __tablename__ = "push_plan_settings"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=False)
    project_name: Mapped[str] = mapped_column(String(200))
    version_type: Mapped[str] = mapped_column(String(80))


class PushPlanModel(Base):
    __tablename__ = "push_plans"

    release_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("releases.id", ondelete="CASCADE"), primary_key=True
    )
    project_name: Mapped[str] = mapped_column(String(200), default="")
    version_type: Mapped[str] = mapped_column(String(80), default="")
    wiki: Mapped[str] = mapped_column(Text, default="")
    scripts: Mapped[str] = mapped_column(Text, default="")
    configs: Mapped[str] = mapped_column(Text, default="")
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class ReleaseRequirementModel(Base):
    __tablename__ = "release_requirements"
    __table_args__ = (UniqueConstraint("requirement_id", name="uq_requirement_single_release"),)

    release_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("releases.id", ondelete="CASCADE"), primary_key=True
    )
    requirement_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("requirements.id", ondelete="CASCADE"), primary_key=True
    )
    sort_order: Mapped[int] = mapped_column(default=0)
