"""Add team sharing members table, ownership fields, and device-scoped mount receipts.

Revision ID: 0016
Revises: 0015
Create Date: 2026-12-23
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0016"
down_revision: str | None = "0015"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "members",
        sa.Column("slug", sa.String(64), primary_key=True),
        sa.Column("display_name", sa.String(120), nullable=False, server_default=""),
        sa.Column("aliases_json", sa.Text(), nullable=False, server_default="[]"),
        sa.Column("last_seen_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
    )

    op.add_column(
        "requirements",
        sa.Column("owner", sa.String(64), nullable=False, server_default=""),
    )
    op.create_index("ix_requirements_owner", "requirements", ["owner"])

    op.add_column(
        "workspaces",
        sa.Column("owner", sa.String(64), nullable=False, server_default=""),
    )
    op.create_index("ix_workspaces_owner", "workspaces", ["owner"])

    op.add_column(
        "mount_receipts",
        sa.Column("device_id", sa.String(64), nullable=False, server_default=""),
    )
    op.add_column(
        "mount_receipts",
        sa.Column("member", sa.String(64), nullable=False, server_default=""),
    )
    op.create_index(
        "ix_mount_receipts_ws_device_created",
        "mount_receipts",
        ["workspace_id", "device_id", "created_at"],
    )

    op.add_column(
        "chat_sessions",
        sa.Column("owner", sa.String(64), nullable=False, server_default=""),
    )
    op.create_index("ix_chat_sessions_owner", "chat_sessions", ["owner"])

    op.add_column(
        "chat_attachments",
        sa.Column("owner", sa.String(64), nullable=False, server_default=""),
    )
    op.create_index("ix_chat_attachments_owner", "chat_attachments", ["owner"])

    op.add_column(
        "reviews",
        sa.Column("reviewer", sa.String(64), nullable=False, server_default=""),
    )


def downgrade() -> None:
    op.drop_column("reviews", "reviewer")

    op.drop_index("ix_chat_attachments_owner", table_name="chat_attachments")
    op.drop_column("chat_attachments", "owner")

    op.drop_index("ix_chat_sessions_owner", table_name="chat_sessions")
    op.drop_column("chat_sessions", "owner")

    op.drop_index("ix_mount_receipts_ws_device_created", table_name="mount_receipts")
    op.drop_column("mount_receipts", "member")
    op.drop_column("mount_receipts", "device_id")

    op.drop_index("ix_workspaces_owner", table_name="workspaces")
    op.drop_column("workspaces", "owner")

    op.drop_index("ix_requirements_owner", table_name="requirements")
    op.drop_column("requirements", "owner")

    op.drop_table("members")
