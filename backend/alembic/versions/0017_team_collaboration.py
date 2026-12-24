"""Add member IM handles, repository pipeline bindings, deploy watches, and agent handoffs.

Revision ID: 0017
Revises: 0016
Create Date: 2026-12-24
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0017"
down_revision: str | None = "0016"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "members",
        sa.Column("im_handles_json", sa.Text(), nullable=False, server_default="{}"),
    )
    op.add_column(
        "repositories",
        sa.Column("pipeline_config_json", sa.Text(), nullable=False, server_default="{}"),
    )

    op.create_table(
        "deploy_watches",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("owner", sa.String(64), nullable=False, server_default=""),
        sa.Column(
            "repository_id",
            sa.Uuid(),
            sa.ForeignKey("repositories.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column("repo_alias", sa.String(120), nullable=False, server_default=""),
        sa.Column(
            "workspace_id",
            sa.Uuid(),
            sa.ForeignKey("workspaces.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column(
            "requirement_id",
            sa.Uuid(),
            sa.ForeignKey("requirements.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column(
            "release_id",
            sa.Uuid(),
            sa.ForeignKey("releases.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column("source_branch", sa.String(120), nullable=False, server_default=""),
        sa.Column("target_branch", sa.String(64), nullable=False, server_default="test"),
        sa.Column("environment", sa.String(64), nullable=False, server_default="test"),
        sa.Column("commit_sha", sa.String(64), nullable=False, server_default=""),
        sa.Column("watch_mode", sa.String(24), nullable=False, server_default="hybrid"),
        sa.Column("ci_status", sa.String(24), nullable=False, server_default="pending"),
        sa.Column("ci_summary", sa.Text(), nullable=False, server_default=""),
        sa.Column("ci_url", sa.Text(), nullable=False, server_default=""),
        sa.Column("deploy_status", sa.String(24), nullable=False, server_default="pending"),
        sa.Column("deploy_summary", sa.Text(), nullable=False, server_default=""),
        sa.Column("deploy_url", sa.Text(), nullable=False, server_default=""),
        sa.Column("overall_status", sa.String(24), nullable=False, server_default="watching"),
        sa.Column("notify_members_json", sa.Text(), nullable=False, server_default="[]"),
        sa.Column("last_checked_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("finished_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
    )
    op.create_index("ix_deploy_watches_owner_status", "deploy_watches", ["owner", "overall_status"])
    op.create_index("ix_deploy_watches_repo_env", "deploy_watches", ["repo_alias", "environment"])
    op.create_index("ix_deploy_watches_commit_sha", "deploy_watches", ["commit_sha"])

    op.create_table(
        "pipeline_events",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column(
            "watch_id",
            sa.Uuid(),
            sa.ForeignKey("deploy_watches.id", ondelete="CASCADE"),
            nullable=True,
        ),
        sa.Column("source", sa.String(32), nullable=False, server_default="webhook_generic"),
        sa.Column("stage", sa.String(24), nullable=False, server_default="ci"),
        sa.Column("status", sa.String(24), nullable=False, server_default="running"),
        sa.Column("repo_alias", sa.String(120), nullable=False, server_default=""),
        sa.Column("branch", sa.String(120), nullable=False, server_default=""),
        sa.Column("commit_sha", sa.String(64), nullable=False, server_default=""),
        sa.Column("summary", sa.Text(), nullable=False, server_default=""),
        sa.Column("external_url", sa.Text(), nullable=False, server_default=""),
        sa.Column("raw_payload_json", sa.Text(), nullable=False, server_default="{}"),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
    )
    op.create_index(
        "ix_pipeline_events_watch_created", "pipeline_events", ["watch_id", "created_at"]
    )

    op.create_table(
        "agent_handoffs",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("from_member", sa.String(64), nullable=False, server_default=""),
        sa.Column("to_member", sa.String(64), nullable=False, server_default=""),
        sa.Column("title", sa.String(200), nullable=False),
        sa.Column("summary_md", sa.Text(), nullable=False, server_default=""),
        sa.Column("payload_json", sa.Text(), nullable=False, server_default="{}"),
        sa.Column(
            "requirement_id",
            sa.Uuid(),
            sa.ForeignKey("requirements.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column(
            "source_workspace_id",
            sa.Uuid(),
            sa.ForeignKey("workspaces.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column(
            "target_workspace_id",
            sa.Uuid(),
            sa.ForeignKey("workspaces.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column(
            "release_id",
            sa.Uuid(),
            sa.ForeignKey("releases.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column(
            "deploy_watch_id",
            sa.Uuid(),
            sa.ForeignKey("deploy_watches.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column("status", sa.String(24), nullable=False, server_default="pending"),
        sa.Column("response_note", sa.Text(), nullable=False, server_default=""),
        sa.Column("notified_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("accepted_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("completed_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
    )
    op.create_index("ix_agent_handoffs_to_status", "agent_handoffs", ["to_member", "status"])
    op.create_index("ix_agent_handoffs_from_created", "agent_handoffs", ["from_member", "created_at"])
    op.create_index("ix_agent_handoffs_deploy_watch", "agent_handoffs", ["deploy_watch_id"])


def downgrade() -> None:
    op.drop_index("ix_agent_handoffs_deploy_watch", table_name="agent_handoffs")
    op.drop_index("ix_agent_handoffs_from_created", table_name="agent_handoffs")
    op.drop_index("ix_agent_handoffs_to_status", table_name="agent_handoffs")
    op.drop_table("agent_handoffs")

    op.drop_index("ix_pipeline_events_watch_created", table_name="pipeline_events")
    op.drop_table("pipeline_events")

    op.drop_index("ix_deploy_watches_commit_sha", table_name="deploy_watches")
    op.drop_index("ix_deploy_watches_repo_env", table_name="deploy_watches")
    op.drop_index("ix_deploy_watches_owner_status", table_name="deploy_watches")
    op.drop_table("deploy_watches")

    op.drop_column("repositories", "pipeline_config_json")
    op.drop_column("members", "im_handles_json")
