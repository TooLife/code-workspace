from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import Boolean, DateTime, ForeignKey, Index, Integer, LargeBinary, String, Text
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.infra.db.base import Base, TimestampMixin


class ChatSessionModel(TimestampMixin, Base):
    __tablename__ = "chat_sessions"

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    owner: Mapped[str] = mapped_column(String(64), default="", server_default="", index=True)
    title: Mapped[str] = mapped_column(String(200), default="新对话")
    pinned: Mapped[bool] = mapped_column(Boolean, default=False)
    last_message_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    summary_md: Mapped[str] = mapped_column(Text, default="", server_default="")
    summary_upto_seq: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    compacted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

    messages: Mapped[list[ChatMessageModel]] = relationship(
        back_populates="session",
        cascade="all, delete-orphan",
        order_by="ChatMessageModel.seq, ChatMessageModel.created_at, ChatMessageModel.id",
    )


class ChatMessageModel(TimestampMixin, Base):
    __tablename__ = "chat_messages"
    __table_args__ = (Index("ix_chat_messages_session_seq", "session_id", "seq"),)

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    session_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("chat_sessions.id", ondelete="CASCADE")
    )
    seq: Mapped[int] = mapped_column(Integer)
    role: Mapped[str] = mapped_column(String(16))
    content_md: Mapped[str] = mapped_column(Text, default="")
    mentions_json: Mapped[str] = mapped_column(Text, default="[]")
    steps_json: Mapped[str] = mapped_column(Text, default="[]")
    status: Mapped[str] = mapped_column(String(24), default="completed")
    error_message: Mapped[str] = mapped_column(Text, default="")

    session: Mapped[ChatSessionModel] = relationship(back_populates="messages")
    action_cards: Mapped[list[ChatActionCardModel]] = relationship(
        back_populates="message",
        cascade="all, delete-orphan",
        order_by="ChatActionCardModel.created_at",
    )
    attachments: Mapped[list[ChatAttachmentModel]] = relationship(
        back_populates="message",
        cascade="all, delete-orphan",
        order_by="ChatAttachmentModel.created_at, ChatAttachmentModel.id",
    )


class ChatActionCardModel(TimestampMixin, Base):
    __tablename__ = "chat_action_cards"
    __table_args__ = (
        Index("ix_chat_action_cards_session", "session_id"),
        Index("ix_chat_action_cards_message", "message_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    session_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("chat_sessions.id", ondelete="CASCADE")
    )
    message_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("chat_messages.id", ondelete="CASCADE")
    )
    intent: Mapped[str] = mapped_column(String(64))
    title: Mapped[str] = mapped_column(String(200))
    status: Mapped[str] = mapped_column(String(24), default="pending")
    payload_json: Mapped[str] = mapped_column(Text, default="{}")
    preview_json: Mapped[str] = mapped_column(Text, default="{}")
    result_json: Mapped[str] = mapped_column(Text, default="{}")
    error_message: Mapped[str] = mapped_column(Text, default="")

    message: Mapped[ChatMessageModel] = relationship(back_populates="action_cards")


class ChatAttachmentModel(TimestampMixin, Base):
    __tablename__ = "chat_attachments"
    __table_args__ = (
        Index("ix_chat_attachments_message", "message_id"),
        Index("ix_chat_attachments_session", "session_id"),
        Index("ix_chat_attachments_orphan_created", "message_id", "created_at"),
    )

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    owner: Mapped[str] = mapped_column(String(64), default="", server_default="", index=True)
    session_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("chat_sessions.id", ondelete="CASCADE"), nullable=True
    )
    message_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("chat_messages.id", ondelete="CASCADE"), nullable=True
    )
    filename: Mapped[str] = mapped_column(String(255), default="image.png")
    mime_type: Mapped[str] = mapped_column(String(64))
    size_bytes: Mapped[int] = mapped_column(Integer)
    width: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    height: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    sha256: Mapped[str] = mapped_column(String(64))
    vision_summary: Mapped[str] = mapped_column(Text, default="", server_default="")
    vision_model: Mapped[str] = mapped_column(String(120), default="", server_default="")
    vision_analyzed_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    data: Mapped[bytes] = mapped_column(LargeBinary)

    message: Mapped[ChatMessageModel | None] = relationship(back_populates="attachments")
