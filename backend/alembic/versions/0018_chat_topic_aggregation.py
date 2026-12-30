"""Add chat session entity links and topic digests tables.

Revision ID: 0018
Revises: 0017
Create Date: 2026-12-30
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0018"
down_revision: str | None = "0017"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "chat_session_links",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("owner", sa.String(length=64), server_default="", nullable=False),
        sa.Column("session_id", sa.Uuid(), nullable=False),
        sa.Column("entity_type", sa.String(length=24), nullable=False),
        sa.Column("entity_id", sa.String(length=120), nullable=False),
        sa.Column("entity_label", sa.String(length=200), server_default="", nullable=False),
        sa.Column("relation_kind", sa.String(length=24), server_default="mentioned", nullable=False),
        sa.Column("source", sa.String(length=24), server_default="auto_mention", nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(["session_id"], ["chat_sessions.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint(
            "session_id",
            "entity_type",
            "entity_id",
            name="uq_chat_session_links_session_entity",
        ),
    )
    op.create_index("ix_chat_session_links_owner", "chat_session_links", ["owner"])
    op.create_index(
        "ix_chat_session_links_owner_entity",
        "chat_session_links",
        ["owner", "entity_type", "entity_id"],
    )
    op.create_index("ix_chat_session_links_session", "chat_session_links", ["session_id"])

    op.create_table(
        "chat_topic_digests",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("owner", sa.String(length=64), server_default="", nullable=False),
        sa.Column("entity_type", sa.String(length=24), nullable=False),
        sa.Column("entity_id", sa.String(length=120), nullable=False),
        sa.Column("entity_label", sa.String(length=200), server_default="", nullable=False),
        sa.Column("digest_md", sa.Text(), server_default="", nullable=False),
        sa.Column("source_session_count", sa.Integer(), server_default="0", nullable=False),
        sa.Column("source_fingerprint", sa.String(length=64), server_default="", nullable=False),
        sa.Column("generated_by", sa.String(length=24), server_default="", nullable=False),
        sa.Column("generated_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint(
            "owner",
            "entity_type",
            "entity_id",
            name="uq_chat_topic_digests_owner_entity",
        ),
    )
    op.create_index("ix_chat_topic_digests_owner", "chat_topic_digests", ["owner"])


def downgrade() -> None:
    op.drop_index("ix_chat_topic_digests_owner", table_name="chat_topic_digests")
    op.drop_table("chat_topic_digests")
    op.drop_index("ix_chat_session_links_session", table_name="chat_session_links")
    op.drop_index("ix_chat_session_links_owner_entity", table_name="chat_session_links")
    op.drop_index("ix_chat_session_links_owner", table_name="chat_session_links")
    op.drop_table("chat_session_links")
