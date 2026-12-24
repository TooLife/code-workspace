from __future__ import annotations

import uuid

from sqlalchemy import and_, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.api.context import normalize_member_slug
from app.core.exceptions import ConflictError, NotFoundError
from app.infra.db.base import utcnow
from app.modules.members.service import MemberService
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
    WorkspaceRepositoryInput,
    WorkspaceResponse,
)


class WorkspaceService:
    def __init__(self, session: AsyncSession) -> None:
        self.session = session

    async def list_workspaces(
        self,
        page: int,
        page_size: int,
        *,
        include_archived: bool = False,
        owner: str | None = None,
    ) -> tuple[list[WorkspaceModel], int]:
        statement = select(WorkspaceModel)
        if not include_archived:
            archived_requirements = (
                select(ReleaseRequirementModel.requirement_id)
                .join(ReleaseModel, ReleaseModel.id == ReleaseRequirementModel.release_id)
                .where(ReleaseModel.archived_at.is_not(None))
            )
            cancelled_requirements = select(RequirementModel.id).where(
                RequirementModel.cancelled_at.is_not(None)
            )
            statement = statement.where(
                WorkspaceModel.archived_at.is_(None),
                or_(
                    WorkspaceModel.requirement_id.is_(None),
                    and_(
                        WorkspaceModel.requirement_id.not_in(archived_requirements),
                        WorkspaceModel.requirement_id.not_in(cancelled_requirements),
                    ),
                ),
            )
        if owner is not None and owner.strip():
            owner_filter = "" if owner.strip() == "__unowned__" else normalize_member_slug(owner)
            statement = statement.where(WorkspaceModel.owner == owner_filter)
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

    async def _build_repositories(
        self, items: list[WorkspaceRepositoryInput]
    ) -> list[WorkspaceRepositoryModel]:
        repo_ids = {item.repository_id for item in items}
        if repo_ids:
            existing_ids = set(
                (
                    await self.session.scalars(
                        select(RepositoryModel.id).where(RepositoryModel.id.in_(repo_ids))
                    )
                ).all()
            )
            if existing_ids != repo_ids:
                raise NotFoundError("仓库不存在")
        return [
            WorkspaceRepositoryModel(
                repository_id=item.repository_id,
                branch=item.branch,
                from_ref=item.from_ref,
                mode=item.mode,
                subpath=normalize_subpath(item.subpath, "子目录无效"),
                sort_order=index,
            )
            for index, item in enumerate(items)
        ]

    async def _resolve_owner_for_write(
        self, raw_owner: str | None, *, default_owner: str = ""
    ) -> str:
        candidate = raw_owner if raw_owner is not None else default_owner
        if not candidate or not candidate.strip():
            return ""
        resolved = await MemberService(self.session).resolve_member_slug(candidate)
        if not resolved or resolved == "__unowned__":
            return ""
        return resolved

    async def create_workspace(
        self, body: CreateWorkspaceRequest, *, default_owner: str = ""
    ) -> WorkspaceModel:
        if body.requirement_id is not None:
            if await self.session.get(RequirementModel, body.requirement_id) is None:
                raise NotFoundError("需求不存在")
        repositories = await self._build_repositories(body.repositories)
        owner = await self._resolve_owner_for_write(body.owner, default_owner=default_owner)
        row = WorkspaceModel(
            slug=body.slug,
            owner=owner,
            description=body.description,
            kind=body.kind,
            requirement_id=body.requirement_id,
            repositories=repositories,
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
        if "owner" in body.model_fields_set:
            row.owner = await self._resolve_owner_for_write(body.owner)
            changed = True
        if body.description is not None:
            row.description = body.description
            changed = True
        if "requirement_id" in body.model_fields_set:
            if body.requirement_id is not None:
                if row.archived_at is not None:
                    raise ConflictError("已归档 Workspace 不能关联需求")
                if await self.session.get(RequirementModel, body.requirement_id) is None:
                    raise NotFoundError("需求不存在")
            row.requirement_id = body.requirement_id
            changed = True
        if body.repositories is not None:
            repositories = await self._build_repositories(body.repositories)
            row.repositories.clear()
            row.repositories.extend(repositories)
            changed = True
        if changed:
            row.updated_at = utcnow()
            await self.session.commit()
            await self.session.refresh(row, attribute_names=["repositories"])
        return row

    async def latest_mount_states(
        self, workspace_ids: list[uuid.UUID], *, device_id: str = ""
    ) -> dict[uuid.UUID, str]:
        if not workspace_ids:
            return {}
        ranked = (
            select(
                MountReceiptModel.workspace_id.label("workspace_id"),
                MountReceiptModel.state.label("state"),
                func.row_number()
                .over(
                    partition_by=MountReceiptModel.workspace_id,
                    order_by=(MountReceiptModel.created_at.desc(), MountReceiptModel.id.desc()),
                )
                .label("rn"),
            )
            .where(
                MountReceiptModel.workspace_id.in_(workspace_ids),
                MountReceiptModel.device_id == device_id,
            )
            .subquery()
        )
        rows = (
            await self.session.execute(
                select(ranked.c.workspace_id, ranked.c.state).where(ranked.c.rn == 1)
            )
        ).all()
        return {workspace_id: state for workspace_id, state in rows}

    async def present(self, row: WorkspaceModel, *, device_id: str = "") -> WorkspaceResponse:
        return (await self.present_many([row], device_id=device_id))[0]

    async def present_many(
        self, rows: list[WorkspaceModel], *, device_id: str = ""
    ) -> list[WorkspaceResponse]:
        states = await self.latest_mount_states([row.id for row in rows], device_id=device_id)
        items: list[WorkspaceResponse] = []
        for row in rows:
            response = WorkspaceResponse.model_validate(row, from_attributes=True)
            if state := states.get(row.id):
                response.local_state = state
            items.append(response)
        return items

    async def _set_archived(self, workspace_id: uuid.UUID, *, archived: bool) -> WorkspaceModel:
        row = await self.get_workspace(workspace_id)
        if row.requirement_id is not None:
            raise ConflictError("已关联需求的 Workspace 随需求归档，请恢复对应版本或需求")
        now = utcnow()
        row.archived_at = now if archived else None
        row.updated_at = now
        await self.session.commit()
        await self.session.refresh(row)
        return row

    async def archive_workspace(self, workspace_id: uuid.UUID) -> WorkspaceModel:
        return await self._set_archived(workspace_id, archived=True)

    async def restore_workspace(self, workspace_id: uuid.UUID) -> WorkspaceModel:
        return await self._set_archived(workspace_id, archived=False)

    async def delete_workspace(self, workspace_id: uuid.UUID) -> None:
        row = await self.get_workspace(workspace_id)
        await self.session.delete(row)
        await self.session.commit()

    async def record_mount(
        self,
        workspace_id: uuid.UUID,
        body: MountReceiptRequest,
        *,
        device_id: str = "",
        member: str = "",
    ) -> MountReceiptModel:
        row = await self.get_workspace(workspace_id)
        if body.state == "ready" and row.kind == "virtual":
            row.kind = "local"
            row.updated_at = utcnow()
        receipt = MountReceiptModel(
            workspace_id=workspace_id,
            device_id=device_id,
            member=member,
            state=body.state,
            directory=body.directory,
            created_at=utcnow(),
        )
        self.session.add(receipt)
        await self.session.commit()
        await self.session.refresh(receipt)
        return receipt
