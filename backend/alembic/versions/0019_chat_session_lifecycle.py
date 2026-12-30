"""Add archived_at lifecycle field to chat_sessions.

Revision ID: 0019
Revises: 0018
Create Date: 2026-12-30
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0019"
down_revision: str | None = "0018"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "chat_sessions",
        sa.Column("archived_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.create_index("ix_chat_sessions_archived_at", "chat_sessions", ["archived_at"])


def downgrade() -> None:
    op.drop_index("ix_chat_sessions_archived_at", table_name="chat_sessions")
    op.drop_column("chat_sessions", "archived_at")
