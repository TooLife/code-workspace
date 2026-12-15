"""Add requirement pre-dev analysis persistence fields.

Revision ID: 0014
Revises: 0013
Create Date: 2026-12-13
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0014"
down_revision: str | None = "0013"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "requirements",
        sa.Column("predev_analysis_md", sa.Text(), nullable=False, server_default=""),
    )
    op.add_column(
        "requirements",
        sa.Column("predev_analysis_json", sa.Text(), nullable=False, server_default=""),
    )
    op.add_column(
        "requirements",
        sa.Column("predev_analysis_updated_at", sa.DateTime(timezone=True), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("requirements", "predev_analysis_updated_at")
    op.drop_column("requirements", "predev_analysis_json")
    op.drop_column("requirements", "predev_analysis_md")
