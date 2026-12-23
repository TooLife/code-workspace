"""Add chat_attachments table for multimodal chat images and cached vision summaries.

Revision ID: 0015
Revises: 0014
Create Date: 2026-12-23
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0015"
down_revision: str | None = "0014"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "chat_attachments",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column(
            "session_id",
            sa.Uuid(),
            sa.ForeignKey("chat_sessions.id", ondelete="CASCADE"),
            nullable=True,
        ),
        sa.Column(
            "message_id",
            sa.Uuid(),
            sa.ForeignKey("chat_messages.id", ondelete="CASCADE"),
            nullable=True,
        ),
        sa.Column("filename", sa.String(255), nullable=False, server_default="image.png"),
        sa.Column("mime_type", sa.String(64), nullable=False),
        sa.Column("size_bytes", sa.Integer(), nullable=False),
        sa.Column("width", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("height", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("sha256", sa.String(64), nullable=False),
        sa.Column("vision_summary", sa.Text(), nullable=False, server_default=""),
        sa.Column("vision_model", sa.String(120), nullable=False, server_default=""),
        sa.Column("vision_analyzed_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("data", sa.LargeBinary(), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
    )
    op.create_index("ix_chat_attachments_message", "chat_attachments", ["message_id"])
    op.create_index("ix_chat_attachments_session", "chat_attachments", ["session_id"])
    op.create_index(
        "ix_chat_attachments_orphan_created",
        "chat_attachments",
        ["message_id", "created_at"],
    )


def downgrade() -> None:
    op.drop_index("ix_chat_attachments_orphan_created", table_name="chat_attachments")
    op.drop_index("ix_chat_attachments_session", table_name="chat_attachments")
    op.drop_index("ix_chat_attachments_message", table_name="chat_attachments")
    op.drop_table("chat_attachments")
