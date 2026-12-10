from __future__ import annotations

import uuid

from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.core.exceptions import ConflictError, NotFoundError
from app.infra.db.base import utcnow
from app.modules.releases.models import ReleaseModel, ReleaseRequirementModel
from app.modules.repositories.models import RepositoryModel
from app.modules.repositories.service import normalize_subpath
from app.modules.requirements.models import RequirementModel
from app.modules.workspaces.models import (
    MountReceiptModel,
    WorkspaceModel,
    WorkspaceRepositoryModel,
)
from app.modules.workspaces.schemas import (
    CreateWorkspaceRequest,
    MountReceiptRequest,
    UpdateWorkspaceRequest,
    WorkspaceResponse,
)


class WorkspaceService:
    def __init__(self, session: AsyncSession) -> None:
        self.session = session

    async def list_workspaces(
        self, page: int, page_size: int, *, include_archived: bool = False
    ) -> tuple[list[WorkspaceModel], int]:
        archived_requirements = (
            select(ReleaseRequirementModel.requirement_id)
            .join(ReleaseModel, ReleaseModel.id == ReleaseRequirementModel.release_id)
            .where(ReleaseModel.archived_at.is_not(None))
        )
        cancelled_requirements = select(RequirementModel.id).where(
            RequirementModel.cancelled_at.is_not(None)
        )
        statement = select(WorkspaceModel)
        if not include_archived:
            statement = statement.where(
                WorkspaceModel.archived_at.is_(None),
                or_(
                    WorkspaceModel.requirement_id.is_(None),
                    WorkspaceModel.requirement_id.not_in(archived_requirements),
                ),
                or_(
                    WorkspaceModel.requirement_id.is_(None),
                    WorkspaceModel.requirement_id.not_in(cancelled_requirements),
                ),
            )
        total = await self.session.scalar(select(func.count()).select_from(statement.subquery()))
        rows = (
            await self.session.scalars(
                statement.options(selectinload(WorkspaceModel.repositories))
                .order_by(WorkspaceModel.created_at.desc())
                .offset((page - 1) * page_size)
                .limit(page_size)
            )
        ).all()
        return list(rows), int(total or 0)

    async def get_workspace(self, workspace_id: uuid.UUID) -> WorkspaceModel:
        row = await self.session.scalar(
            select(WorkspaceModel)
            .options(selectinload(WorkspaceModel.repositories))
            .where(WorkspaceModel.id == workspace_id)
        )
        if row is None:
            raise NotFoundError("Workspace 不存在")
        return row

    async def create_workspace(self, body: CreateWorkspaceRequest) -> WorkspaceModel:
        if body.requirement_id is not None:
            requirement = await self.session.get(RequirementModel, body.requirement_id)
            if requirement is None:
                raise NotFoundError("需求不存在")
        for item in body.repositories:
            repository = await self.session.get(RepositoryModel, item.repository_id)
            if repository is None:
                raise NotFoundError("仓库不存在")
        row = WorkspaceModel(
            slug=body.slug,
            description=body.description,
            kind=body.kind,
            requirement_id=body.requirement_id,
        )
        for index, item in enumerate(body.repositories):
            row.repositories.append(
                WorkspaceRepositoryModel(
                    repository_id=item.repository_id,
                    branch=item.branch,
                    from_ref=item.from_ref,
                    mode=item.mode,
                    subpath=normalize_subpath(item.subpath, "子目录无效"),
                    sort_order=index,
                )
            )
        self.session.add(row)
        await self.session.commit()
        await self.session.refresh(row, attribute_names=["repositories"])
        return row

    async def update_workspace(
        self, workspace_id: uuid.UUID, body: UpdateWorkspaceRequest
    ) -> WorkspaceModel:
        row = await self.get_workspace(workspace_id)
        changed = False
        if body.slug is not None:
            row.slug = body.slug
            changed = True
        if body.description is not None:
            row.description = body.description
            changed = True
        if body.requirement_id is not None:
            if row.archived_at is not None:
                raise ConflictError("已归档 Workspace 不能关联需求")
            requirement = await self.session.get(RequirementModel, body.requirement_id)
            if requirement is None:
                raise NotFoundError("需求不存在")
            row.requirement_id = body.requirement_id
            changed = True
        if body.repositories is not None:
            for item in body.repositories:
                repository = await self.session.get(RepositoryModel, item.repository_id)
                if repository is None:
                    raise NotFoundError("仓库不存在")
            row.repositories.clear()
            for index, item in enumerate(body.repositories):
                row.repositories.append(
                    WorkspaceRepositoryModel(
                        repository_id=item.repository_id,
                        branch=item.branch,
                        from_ref=item.from_ref,
                        mode=item.mode,
                        subpath=normalize_subpath(item.subpath, "子目录无效"),
                        sort_order=index,
                    )
                )
            changed = True
        if changed:
            row.updated_at = utcnow()
            await self.session.commit()
            await self.session.refresh(row, attribute_names=["repositories"])
        return row

    async def latest_mount_states(self, workspace_ids: list[uuid.UUID]) -> dict[uuid.UUID, str]:
        if not workspace_ids:
            return {}
        rows = (
            await self.session.execute(
                select(MountReceiptModel.workspace_id, MountReceiptModel.state)
                .where(MountReceiptModel.workspace_id.in_(workspace_ids))
                .order_by(MountReceiptModel.created_at.desc())
            )
        ).all()
        states: dict[uuid.UUID, str] = {}
        for workspace_id, state in rows:
            states.setdefault(workspace_id, state)
        return states

    async def present(self, row: WorkspaceModel) -> WorkspaceResponse:
        return (await self.present_many([row]))[0]

    async def present_many(self, rows: list[WorkspaceModel]) -> list[WorkspaceResponse]:
        states = await self.latest_mount_states([row.id for row in rows])
        items: list[WorkspaceResponse] = []
        for row in rows:
            response = WorkspaceResponse.model_validate(row, from_attributes=True)
            state = states.get(row.id)
            if state:
                response.local_state = state
            items.append(response)
        return items

    async def archive_workspace(self, workspace_id: uuid.UUID) -> WorkspaceModel:
        row = await self.get_workspace(workspace_id)
        if row.requirement_id is not None:
            raise ConflictError("已关联需求的 Workspace 随需求归档，请恢复对应版本或需求")
        row.archived_at = utcnow()
        row.updated_at = utcnow()
        await self.session.commit()
        await self.session.refresh(row)
        return row

    async def restore_workspace(self, workspace_id: uuid.UUID) -> WorkspaceModel:
        row = await self.get_workspace(workspace_id)
        if row.requirement_id is not None:
            raise ConflictError("已关联需求的 Workspace 随需求归档，请恢复对应版本或需求")
        row.archived_at = None
        row.updated_at = utcnow()
        await self.session.commit()
        await self.session.refresh(row)
        return row

    async def delete_workspace(self, workspace_id: uuid.UUID) -> None:
        row = await self.get_workspace(workspace_id)
        await self.session.delete(row)
        await self.session.commit()

    async def record_mount(self, workspace_id: uuid.UUID, body: MountReceiptRequest) -> MountReceiptModel:
        row = await self.get_workspace(workspace_id)
        if body.state == "ready" and row.kind == "virtual":
            row.kind = "local"
            row.updated_at = utcnow()
        receipt = MountReceiptModel(
            workspace_id=workspace_id,
            state=body.state,
            directory=body.directory,
            created_at=utcnow(),
        )
        self.session.add(receipt)
        await self.session.commit()
        await self.session.refresh(receipt)
        return receipt
