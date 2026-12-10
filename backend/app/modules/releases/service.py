from __future__ import annotations

import hashlib
import json
import uuid

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.exceptions import AppError, ConflictError, NotFoundError
from app.infra.db.base import utcnow
from app.modules.releases.models import ReleaseModel, ReleaseNumberingModel, ReleaseRequirementModel
from app.modules.releases.numbering import (
    DEFAULT_BASELINE,
    is_version_name,
    later_version,
    next_version,
    normalize_release_date,
    normalize_version,
)
from app.modules.releases.schemas import (
    CreateReleaseRequest,
    LinkRequirementRequest,
    ReplaceReleaseRequirementsRequest,
    ScheduleRequirementRequest,
    SplitReleaseRequest,
    UpdateReleaseRequest,
    VersionNumberingResponse,
)
from app.modules.requirements.models import RequirementModel


def _published(row: ReleaseModel) -> bool:
    return row.published_at is not None


def _closed(row: ReleaseModel) -> bool:
    return row.published_at is not None or row.archived_at is not None


class ReleaseService:
    def __init__(self, session: AsyncSession) -> None:
        self.session = session

    async def _links(self, release_id: uuid.UUID) -> list[uuid.UUID]:
        rows = (
            await self.session.scalars(
                select(ReleaseRequirementModel.requirement_id)
                .where(ReleaseRequirementModel.release_id == release_id)
                .order_by(ReleaseRequirementModel.sort_order)
            )
        ).all()
        return list(rows)

    async def list_releases(
        self, page: int, page_size: int, *, include_archived: bool = False
    ) -> tuple[list[tuple[ReleaseModel, list[uuid.UUID]]], int]:
        statement = select(ReleaseModel)
        if not include_archived:
            statement = statement.where(ReleaseModel.archived_at.is_(None))
        total = await self.session.scalar(select(func.count()).select_from(statement.subquery()))
        rows = (
            await self.session.scalars(
                statement.order_by(ReleaseModel.created_at.desc())
                .offset((page - 1) * page_size)
                .limit(page_size)
            )
        ).all()
        paired = [(row, await self._links(row.id)) for row in rows]
        return paired, int(total or 0)

    async def get_release(self, release_id: uuid.UUID) -> tuple[ReleaseModel, list[uuid.UUID]]:
        row = await self.session.get(ReleaseModel, release_id)
        if row is None:
            raise NotFoundError("版本不存在")
        return row, await self._links(release_id)

    async def numbering(self) -> VersionNumberingResponse:
        config = await self._numbering_row()
        releases = await self._all_releases()
        published = [row for row in releases if _published(row)]
        latest = config.baseline
        for row in published:
            if is_version_name(row.name):
                latest = later_version(latest, row.name)
        await self.session.commit()
        return VersionNumberingResponse(
            baseline=config.baseline,
            latest=normalize_version(latest),
            published_count=len(published),
        )

    async def preview_baseline(self, baseline: str) -> dict[str, str | bool]:
        normalized = normalize_version(baseline)
        releases = await self._all_releases()
        if any(_published(row) for row in releases):
            raise ConflictError("已有发布记录，基准已锁定；最近版本由发布记录自动推进")
        desired = self._desired_names(releases, normalized)
        moved = [
            f"{item.name} → {desired[item.id]}"
            for item in releases
            if item.id in desired and desired[item.id] != item.name
        ]
        summary = f"基准改为 {normalized}。" + (
            "；".join(moved) if moved else "其他版本编号不变。"
        )
        return {"summary": summary, "token": normalized, "merged": False}

    async def set_baseline(self, baseline: str) -> VersionNumberingResponse:
        config = await self._numbering_row()
        releases = await self._all_releases()
        if any(_published(row) for row in releases):
            raise ConflictError("已有发布记录，基准已锁定；最近版本由发布记录自动推进")
        config.baseline = normalize_version(baseline)
        await self._renumber(releases, config.baseline)
        await self.session.commit()
        return await self.numbering()

    async def create_release(
        self, body: CreateReleaseRequest
    ) -> tuple[ReleaseModel, list[uuid.UUID]]:
        selected = await self._assert_unscheduled(body.requirement_ids)
        if body.name is not None:
            existing = await self.session.scalar(
                select(ReleaseModel).where(ReleaseModel.name == body.name)
            )
            if existing is not None:
                raise ConflictError("版本名称已存在", code="RELEASE_NAME_TAKEN")
            row = ReleaseModel(
                name=body.name, notes_md=body.notes_md, release_date=body.release_date
            )
            self.session.add(row)
            await self.session.flush()
            self._attach_requirements(row.id, selected)
            await self.session.commit()
            await self.session.refresh(row)
            return row, await self._links(row.id)
        date = normalize_release_date(body.release_date)
        releases = await self._all_releases()
        self._assert_date_allowed(releases, date)
        if body.token:
            await self._require_plan_token(body.token, "create", uuid.UUID(int=0), date, selected)
        config = await self._numbering_row()
        row = ReleaseModel(
            name=f"pending:{uuid.uuid4()}", notes_md=body.notes_md, release_date=date
        )
        self.session.add(row)
        await self.session.flush()
        releases.append(row)
        await self._renumber(releases, config.baseline)
        self._attach_requirements(row.id, selected)
        await self.session.commit()
        await self.session.refresh(row)
        return row, await self._links(row.id)

    async def preview_create(
        self, release_date: str | None, requirement_ids: list[uuid.UUID]
    ) -> dict[str, str | bool]:
        date = normalize_release_date(release_date)
        if date is None:
            raise ConflictError("请选择计划发布日期")
        releases = await self._all_releases()
        self._assert_date_allowed(releases, date)
        selected = await self._assert_unscheduled(requirement_ids)
        draft = ReleaseModel(
            id=uuid.uuid4(),
            name=f"pending:{uuid.uuid4()}",
            notes_md="",
            release_date=date,
            created_at=utcnow(),
            updated_at=utcnow(),
        )
        config = await self._numbering_row()
        desired = self._desired_names([*releases, draft], config.baseline)
        name = desired.get(draft.id, "")
        summary = f"{date} · {name}"
        if selected:
            summary += f"。关联 {len(selected)} 个待排期需求"
        changes = self._rename_changes(releases, desired)
        summary += "。" + (
            "；".join(f"{item['from_name']} → {item['to_name']}" for item in changes)
            if changes
            else "其他版本编号不变。"
        )
        token = await self._plan_token("create", uuid.UUID(int=0), date, selected)
        return {
            "summary": summary,
            "token": token,
            "merged": False,
            "name": name,
            "changes": changes,
        }

    async def _assert_unscheduled(self, requirement_ids: list[uuid.UUID]) -> list[uuid.UUID]:
        selected = list(dict.fromkeys(requirement_ids))
        if len(selected) != len(requirement_ids):
            raise AppError("需求重复")
        for requirement_id in selected:
            requirement = await self.session.get(RequirementModel, requirement_id)
            if requirement is None:
                raise NotFoundError("需求不存在")
            if requirement.cancelled_at is not None:
                raise ConflictError("已取消的需求不能排期", code="REQUIREMENT_CANCELLED")
            owner = await self.session.scalar(
                select(ReleaseRequirementModel).where(
                    ReleaseRequirementModel.requirement_id == requirement_id
                )
            )
            if owner is not None:
                raise ConflictError("需求已属于一个版本", code="REQUIREMENT_ALREADY_LINKED")
        return selected

    def _attach_requirements(self, release_id: uuid.UUID, requirement_ids: list[uuid.UUID]) -> None:
        for index, requirement_id in enumerate(requirement_ids):
            self.session.add(
                ReleaseRequirementModel(
                    release_id=release_id,
                    requirement_id=requirement_id,
                    sort_order=index,
                )
            )

    def _desired_names(
        self, releases: list[ReleaseModel], baseline: str
    ) -> dict[uuid.UUID, str]:
        latest = baseline
        for item in releases:
            if _published(item) and is_version_name(item.name):
                latest = later_version(latest, item.name)
        frozen = {
            item.name for item in releases if _closed(item) or not self._managed_name(item.name)
        }
        ordered = sorted(
            releases,
            key=lambda item: (
                item.release_date is None,
                item.release_date or "",
                item.created_at,
                str(item.id),
            ),
        )
        current = latest
        chosen: set[str] = set()
        desired: dict[uuid.UUID, str] = {}
        for item in ordered:
            if _closed(item) or not self._managed_name(item.name):
                continue
            if item.release_date:
                current = next_version(current)
                while current in frozen or current in chosen:
                    current = next_version(current)
                name = current
            else:
                name = f"待定批次 · {item.id}"
            chosen.add(name)
            desired[item.id] = name
        return desired

    def _rename_changes(
        self, releases: list[ReleaseModel], desired: dict[uuid.UUID, str]
    ) -> list[dict[str, str | None]]:
        return [
            {
                "id": str(item.id),
                "release_date": item.release_date,
                "from_name": item.name,
                "to_name": desired[item.id],
            }
            for item in releases
            if item.id in desired and desired[item.id] != item.name
        ]

    async def update_release(
        self, release_id: uuid.UUID, body: UpdateReleaseRequest
    ) -> tuple[ReleaseModel, list[uuid.UUID]]:
        row, links = await self.get_release(release_id)
        if _closed(row):
            raise ConflictError("请选择未发布、未归档的批次")
        notes = body.notes_md if body.notes_md is not None else row.notes_md
        changing_date = "release_date" in body.model_fields_set
        date = normalize_release_date(body.release_date) if changing_date else row.release_date
        releases = await self._all_releases()
        if body.token:
            await self._require_plan_token(body.token, "edit", row.id, date, [])
        if changing_date:
            self._assert_not_before_published(releases, date)
        occupant = next(
            (
                item
                for item in releases
                if date and item.release_date == date and item.id != row.id
            ),
            None,
        )
        if occupant is not None:
            if _closed(occupant):
                raise ConflictError("请选择未发布、未归档的批次")
            await self._reassign_links(row.id, occupant.id)
            occupant.notes_md = _append_notes(occupant.notes_md, notes)
            occupant.updated_at = utcnow()
            await self.session.delete(row)
            await self.session.flush()
            config = await self._numbering_row()
            await self._renumber(
                [item for item in releases if item.id != row.id], config.baseline
            )
            await self.session.commit()
            await self.session.refresh(occupant)
            return occupant, await self._links(occupant.id)
        if body.notes_md is not None:
            row.notes_md = notes
        if changing_date and date != row.release_date:
            row.release_date = date
            config = await self._numbering_row()
            await self._renumber(releases, config.baseline)
        row.updated_at = utcnow()
        await self.session.commit()
        await self.session.refresh(row)
        return row, links

    async def split_release(
        self, release_id: uuid.UUID, body: SplitReleaseRequest
    ) -> tuple[ReleaseModel, list[uuid.UUID]]:
        row, links = await self.get_release(release_id)
        if _closed(row):
            raise ConflictError("请选择未发布、未归档的批次")
        selected = list(dict.fromkeys(body.requirement_ids))
        if len(selected) != len(body.requirement_ids) or any(item not in links for item in selected):
            raise ConflictError("请选择当前版本内需要调整排期的需求")
        date = normalize_release_date(body.release_date)
        if date is None:
            raise ConflictError("请选择计划发布日期")
        if body.token:
            await self._require_plan_token(body.token, "split", row.id, date, selected)
        releases = await self._all_releases()
        self._assert_not_before_published(releases, date)
        occupant = next((item for item in releases if item.release_date == date), None)
        if occupant is not None and occupant.id == row.id:
            raise ConflictError("请选择其他目标版本")
        if occupant is not None and _closed(occupant):
            raise ConflictError("请选择未发布、未归档的批次")
        if occupant is None:
            config = await self._numbering_row()
            target = ReleaseModel(name=f"pending:{uuid.uuid4()}", notes_md="", release_date=date)
            self.session.add(target)
            await self.session.flush()
            releases.append(target)
            await self._renumber(releases, config.baseline)
        else:
            target = occupant
        await self._reassign_links(row.id, target.id, set(selected))
        target.updated_at = utcnow()
        row.updated_at = utcnow()
        await self.session.commit()
        await self.session.refresh(target)
        return target, await self._links(target.id)

    async def archive_release(self, release_id: uuid.UUID) -> tuple[ReleaseModel, list[uuid.UUID]]:
        row, links = await self.get_release(release_id)
        if row.archived_at is not None:
            return row, links
        if _published(row):
            row.archived_at = utcnow()
            row.updated_at = utcnow()
            await self.session.commit()
            await self.session.refresh(row)
            return row, links
        if not row.release_date:
            raise ConflictError("请先确定发布日期")
        releases = await self._all_releases()
        first = next(
            (item for item in releases if not _closed(item) and item.release_date),
            None,
        )
        if first is None or first.id != row.id:
            raise ConflictError("请按排期顺序确认发布，避免跳号")
        now = utcnow()
        row.published_at = now
        row.archived_at = now
        row.updated_at = utcnow()
        config = await self._numbering_row()
        await self._renumber(releases, config.baseline)
        await self.session.commit()
        await self.session.refresh(row)
        return row, links

    async def restore_release(self, release_id: uuid.UUID) -> tuple[ReleaseModel, list[uuid.UUID]]:
        row, links = await self.get_release(release_id)
        row.archived_at = None
        row.updated_at = utcnow()
        await self.session.commit()
        await self.session.refresh(row)
        return row, links

    async def link_requirement(
        self, release_id: uuid.UUID, body: LinkRequirementRequest
    ) -> tuple[ReleaseModel, list[uuid.UUID]]:
        row, _links = await self.get_release(release_id)
        if row.published_at is not None:
            raise ConflictError("已发布批次不能调整需求")
        if row.archived_at is not None:
            raise ConflictError("已归档版本不能修改", code="RELEASE_ARCHIVED")
        requirement = await self.session.get(RequirementModel, body.requirement_id)
        if requirement is None:
            raise NotFoundError("需求不存在")
        taken = await self.session.scalar(
            select(ReleaseRequirementModel).where(
                ReleaseRequirementModel.requirement_id == body.requirement_id
            )
        )
        if taken is not None:
            raise ConflictError("需求已属于一个版本", code="REQUIREMENT_ALREADY_LINKED")
        self.session.add(
            ReleaseRequirementModel(release_id=release_id, requirement_id=body.requirement_id)
        )
        await self.session.commit()
        return row, await self._links(release_id)

    async def replace_requirements(
        self, release_id: uuid.UUID, body: ReplaceReleaseRequirementsRequest
    ) -> tuple[ReleaseModel, list[uuid.UUID]]:
        row, current = await self.get_release(release_id)
        if row.published_at is not None:
            raise ConflictError("已发布批次不能调整需求")
        if row.archived_at is not None:
            raise ConflictError("已归档版本不能修改", code="RELEASE_ARCHIVED")
        selected = list(dict.fromkeys(body.requirement_ids))
        if len(selected) != len(body.requirement_ids):
            raise AppError("需求重复")
        current_ids = set(current)
        for requirement_id in selected:
            requirement = await self.session.get(RequirementModel, requirement_id)
            if requirement is None:
                raise NotFoundError("需求不存在")
            if requirement.cancelled_at is not None and requirement_id not in current_ids:
                raise ConflictError("已取消的需求不能排期", code="REQUIREMENT_CANCELLED")
            owner = await self.session.scalar(
                select(ReleaseRequirementModel).where(
                    ReleaseRequirementModel.requirement_id == requirement_id
                )
            )
            if owner is not None and owner.release_id != release_id:
                other = await self.session.get(ReleaseModel, owner.release_id)
                name = other.name if other is not None else ""
                raise ConflictError(
                    f"已关联版本 {name}，一个需求只能属于一个版本，请先解除原关联"
                )
        existing = (
            await self.session.scalars(
                select(ReleaseRequirementModel).where(
                    ReleaseRequirementModel.release_id == release_id
                )
            )
        ).all()
        kept = set(selected)
        for link in existing:
            if link.requirement_id not in kept:
                await self.session.delete(link)
        linked = {link.requirement_id for link in existing}
        for requirement_id in selected:
            if requirement_id not in linked:
                self.session.add(
                    ReleaseRequirementModel(release_id=release_id, requirement_id=requirement_id)
                )
        row.updated_at = utcnow()
        await self.session.commit()
        return row, await self._links(release_id)

    async def schedule_requirement(
        self, requirement_id: uuid.UUID, body: ScheduleRequirementRequest
    ) -> tuple[ReleaseModel, list[uuid.UUID]]:
        requirement = await self.session.get(RequirementModel, requirement_id)
        if requirement is None:
            raise NotFoundError("需求不存在")
        if requirement.cancelled_at is not None:
            raise ConflictError("已取消的需求不能排期", code="REQUIREMENT_CANCELLED")
        date = normalize_release_date(body.release_date)
        if date is None:
            raise ConflictError("请选择计划发布日期")
        current = await self.session.scalar(
            select(ReleaseRequirementModel).where(
                ReleaseRequirementModel.requirement_id == requirement_id
            )
        )
        current_release_id = current.release_id if current is not None else None
        if current_release_id != body.expected_release_id:
            raise ConflictError("需求排期已变化，请刷新后重试")
        if body.token:
            await self._require_plan_token(
                body.token, "schedule", requirement_id, date, [requirement_id]
            )
        if current_release_id is not None:
            current_release = await self.session.get(ReleaseModel, current_release_id)
            if current_release is not None and _published(current_release):
                raise ConflictError("已发布批次不能调整需求")
            if current_release is not None and current_release.archived_at is not None:
                raise ConflictError("请选择未发布、未归档的批次")
            if current_release is not None and current_release.release_date == date:
                raise ConflictError("该日期就是当前排期，请选择其他日期")
        releases = await self._all_releases()
        published_dates = [
            item.release_date
            for item in releases
            if _published(item) and item.release_date
        ]
        if published_dates and date < max(published_dates):
            raise ConflictError("发布日期不能早于最近已发布批次")
        occupant = next(
            (
                item
                for item in releases
                if item.release_date == date and item.id != current_release_id
            ),
            None,
        )
        if occupant is not None and _closed(occupant):
            raise ConflictError("请选择未发布、未归档的批次")
        if occupant is None:
            config = await self._numbering_row()
            target = ReleaseModel(name=f"pending:{uuid.uuid4()}", notes_md="", release_date=date)
            self.session.add(target)
            await self.session.flush()
            releases.append(target)
            await self._renumber(releases, config.baseline)
        else:
            target = occupant
        if current is not None:
            await self.session.delete(current)
            await self.session.flush()
        self.session.add(
            ReleaseRequirementModel(release_id=target.id, requirement_id=requirement_id)
        )
        await self.session.commit()
        await self.session.refresh(target)
        return target, await self._links(target.id)

    async def preview_schedule(
        self, requirement_id: uuid.UUID, release_date: str
    ) -> dict[str, str | bool]:
        requirement = await self.session.get(RequirementModel, requirement_id)
        if requirement is None:
            raise NotFoundError("需求不存在")
        if requirement.cancelled_at is not None:
            raise ConflictError("已取消的需求不能排期", code="REQUIREMENT_CANCELLED")
        date = normalize_release_date(release_date)
        if date is None:
            raise ConflictError("请选择计划发布日期")
        current = await self.session.scalar(
            select(ReleaseRequirementModel).where(
                ReleaseRequirementModel.requirement_id == requirement_id
            )
        )
        current_release_id = current.release_id if current is not None else None
        if current_release_id is not None:
            current_release = await self.session.get(ReleaseModel, current_release_id)
            if current_release is not None and _published(current_release):
                raise ConflictError("已发布批次不能调整需求")
            if current_release is not None and current_release.archived_at is not None:
                raise ConflictError("请选择未发布、未归档的批次")
            if current_release is not None and current_release.release_date == date:
                raise ConflictError("该日期就是当前排期，请选择其他日期")
        releases = await self._all_releases()
        self._assert_not_before_published(releases, date)
        occupant = next(
            (
                item
                for item in releases
                if item.release_date == date and item.id != current_release_id
            ),
            None,
        )
        if occupant is not None and _closed(occupant):
            raise ConflictError("请选择未发布、未归档的批次")
        summary = (
            f"将排到 {date} · {occupant.name}"
            if occupant is not None
            else f"将排到 {date}，并新建版本"
        )
        name = occupant.name if occupant is not None else ""
        changes: list[dict[str, str | None]] = []
        if occupant is None:
            draft = ReleaseModel(
                id=uuid.uuid4(),
                name=f"pending:{uuid.uuid4()}",
                notes_md="",
                release_date=date,
                created_at=utcnow(),
                updated_at=utcnow(),
            )
            desired = self._desired_names(
                [*releases, draft], (await self._numbering_row()).baseline
            )
            name = desired.get(draft.id, "")
            changes = self._rename_changes(releases, desired)
        token = await self._plan_token("schedule", requirement_id, date, [requirement_id])
        return {
            "summary": summary,
            "token": token,
            "merged": occupant is not None,
            "name": name,
            "changes": changes,
        }

    async def _numbering_row(self) -> ReleaseNumberingModel:
        row = await self.session.get(ReleaseNumberingModel, 1)
        if row is None:
            row = ReleaseNumberingModel(id=1, baseline=DEFAULT_BASELINE)
            self.session.add(row)
            await self.session.flush()
        return row

    async def _all_releases(self) -> list[ReleaseModel]:
        rows = (await self.session.scalars(select(ReleaseModel))).all()
        return sorted(
            rows,
            key=lambda row: (
                row.release_date is None,
                row.release_date or "",
                row.created_at,
                str(row.id),
            ),
        )

    def _assert_date_allowed(
        self, releases: list[ReleaseModel], date: str | None, except_id: uuid.UUID | None = None
    ) -> None:
        if date and any(row.release_date == date and row.id != except_id for row in releases):
            raise ConflictError("该日期已有版本，请将需求安排到已有版本，或选择其他日期")
        published_dates = [
            row.release_date for row in releases if _published(row) and row.release_date
        ]
        if date and published_dates and date < max(published_dates):
            raise ConflictError("发布日期不能早于最近已发布批次")

    async def preview_plan(
        self,
        release_id: uuid.UUID,
        operation: str,
        release_date: str | None,
        requirement_ids: list[uuid.UUID],
    ) -> dict[str, str | bool]:
        row, links = await self.get_release(release_id)
        if _closed(row):
            raise ConflictError("请选择未发布、未归档的批次")
        releases = await self._all_releases()
        if operation == "publish":
            return await self._preview_publish(row, releases)
        if operation not in {"edit", "split"}:
            raise ConflictError("未知计划操作")
        date = normalize_release_date(release_date)
        self._assert_not_before_published(releases, date)
        if operation == "split":
            selected = list(dict.fromkeys(requirement_ids))
            if not selected or any(item not in links for item in selected):
                raise ConflictError("请选择当前版本内需要调整排期的需求")
            if date is None:
                raise ConflictError("请选择计划发布日期")
            occupant = next((item for item in releases if item.release_date == date), None)
            if occupant is not None and occupant.id == row.id:
                raise ConflictError("请选择其他目标版本")
            if occupant is not None and _closed(occupant):
                raise ConflictError("请选择未发布、未归档的批次")
            summary = (
                f"将 {len(selected)} 个需求移至 {date} · {occupant.name}"
                if occupant is not None
                else f"将 {len(selected)} 个需求移至 {date}，并新建版本"
            )
            merged = occupant is not None
        else:
            occupant = next(
                (
                    item
                    for item in releases
                    if date and item.release_date == date and item.id != row.id
                ),
                None,
            )
            if occupant is not None and _closed(occupant):
                raise ConflictError("请选择未发布、未归档的批次")
            if occupant is not None:
                summary = f"将把本版本 {len(links)} 个需求并入 {date} · {occupant.name}，并删除 {row.name}"
                merged = True
            elif date != row.release_date:
                summary = f"发布日期改为 {date or '待定'}，版本号将按日期重算"
                merged = False
            else:
                summary = "将更新版本说明"
                merged = False
        name = ""
        changes: list[dict[str, str | None]] = []
        if not merged:
            baseline = (await self._numbering_row()).baseline
            if operation == "split":
                draft = ReleaseModel(
                    id=uuid.uuid4(),
                    name=f"pending:{uuid.uuid4()}",
                    notes_md="",
                    release_date=date,
                    created_at=utcnow(),
                    updated_at=utcnow(),
                )
                desired = self._desired_names([*releases, draft], baseline)
                name = desired.get(draft.id, "")
                changes = self._rename_changes(releases, desired)
            elif date != row.release_date:
                saved = row.release_date
                row.release_date = date
                try:
                    desired = self._desired_names(releases, baseline)
                finally:
                    row.release_date = saved
                name = desired.get(row.id, row.name)
                changes = self._rename_changes(releases, desired)
        token = await self._plan_token(operation, row.id, date, requirement_ids)
        return {
            "summary": summary,
            "token": token,
            "merged": merged,
            "name": name,
            "changes": changes,
        }

    async def _preview_publish(
        self, row: ReleaseModel, releases: list[ReleaseModel]
    ) -> dict[str, str | bool]:
        if not row.release_date:
            raise ConflictError("请先确定发布日期")
        first = next(
            (item for item in releases if not _closed(item) and item.release_date),
            None,
        )
        if first is None or first.id != row.id:
            raise ConflictError("请按排期顺序确认发布，避免跳号")
        changes = self._names_after_publish(releases, row, (await self._numbering_row()).baseline)
        summary = "编号永久保留，后续版本继续顺延。"
        summary += (
            " " + "；".join(f"{item['from_name']} → {item['to_name']}" for item in changes)
            if changes
            else " 其他版本编号不变。"
        )
        token = await self._plan_token("publish", row.id, row.release_date, [])
        return {"summary": summary, "token": token, "merged": False, "name": row.name, "changes": changes}

    def _names_after_publish(
        self, releases: list[ReleaseModel], published: ReleaseModel, baseline: str
    ) -> list[dict[str, str | None]]:
        latest = baseline
        for item in releases:
            if (item.id == published.id or _published(item)) and is_version_name(item.name):
                latest = later_version(latest, item.name)
        frozen = {
            item.name
            for item in releases
            if item.id == published.id or _closed(item) or not self._managed_name(item.name)
        }
        ordered = sorted(
            releases,
            key=lambda item: (
                item.release_date is None,
                item.release_date or "",
                item.created_at,
                str(item.id),
            ),
        )
        current = latest
        chosen: set[str] = set()
        changes: list[dict[str, str | None]] = []
        for item in ordered:
            if item.id == published.id or _closed(item) or not self._managed_name(item.name):
                continue
            if item.release_date:
                current = next_version(current)
                while current in frozen or current in chosen:
                    current = next_version(current)
                desired = current
            else:
                desired = f"待定批次 · {item.id}"
            chosen.add(desired)
            if item.name != desired:
                changes.append(
                    {
                        "id": str(item.id),
                        "release_date": item.release_date,
                        "from_name": item.name,
                        "to_name": desired,
                    }
                )
        return changes

    async def _require_plan_token(
        self,
        token: str,
        operation: str,
        release_id: uuid.UUID,
        date: str | None,
        requirement_ids: list[uuid.UUID],
    ) -> None:
        current = await self._plan_token(operation, release_id, date, requirement_ids)
        if token != current:
            raise ConflictError("发布计划已变化，请重新预览")

    async def _plan_token(
        self,
        operation: str,
        release_id: uuid.UUID,
        date: str | None,
        requirement_ids: list[uuid.UUID],
    ) -> str:
        releases = await self._all_releases()
        links = (
            await self.session.execute(
                select(ReleaseRequirementModel.release_id, ReleaseRequirementModel.requirement_id)
            )
        ).all()
        payload = {
            "operation": operation,
            "release_id": str(release_id),
            "date": date,
            "requirement_ids": sorted(str(item) for item in requirement_ids),
            "releases": [
                [
                    str(row.id),
                    row.name,
                    row.release_date,
                    row.published_at is not None,
                    row.archived_at is not None,
                ]
                for row in releases
            ],
            "links": sorted([str(release), str(requirement)] for release, requirement in links),
        }
        return hashlib.sha256(
            json.dumps(payload, ensure_ascii=False, sort_keys=True).encode()
        ).hexdigest()

    def _assert_not_before_published(self, releases: list[ReleaseModel], date: str | None) -> None:
        published_dates = [
            row.release_date for row in releases if _published(row) and row.release_date
        ]
        if date and published_dates and date < max(published_dates):
            raise ConflictError("发布日期不能早于最近已发布批次")

    async def _reassign_links(
        self,
        source_id: uuid.UUID,
        target_id: uuid.UUID,
        only: set[uuid.UUID] | None = None,
    ) -> None:
        rows = list(
            (
                await self.session.scalars(
                    select(ReleaseRequirementModel).where(
                        ReleaseRequirementModel.release_id == source_id
                    )
                )
            ).all()
        )
        moving = [row for row in rows if only is None or row.requirement_id in only]
        orders = list(
            (
                await self.session.scalars(
                    select(ReleaseRequirementModel.sort_order).where(
                        ReleaseRequirementModel.release_id == target_id
                    )
                )
            ).all()
        )
        offset = max(orders) + 1 if orders else 0
        requirement_ids = [row.requirement_id for row in moving]
        for row in moving:
            await self.session.delete(row)
        await self.session.flush()
        for index, requirement_id in enumerate(requirement_ids):
            self.session.add(
                ReleaseRequirementModel(
                    release_id=target_id,
                    requirement_id=requirement_id,
                    sort_order=offset + index,
                )
            )

    async def _renumber(self, releases: list[ReleaseModel], baseline: str) -> None:
        releases = sorted(
            releases,
            key=lambda row: (
                row.release_date is None,
                row.release_date or "",
                row.created_at,
                str(row.id),
            ),
        )
        published = [row for row in releases if _published(row)]
        latest = baseline
        for row in published:
            if is_version_name(row.name):
                latest = later_version(latest, row.name)
        frozen = {
            row.name
            for row in releases
            if _closed(row) or not self._managed_name(row.name)
        }
        current = latest
        planned: list[tuple[ReleaseModel, str]] = []
        chosen: set[str] = set()
        for row in releases:
            if _closed(row) or not self._managed_name(row.name):
                continue
            if row.release_date:
                current = next_version(current)
                while current in frozen or current in chosen:
                    current = next_version(current)
                desired = current
            else:
                desired = f"待定批次 · {row.id}"
            chosen.add(desired)
            if row.name != desired:
                planned.append((row, desired))
        for row, _desired in planned:
            row.name = f"pending:{uuid.uuid4()}"
        if planned:
            await self.session.flush()
        for row, desired in planned:
            row.name = desired
        if planned:
            await self.session.flush()

    def _managed_name(self, name: str) -> bool:
        return name.startswith("pending:") or name.startswith("待定批次") or is_version_name(name)


def _append_notes(existing: str, incoming: str) -> str:
    current = existing.strip()
    nxt = incoming.strip()
    if not nxt or current == nxt:
        return existing
    if not current:
        return incoming
    return existing.rstrip() + "\n\n" + nxt
