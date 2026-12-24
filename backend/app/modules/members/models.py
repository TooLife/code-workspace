from __future__ import annotations

from datetime import datetime

from sqlalchemy import DateTime, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.infra.db.base import Base, TimestampMixin


class MemberModel(TimestampMixin, Base):
    __tablename__ = "members"

    slug: Mapped[str] = mapped_column(String(64), primary_key=True)
    display_name: Mapped[str] = mapped_column(String(120), default="", server_default="")
    aliases_json: Mapped[str] = mapped_column(Text, default="[]", server_default="[]")
    im_handles_json: Mapped[str] = mapped_column(Text, default="{}", server_default="{}")
    last_seen_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
