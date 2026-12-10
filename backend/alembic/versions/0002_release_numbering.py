"""Release numbering baseline.

Revision ID: 0002
Revises: 0001
Create Date: 2026-12-06
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0002"
down_revision: str | None = "0001"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "release_numbering",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=False),
        sa.Column("baseline", sa.String(32), nullable=False),
    )
    op.execute("INSERT INTO release_numbering (id, baseline) VALUES (1, 'V1.9.12')")


def downgrade() -> None:
    op.drop_table("release_numbering")
