"""Push plan defaults and per-release drafts.

Revision ID: 0003
Revises: 0002
Create Date: 2026-12-06
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0003"
down_revision: str | None = "0002"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "push_plan_settings",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=False),
        sa.Column("project_name", sa.String(200), nullable=False),
        sa.Column("version_type", sa.String(80), nullable=False),
    )
    op.create_table(
        "push_plans",
        sa.Column("release_id", sa.Uuid(), sa.ForeignKey("releases.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("project_name", sa.String(200), nullable=False, server_default=""),
        sa.Column("version_type", sa.String(80), nullable=False, server_default=""),
        sa.Column("wiki", sa.Text(), nullable=False, server_default=""),
        sa.Column("scripts", sa.Text(), nullable=False, server_default=""),
        sa.Column("configs", sa.Text(), nullable=False, server_default=""),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
    )


def downgrade() -> None:
    op.drop_table("push_plans")
    op.drop_table("push_plan_settings")
