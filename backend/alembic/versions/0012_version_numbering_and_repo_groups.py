"""Add version numbering toggle/start_version and repository module groups.

Revision ID: 0012
Revises: 0011
Create Date: 2026-12-12
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0012"
down_revision: str | None = "0011"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "release_numbering",
        sa.Column("enabled", sa.Boolean(), nullable=False, server_default=sa.true()),
    )
    op.add_column(
        "release_numbering",
        sa.Column("start_version", sa.String(32), nullable=True),
    )
    op.create_table(
        "repository_groups",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("name", sa.String(120), nullable=False, unique=True),
        sa.Column("description", sa.Text(), nullable=False, server_default=""),
        sa.Column("sort_order", sa.Integer(), nullable=False, server_default="0"),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
    )
    op.create_table(
        "repository_group_members",
        sa.Column(
            "group_id",
            sa.Uuid(),
            sa.ForeignKey("repository_groups.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column(
            "repository_id",
            sa.Uuid(),
            sa.ForeignKey("repositories.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("is_primary", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("sort_order", sa.Integer(), nullable=False, server_default="0"),
    )
    op.create_index(
        "ix_repository_group_members_repository_id",
        "repository_group_members",
        ["repository_id"],
    )


def downgrade() -> None:
    op.drop_index(
        "ix_repository_group_members_repository_id", table_name="repository_group_members"
    )
    op.drop_table("repository_group_members")
    op.drop_table("repository_groups")
    op.drop_column("release_numbering", "start_version")
    op.drop_column("release_numbering", "enabled")
