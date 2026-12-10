from __future__ import annotations

import re
import uuid
from datetime import UTC, datetime

from sqlalchemy import delete, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.core.exceptions import AppError, ConflictError, NotFoundError
from app.infra.db.base import utcnow
from app.modules.releases.models import ReleaseModel, ReleaseRequirementModel
from app.modules.repositories.models import RepositoryModel
from app.modules.requirements.models import (
    AcceptanceItemModel,
    RequirementModel,
    RequirementRepositoryModel,
)
from app.modules.requirements.schemas import (
    CreateAcceptanceItemRequest,
    CreateRequirementRequest,
    ImportRequirementsRequest,
    ImportRequirementsResponse,
    NextDraftKeyResponse,
    RequirementRepositoryInput,
    UpdateRequirementRequest,
)
from app.modules.workspaces.models import WorkspaceModel

_SHORT_DRAFT_KEY = re.compile(r"^D-(\d+)$")
_IMPORT_KEY = re.compile(r"^(?:#\d+|D-\d{1,12}|DRAFT-[A-Za-z0-9-]{1,58})$")


def format_draft_key(number: int) -> str:
    return f"D-{number:03d}"


def is_temporary_key(value: str) -> bool:
    return bool(_SHORT_DRAFT_KEY.fullmatch(value) or value.startswith("DRAFT-"))


class RequirementService:
    def __init__(self, session: AsyncSession) -> None:
        self.session = session

    async def list_requirements(
        self, page: int, page_size: int, *, include_archived: bool = False
    ) -> tuple[list[RequirementModel], int]:
        archived_ids = (
            select(ReleaseRequirementModel.requirement_id)
            .join(ReleaseModel, ReleaseModel.id == ReleaseRequirementModel.release_id)
            .where(ReleaseModel.archived_at.is_not(None))
        )
        statement = select(RequirementModel)
        if not include_archived:
            statement = statement.where(
                RequirementModel.id.not_in(archived_ids),
                RequirementModel.cancelled_at.is_(None),
            )
        total = await self.session.scalar(select(func.count()).select_from(statement.subquery()))
        rows = (
            await self.session.scalars(
                statement.options(
                    selectinload(RequirementModel.acceptance_items),
                    selectinload(RequirementModel.repositories),
                )
                .order_by(RequirementModel.created_at.desc())
                .offset((page - 1) * page_size)
                .limit(page_size)
            )
        ).all()
        return list(rows), int(total or 0)

    async def get_requirement(self, requirement_id: uuid.UUID) -> RequirementModel:
        row = await self.session.scalar(
            select(RequirementModel)
            .options(
                selectinload(RequirementModel.acceptance_items),
                selectinload(RequirementModel.repositories),
            )
            .where(RequirementModel.id == requirement_id)
        )
        if row is None:
            raise NotFoundError("需求不存在")
        return row

    async def next_draft_number(self) -> int:
        keys = (
            await self.session.scalars(
                select(RequirementModel.key).where(RequirementModel.key.like("D-%"))
            )
        ).all()
        highest = 0
        for key in keys:
            match = _SHORT_DRAFT_KEY.fullmatch(key)
            if match:
                highest = max(highest, int(match.group(1)))
        return highest + 1

    async def next_draft_key(self) -> NextDraftKeyResponse:
        number = await self.next_draft_number()
        return NextDraftKeyResponse(key=format_draft_key(number), next_number=number)

    async def create_requirement(self, body: CreateRequirementRequest) -> RequirementModel:
        key = (body.key or "").strip()
        if not key:
            key = format_draft_key(await self.next_draft_number())
        existing = await self.session.scalar(
            select(RequirementModel).where(RequirementModel.key == key)
        )
        if existing is not None:
            raise ConflictError("需求标识已存在", code="REQUIREMENT_KEY_TAKEN")
        seen: set[uuid.UUID] = set()
        for item in body.repositories:
            if item.repository_id in seen:
                raise ConflictError("同一仓库只能映射一次")
            seen.add(item.repository_id)
            if await self.session.get(RepositoryModel, item.repository_id) is None:
                raise NotFoundError("仓库不存在")
        row = RequirementModel(key=key, title=body.title, content_md=body.content_md)
        self.session.add(row)
        await self.session.flush()
        await self.session.refresh(row, attribute_names=["repositories"])
        for item in body.repositories:
            row.repositories.append(
                RequirementRepositoryModel(
                    repository_id=item.repository_id,
                    branch=item.branch,
                    mode=item.mode,
                )
            )
        await self.session.commit()
        await self.session.refresh(row, attribute_names=["acceptance_items", "repositories"])
        return row

    async def update_requirement(
        self, requirement_id: uuid.UUID, body: UpdateRequirementRequest
    ) -> RequirementModel:
        row = await self.get_requirement(requirement_id)
        if row.cancelled_at is not None:
            raise ConflictError("已取消的需求不能修改", code="REQUIREMENT_CANCELLED")
        if body.title is not None:
            row.title = body.title
        if body.content_md is not None:
            row.content_md = body.content_md
        if body.key is not None:
            if not is_temporary_key(row.key):
                raise ConflictError("只有临时编号可以补录")
            digits = body.key.strip().removeprefix("#")
            if not digits.isdigit():
                raise AppError("正式编号应为数字")
            key = "#" + digits
            taken = await self.session.scalar(
                select(RequirementModel).where(
                    RequirementModel.key == key, RequirementModel.id != row.id
                )
            )
            if taken is not None:
                raise ConflictError("需求标识已存在", code="REQUIREMENT_KEY_TAKEN")
            row.key = key
        if "repositories" in body.model_fields_set:
            await self._replace_repositories(row, body.repositories or [])
        row.updated_at = utcnow()
        await self.session.commit()
        await self.session.refresh(row)
        return row

    async def _replace_repositories(
        self, row: RequirementModel, items: list[RequirementRepositoryInput]
    ) -> None:
        seen: set[uuid.UUID] = set()
        for item in items:
            if item.repository_id in seen:
                raise ConflictError("同一仓库只能映射一次")
            seen.add(item.repository_id)
            if await self.session.get(RepositoryModel, item.repository_id) is None:
                raise NotFoundError("仓库不存在")
        row.repositories.clear()
        for item in items:
            row.repositories.append(
                RequirementRepositoryModel(
                    repository_id=item.repository_id,
                    branch=item.branch,
                    mode=item.mode,
                )
            )

    async def cancel_requirement(self, requirement_id: uuid.UUID) -> RequirementModel:
        row = await self.get_requirement(requirement_id)
        row.cancelled_at = datetime.now(UTC)
        row.updated_at = utcnow()
        await self.session.commit()
        await self.session.refresh(row)
        return row

    async def restore_requirement(self, requirement_id: uuid.UUID) -> RequirementModel:
        row = await self.get_requirement(requirement_id)
        row.cancelled_at = None
        row.updated_at = utcnow()
        await self.session.commit()
        await self.session.refresh(row)
        return row

    async def delete_requirement(self, requirement_id: uuid.UUID) -> None:
        row = await self.get_requirement(requirement_id)
        await self.session.execute(
            delete(ReleaseRequirementModel).where(
                ReleaseRequirementModel.requirement_id == requirement_id
            )
        )
        await self.session.execute(
            update(WorkspaceModel)
            .where(WorkspaceModel.requirement_id == requirement_id)
            .values(requirement_id=None, updated_at=utcnow())
        )
        await self.session.delete(row)
        await self.session.commit()

    async def import_requirements(
        self, body: ImportRequirementsRequest
    ) -> ImportRequirementsResponse:
        normalized: list[tuple[str, str]] = []
        seen: set[str] = set()
        draft_cursor: int | None = None
        for index, row in enumerate(body.rows, start=1):
            raw_key = row.key.strip()
            if not raw_key:
                if draft_cursor is None:
                    draft_cursor = await self.next_draft_number()
                key: str | None = format_draft_key(draft_cursor)
                while key in seen:
                    draft_cursor += 1
                    key = format_draft_key(draft_cursor)
                draft_cursor += 1
            else:
                key = self._import_key(raw_key)
            title = row.title.strip()
            if key is None or not title:
                raise AppError(f"第 {index} 条编号或标题无效")
            if key in seen:
                raise AppError(f"导入内容中编号重复：{key}，请移除重复行")
            seen.add(key)
            normalized.append((key, title))
        release = None
        if body.release_id is not None:
            release = await self.session.get(ReleaseModel, body.release_id)
            if release is None:
                raise NotFoundError("目标版本不存在")
        existing_rows = (
            await self.session.scalars(
                select(RequirementModel).where(RequirementModel.key.in_(seen))
            )
        ).all()
        by_key = {row.key: row for row in existing_rows}
        if release is not None:
            for row in existing_rows:
                owner = await self.session.execute(
                    select(ReleaseModel.name)
                    .join(
                        ReleaseRequirementModel,
                        ReleaseRequirementModel.release_id == ReleaseModel.id,
                    )
                    .where(
                        ReleaseRequirementModel.requirement_id == row.id,
                        ReleaseRequirementModel.release_id != release.id,
                    )
                )
                name = owner.scalar_one_or_none()
                if name is not None:
                    raise ConflictError(
                        f"{row.key} 已关联版本 {name}，一个需求只能属于一个版本，请先解除原关联"
                    )
        created = updated = skipped = 0
        sort = 0
        if release is not None:
            current = await self.session.scalar(
                select(func.max(ReleaseRequirementModel.sort_order)).where(
                    ReleaseRequirementModel.release_id == release.id
                )
            )
            sort = 0 if current is None else int(current) + 1
        now = utcnow()
        for key, title in normalized:
            row = by_key.get(key)
            if row is None:
                row = RequirementModel(key=key, title=title, content_md="")
                self.session.add(row)
                await self.session.flush()
                by_key[key] = row
                created += 1
            elif body.update_existing:
                row.title = title
                row.updated_at = now
                updated += 1
            else:
                skipped += 1
            if release is None:
                continue
            linked = await self.session.scalar(
                select(ReleaseRequirementModel).where(
                    ReleaseRequirementModel.requirement_id == row.id
                )
            )
            if linked is None:
                self.session.add(
                    ReleaseRequirementModel(
                        release_id=release.id, requirement_id=row.id, sort_order=sort
                    )
                )
                sort += 1
        if release is not None:
            release.updated_at = now
        await self.session.commit()
        return ImportRequirementsResponse(created=created, updated=updated, skipped=skipped)

    def _import_key(self, value: str) -> str | None:
        text = value.strip()
        short_match = re.fullmatch(r"[dD]-(\d{1,12})", text)
        if short_match:
            text = format_draft_key(int(short_match.group(1)))
        elif text.upper().startswith("DRAFT-"):
            text = "DRAFT-" + text.split("-", 1)[1]
        elif text.startswith("#"):
            text = "#" + text[1:].strip()
        else:
            digits = text
            if digits.isdigit():
                text = "#" + digits
        if _IMPORT_KEY.fullmatch(text):
            return text
        return None

    async def add_acceptance_item(
        self, requirement_id: uuid.UUID, body: CreateAcceptanceItemRequest
    ) -> RequirementModel:
        row = await self.get_requirement(requirement_id)
        if row.cancelled_at is not None:
            raise ConflictError("已取消的需求不能修改", code="REQUIREMENT_CANCELLED")
        order = len(row.acceptance_items)
        row.acceptance_items.append(AcceptanceItemModel(content=body.content, sort_order=order))
        row.updated_at = utcnow()
        await self.session.commit()
        await self.session.refresh(row)
        return row
