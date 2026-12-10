from __future__ import annotations

import uuid

from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.core.exceptions import NotFoundError
from app.modules.archive.schemas import ArchivePreviewRequirement, ArchivePreviewResponse
from app.modules.releases.models import ReleaseModel, ReleaseRequirementModel
from app.modules.requirements.models import RequirementModel
from app.modules.workspaces.models import WorkspaceModel


class ArchiveService:
    def __init__(self, session: AsyncSession) -> None:
        self.session = session

    async def archive_preview(self, release_id: uuid.UUID) -> ArchivePreviewResponse:
        release = await self.session.get(ReleaseModel, release_id)
        if release is None:
            raise NotFoundError("版本不存在")
        requirement_ids = list(
            await self.session.scalars(
                select(ReleaseRequirementModel.requirement_id).where(
                    ReleaseRequirementModel.release_id == release_id
                )
            )
        )
        requirements = (
            list(
                await self.session.scalars(
                    select(RequirementModel).where(
                        RequirementModel.id.in_(requirement_ids),
                        RequirementModel.cancelled_at.is_(None),
                    )
                )
            )
            if requirement_ids
            else []
        )
        workspaces = (
            list(
                await self.session.scalars(
                    select(WorkspaceModel).where(
                        WorkspaceModel.requirement_id.in_([item.id for item in requirements])
                    )
                )
            )
            if requirements
            else []
        )
        grouped: dict[uuid.UUID, list[str]] = {}
        for workspace in workspaces:
            if workspace.requirement_id is None:
                continue
            grouped.setdefault(workspace.requirement_id, []).append(workspace.slug)
        rows = [
            ArchivePreviewRequirement(
                id=item.id,
                key=item.key,
                title=item.title,
                workspace_slug="、".join(grouped.get(item.id, [])),
                affected=True,
            )
            for item in sorted(requirements, key=lambda item: item.key)
        ]
        return ArchivePreviewResponse(
            name=release.name,
            archived=release.archived_at is not None,
            requirements=rows,
            requirement_count=len(rows),
            workspace_count=sum(len(names) for names in grouped.values()),
            retained_count=0,
        )

    async def archived_requirements(self) -> list[RequirementModel]:
        linked = (
            select(ReleaseRequirementModel.requirement_id)
            .join(ReleaseModel, ReleaseModel.id == ReleaseRequirementModel.release_id)
            .where(ReleaseModel.archived_at.is_not(None))
        )
        rows = (
            await self.session.scalars(
                select(RequirementModel)
                .where(
                    or_(
                        RequirementModel.cancelled_at.is_not(None),
                        RequirementModel.id.in_(linked),
                    )
                )
                .options(
                    selectinload(RequirementModel.acceptance_items),
                    selectinload(RequirementModel.repositories),
                )
                .order_by(RequirementModel.updated_at.desc())
            )
        ).all()
        return list(rows)

    async def archived_workspaces(self) -> list[WorkspaceModel]:
        rows = (
            await self.session.scalars(
                select(WorkspaceModel)
                .options(selectinload(WorkspaceModel.repositories))
                .where(
                    WorkspaceModel.archived_at.is_not(None),
                    WorkspaceModel.requirement_id.is_(None),
                )
                .order_by(WorkspaceModel.archived_at.desc())
            )
        ).all()
        return list(rows)
