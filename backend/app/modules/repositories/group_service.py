from __future__ import annotations

import uuid

from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.exceptions import AppError, ConflictError, NotFoundError
from app.infra.db.base import utcnow
from app.modules.repositories.models import (
    RepositoryGroupMemberModel,
    RepositoryGroupModel,
    RepositoryModel,
)
from app.modules.repositories.schemas import (
    CreateRepositoryGroupRequest,
    RepositoryGroupBrief,
    RepositoryGroupMemberInput,
    RepositoryGroupMemberResponse,
    RepositoryGroupResponse,
    UpdateRepositoryGroupRequest,
)


async def groups_by_repository(
    session: AsyncSession, repository_ids: list[uuid.UUID]
) -> dict[uuid.UUID, list[RepositoryGroupBrief]]:
    if not repository_ids:
        return {}
    rows = (
        await session.execute(
            select(
                RepositoryGroupMemberModel.repository_id,
                RepositoryGroupModel.id,
                RepositoryGroupModel.name,
                RepositoryGroupMemberModel.is_primary,
            )
            .join(
                RepositoryGroupModel,
                RepositoryGroupModel.id == RepositoryGroupMemberModel.group_id,
            )
            .where(RepositoryGroupMemberModel.repository_id.in_(repository_ids))
            .order_by(RepositoryGroupModel.sort_order, RepositoryGroupModel.name)
        )
    ).all()
    grouped: dict[uuid.UUID, list[RepositoryGroupBrief]] = {}
    for repo_id, group_id, group_name, is_primary in rows:
        grouped.setdefault(repo_id, []).append(
            RepositoryGroupBrief(id=group_id, name=group_name, is_primary=bool(is_primary))
        )
    return grouped


class RepositoryGroupService:
    def __init__(self, session: AsyncSession) -> None:
        self.session = session

    async def list_groups(self) -> list[RepositoryGroupResponse]:
        groups = list(
            (
                await self.session.scalars(
                    select(RepositoryGroupModel).order_by(
                        RepositoryGroupModel.sort_order, RepositoryGroupModel.name
                    )
                )
            ).all()
        )
        if not groups:
            return []
        group_ids = [group.id for group in groups]
        members_by_group = await self._load_members(group_ids)
        return [
            self._to_response(group, members_by_group.get(group.id, [])) for group in groups
        ]

    async def get_group(self, group_id: uuid.UUID) -> RepositoryGroupResponse:
        group = await self.session.get(RepositoryGroupModel, group_id)
        if group is None:
            raise NotFoundError("仓库分组不存在")
        members_by_group = await self._load_members([group.id])
        return self._to_response(group, members_by_group.get(group.id, []))

    async def create_group(
        self, body: CreateRepositoryGroupRequest
    ) -> RepositoryGroupResponse:
        name = body.name.strip()
        if not name:
            raise AppError("分组名称不能为空")
        existing = await self.session.scalar(
            select(RepositoryGroupModel).where(RepositoryGroupModel.name == name)
        )
        if existing is not None:
            raise ConflictError("仓库分组名称已存在", code="REPOSITORY_GROUP_NAME_TAKEN")
        validated_members = await self._validate_members(body.members)
        group = RepositoryGroupModel(
            name=name,
            description=body.description.strip(),
            sort_order=body.sort_order,
        )
        self.session.add(group)
        await self.session.flush()
        for index, member in enumerate(validated_members):
            self.session.add(
                RepositoryGroupMemberModel(
                    group_id=group.id,
                    repository_id=member.repository_id,
                    is_primary=member.is_primary,
                    sort_order=member.sort_order if member.sort_order else index,
                )
            )
        await self.session.commit()
        return await self.get_group(group.id)

    async def update_group(
        self, group_id: uuid.UUID, body: UpdateRepositoryGroupRequest
    ) -> RepositoryGroupResponse:
        group = await self.session.get(RepositoryGroupModel, group_id)
        if group is None:
            raise NotFoundError("仓库分组不存在")
        if body.name is not None:
            name = body.name.strip()
            if not name:
                raise AppError("分组名称不能为空")
            if name != group.name:
                existing = await self.session.scalar(
                    select(RepositoryGroupModel).where(
                        RepositoryGroupModel.name == name,
                        RepositoryGroupModel.id != group.id,
                    )
                )
                if existing is not None:
                    raise ConflictError("仓库分组名称已存在", code="REPOSITORY_GROUP_NAME_TAKEN")
                group.name = name
        if body.description is not None:
            group.description = body.description.strip()
        if body.sort_order is not None:
            group.sort_order = body.sort_order
        if body.members is not None:
            validated_members = await self._validate_members(body.members)
            await self.session.execute(
                delete(RepositoryGroupMemberModel).where(
                    RepositoryGroupMemberModel.group_id == group.id
                )
            )
            await self.session.flush()
            for index, member in enumerate(validated_members):
                self.session.add(
                    RepositoryGroupMemberModel(
                        group_id=group.id,
                        repository_id=member.repository_id,
                        is_primary=member.is_primary,
                        sort_order=member.sort_order if member.sort_order else index,
                    )
                )
        group.updated_at = utcnow()
        await self.session.commit()
        return await self.get_group(group.id)

    async def delete_group(self, group_id: uuid.UUID) -> None:
        group = await self.session.get(RepositoryGroupModel, group_id)
        if group is None:
            raise NotFoundError("仓库分组不存在")
        await self.session.execute(
            delete(RepositoryGroupMemberModel).where(
                RepositoryGroupMemberModel.group_id == group.id
            )
        )
        await self.session.delete(group)
        await self.session.commit()

    async def _validate_members(
        self, members: list[RepositoryGroupMemberInput]
    ) -> list[RepositoryGroupMemberInput]:
        seen: set[uuid.UUID] = set()
        normalized: list[RepositoryGroupMemberInput] = []
        for item in members:
            if item.repository_id in seen:
                raise ConflictError("同一仓库在分组中不能重复添加")
            seen.add(item.repository_id)
            normalized.append(item)
        if seen:
            existing_ids = set(
                (
                    await self.session.scalars(
                        select(RepositoryModel.id).where(RepositoryModel.id.in_(seen))
                    )
                ).all()
            )
            missing = seen - existing_ids
            if missing:
                raise NotFoundError("部分仓库不存在")
        return normalized

    async def _load_members(
        self, group_ids: list[uuid.UUID]
    ) -> dict[uuid.UUID, list[RepositoryGroupMemberResponse]]:
        rows = (
            await self.session.execute(
                select(RepositoryGroupMemberModel, RepositoryModel)
                .join(
                    RepositoryModel,
                    RepositoryModel.id == RepositoryGroupMemberModel.repository_id,
                )
                .where(RepositoryGroupMemberModel.group_id.in_(group_ids))
                .order_by(
                    RepositoryGroupMemberModel.is_primary.desc(),
                    RepositoryGroupMemberModel.sort_order,
                    RepositoryModel.alias,
                )
            )
        ).all()
        by_group: dict[uuid.UUID, list[RepositoryGroupMemberResponse]] = {}
        for link, repo in rows:
            by_group.setdefault(link.group_id, []).append(
                RepositoryGroupMemberResponse(
                    repository_id=repo.id,
                    alias=repo.alias,
                    remote_url=repo.remote_url,
                    subpath=repo.subpath,
                    commit_compare_branch=repo.commit_compare_branch,
                    review_enabled=repo.review_enabled,
                    ai_summary_enabled=repo.ai_summary_enabled,
                    is_primary=bool(link.is_primary),
                    sort_order=link.sort_order,
                )
            )
        return by_group

    def _to_response(
        self,
        group: RepositoryGroupModel,
        members: list[RepositoryGroupMemberResponse],
    ) -> RepositoryGroupResponse:
        primary_count = sum(1 for item in members if item.is_primary)
        return RepositoryGroupResponse(
            id=group.id,
            name=group.name,
            description=group.description,
            sort_order=group.sort_order,
            primary_count=primary_count,
            total_count=len(members),
            members=members,
            created_at=group.created_at,
            updated_at=group.updated_at,
        )
