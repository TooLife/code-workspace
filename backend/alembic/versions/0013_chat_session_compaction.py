"""Add chat session compaction summary fields.

Revision ID: 0013
Revises: 0012
Create Date: 2026-12-12
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0013"
down_revision: str | None = "0012"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "chat_sessions",
        sa.Column("summary_md", sa.Text(), nullable=False, server_default=""),
    )
    op.add_column(
        "chat_sessions",
        sa.Column("summary_upto_seq", sa.Integer(), nullable=False, server_default="0"),
    )
    op.add_column(
        "chat_sessions",
        sa.Column("compacted_at", sa.DateTime(timezone=True), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("chat_sessions", "compacted_at")
    op.drop_column("chat_sessions", "summary_upto_seq")
    op.drop_column("chat_sessions", "summary_md")
