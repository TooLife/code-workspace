"""Stored repository summary text. Generation stays on the client.

Revision ID: 0009
Revises: 0008
Create Date: 2026-12-06
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0009"
down_revision: str | None = "0008"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "repositories",
        sa.Column("ai_summary_json", sa.Text(), nullable=False, server_default=""),
    )
    op.add_column(
        "repositories",
        sa.Column("ai_summary_head", sa.String(64), nullable=False, server_default=""),
    )
    op.add_column(
        "repositories",
        sa.Column("ai_summary_error", sa.Text(), nullable=False, server_default=""),
    )
    op.add_column(
        "repositories",
        sa.Column("ai_summary_updated_at", sa.DateTime(timezone=True), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("repositories", "ai_summary_updated_at")
    op.drop_column("repositories", "ai_summary_error")
    op.drop_column("repositories", "ai_summary_head")
    op.drop_column("repositories", "ai_summary_json")
