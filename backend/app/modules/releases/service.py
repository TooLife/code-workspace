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
    is_date_name,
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
    VersionNumberingItemPreview,
    VersionNumberingPreviewResponse,
    VersionNumberingResponse,
)
from app.modules.requirements.models import RequirementModel


def _published(row: ReleaseModel) -> bool:
    return row.published_at is not None


def _closed(row: ReleaseModel) -> bool:
    return row.published_at is not None or row.archived_at is not None


def _release_sort_key(
    row: ReleaseModel, date_override: str | None = None
) -> tuple[bool, str, object, str]:
    effective_date = date_override if date_override is not None else row.release_date
    return (effective_date is None, effective_date or "", row.created_at, str(row.id))


def _format_date_label(date: str, label: str) -> str:
    return f"{date} · {label}" if label and label != date else date


def _find_occupant(
    releases: list[ReleaseModel],
    date: str | None,
    *,
    exclude_id: uuid.UUID | None = None,
) -> ReleaseModel | None:
    if not date:
        return None
    return next(
        (item for item in releases if item.release_date == date and item.id != exclude_id),
        None,
    )


def _draft_release(date: str | None) -> ReleaseModel:
    now = utcnow()
    return ReleaseModel(
        id=uuid.uuid4(),
        name=f"pending:{uuid.uuid4()}",
        notes_md="",
        release_date=date,
        created_at=now,
        updated_at=now,
    )


def _append_notes(existing: str, incoming: str) -> str:
    current = existing.strip()
    nxt = incoming.strip()
    if not nxt or current == nxt:
        return existing
    if not current:
        return incoming
    return existing.rstrip() + "\n\n" + nxt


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

    async def _links_many(self, release_ids: list[uuid.UUID]) -> dict[uuid.UUID, list[uuid.UUID]]:
        if not release_ids:
            return {}
        rows = (
            await self.session.execute(
                select(
                    ReleaseRequirementModel.release_id,
                    ReleaseRequirementModel.requirement_id,
                )
                .where(ReleaseRequirementModel.release_id.in_(release_ids))
                .order_by(ReleaseRequirementModel.sort_order)
            )
        ).all()
        grouped: dict[uuid.UUID, list[uuid.UUID]] = {}
        for rel_id, req_id in rows:
            grouped.setdefault(rel_id, []).append(req_id)
        return grouped

    async def list_releases(
        self, page: int, page_size: int, *, include_archived: bool = False
    ) -> tuple[list[tuple[ReleaseModel, list[uuid.UUID]]], int]:
        statement = select(ReleaseModel)
        if not include_archived:
            statement = statement.where(ReleaseModel.archived_at.is_(None))
        total = await self.session.scalar(select(func.count()).select_from(statement.subquery()))
        rows = list(
            (
                await self.session.scalars(
                    statement.order_by(ReleaseModel.created_at.desc())
                    .offset((page - 1) * page_size)
                    .limit(page_size)
                )
            ).all()
        )
        links_map = await self._links_many([row.id for row in rows])
        return [(row, links_map.get(row.id, [])) for row in rows], int(total or 0)

    async def get_release(self, release_id: uuid.UUID) -> tuple[ReleaseModel, list[uuid.UUID]]:
        row = await self.session.get(ReleaseModel, release_id)
        if row is None:
            raise NotFoundError("版本不存在")
        return row, await self._links(release_id)

    def _latest_published_version(
        self,
        releases: list[ReleaseModel],
        baseline: str,
        *,
        extra_published_ids: set[uuid.UUID] | None = None,
    ) -> str:
        latest = baseline
        extra = extra_published_ids or set()
        for row in releases:
            if (_published(row) or row.id in extra) and is_version_name(row.name):
                latest = later_version(latest, row.name)
        return normalize_version(latest)

    def _effective_start_version(
        self,
        config: ReleaseNumberingModel,
        releases: list[ReleaseModel],
        *,
        extra_published_ids: set[uuid.UUID] | None = None,
    ) -> str:
        if config.start_version:
            return normalize_version(config.start_version)
        return next_version(
            self._latest_published_version(
                releases, config.baseline, extra_published_ids=extra_published_ids
            )
        )

    def _resolve_target_start(
        self,
        config: ReleaseNumberingModel,
        releases: list[ReleaseModel],
        *,
        start_version: str | None,
        baseline: str | None,
    ) -> str:
        if start_version is not None:
            return normalize_version(start_version)
        if baseline is not None:
            return next_version(normalize_version(baseline))
        return self._effective_start_version(config, releases)

    def _display_name_for(self, name: str, release_date: str | None, *, enabled: bool) -> str:
        if not enabled:
            return release_date or "待定批次"
        return "待定批次" if name.startswith("待定批次") else name

    def _build_numbering_preview_items(
        self,
        releases: list[ReleaseModel],
        *,
        current_enabled: bool,
        target_enabled: bool,
        target_start: str,
    ) -> list[VersionNumberingItemPreview]:
        desired = self._desired_names(
            releases, enabled=target_enabled, start_version=target_start
        )
        items: list[VersionNumberingItemPreview] = []
        for row in releases:
            if row.archived_at is not None:
                status = "archived"
            elif row.published_at is not None:
                status = "published"
            elif row.release_date:
                status = "planned"
            else:
                status = "undated"
            frozen = _closed(row) or not self._managed_name(row.name)
            current_display = self._display_name_for(
                row.name, row.release_date, enabled=current_enabled
            )
            next_display = self._display_name_for(
                desired.get(row.id, row.name), row.release_date, enabled=target_enabled
            )
            items.append(
                VersionNumberingItemPreview(
                    id=row.id,
                    release_date=row.release_date,
                    current_name=current_display,
                    next_name=next_display,
                    status=status,
                    frozen=frozen,
                    changed=current_display != next_display,
                )
            )
        return items

    async def numbering(self) -> VersionNumberingResponse:
        config = await self._numbering_row(create=False)
        releases = await self._all_releases()
        published = [row for row in releases if _published(row)]
        latest = self._latest_published_version(releases, config.baseline)
        start_version = self._effective_start_version(config, releases)
        items = self._build_numbering_preview_items(
            releases,
            current_enabled=bool(config.enabled),
            target_enabled=bool(config.enabled),
            target_start=start_version,
        )
        return VersionNumberingResponse(
            enabled=bool(config.enabled),
            baseline=config.baseline,
            start_version=start_version,
            latest=latest,
            published_count=len(published),
            items=items,
        )

    async def preview_numbering(
        self,
        *,
        enabled: bool | None = None,
        start_version: str | None = None,
        baseline: str | None = None,
    ) -> VersionNumberingPreviewResponse:
        config = await self._numbering_row(create=False)
        releases = await self._all_releases()
        target_enabled = bool(config.enabled) if enabled is None else enabled
        target_start = self._resolve_target_start(
            config, releases, start_version=start_version, baseline=baseline
        )
        items = self._build_numbering_preview_items(
            releases,
            current_enabled=bool(config.enabled),
            target_enabled=target_enabled,
            target_start=target_start,
        )
        moved = [f"{item.current_name} → {item.next_name}" for item in items if item.changed]
        prefix = (
            f"开启版本号，未发布版本从 {target_start} 起顺延。"
            if target_enabled
            else "关闭版本号，默认使用发布日期作为版本名称（已归档历史版本号保留在记录中）。"
        )
        summary = prefix + ("；".join(moved) if moved else "所有版本名称不变。")
        return VersionNumberingPreviewResponse(
            enabled=target_enabled,
            start_version=target_start,
            summary=summary,
            token=f"{int(target_enabled)}:{target_start}",
            merged=False,
            items=items,
        )

    async def update_numbering(
        self,
        *,
        enabled: bool | None = None,
        start_version: str | None = None,
        baseline: str | None = None,
    ) -> VersionNumberingResponse:
        config = await self._numbering_row(create=True)
        releases = await self._all_releases()
        target_enabled = bool(config.enabled) if enabled is None else enabled
        target_start = self._resolve_target_start(
            config, releases, start_version=start_version, baseline=baseline
        )
        config.enabled = target_enabled
        if start_version is not None:
            config.start_version = target_start
        elif baseline is not None:
            config.baseline = normalize_version(baseline)
            config.start_version = target_start
        await self._renumber(releases, config)
        await self.session.commit()
        return await self.numbering()

    async def create_release(
        self, body: CreateReleaseRequest
    ) -> tuple[ReleaseModel, list[uuid.UUID]]:
        selected = await self._assert_unscheduled(body.requirement_ids)
        date = normalize_release_date(body.release_date)
        if body.name is not None:
            existing = await self.session.scalar(
                select(ReleaseModel).where(ReleaseModel.name == body.name)
            )
            if existing is not None:
                raise ConflictError("版本名称已存在", code="RELEASE_NAME_TAKEN")
            row = ReleaseModel(name=body.name, notes_md=body.notes_md, release_date=date)
            self.session.add(row)
            await self.session.flush()
            self._attach_requirements(row.id, selected)
            await self.session.commit()
            await self.session.refresh(row)
            return row, await self._links(row.id)
        releases = await self._all_releases()
        self._assert_date_allowed(releases, date)
        if body.token:
            await self._require_plan_token(body.token, "create", uuid.UUID(int=0), date, selected)
        config = await self._numbering_row(create=True)
        row = await self._create_dated_release(releases, config, date, notes_md=body.notes_md)
        self._attach_requirements(row.id, selected)
        await self.session.commit()
        await self.session.refresh(row)
        return row, await self._links(row.id)

    async def preview_create(
        self, release_date: str | None, requirement_ids: list[uuid.UUID]
    ) -> dict[str, object]:
        date = normalize_release_date(release_date)
        if date is None:
            raise ConflictError("请选择计划发布日期")
        releases = await self._all_releases()
        self._assert_date_allowed(releases, date)
        selected = await self._assert_unscheduled(requirement_ids)
        config = await self._numbering_row(create=False)
        name, changes = self._simulate_new_release(releases, config, date)
        summary = _format_date_label(date, name) if config.enabled else date
        if selected:
            summary += f"。关联 {len(selected)} 个待排期需求"
        if config.enabled:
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
        if not selected:
            return selected
        req_map = {
            row.id: row
            for row in (
                await self.session.scalars(
                    select(RequirementModel).where(RequirementModel.id.in_(selected))
                )
            ).all()
        }
        linked_ids = set(
            (
                await self.session.scalars(
                    select(ReleaseRequirementModel.requirement_id).where(
                        ReleaseRequirementModel.requirement_id.in_(selected)
                    )
                )
            ).all()
        )
        for requirement_id in selected:
            requirement = req_map.get(requirement_id)
            if requirement is None:
                raise NotFoundError("需求不存在")
            if requirement.cancelled_at is not None:
                raise ConflictError("已取消的需求不能排期", code="REQUIREMENT_CANCELLED")
            if requirement_id in linked_ids:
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
        self,
        releases: list[ReleaseModel],
        *,
        enabled: bool,
        start_version: str,
        date_overrides: dict[uuid.UUID, str | None] | None = None,
        extra_published_ids: set[uuid.UUID] | None = None,
    ) -> dict[uuid.UUID, str]:
        overrides = date_overrides or {}
        extra_pub = extra_published_ids or set()
        def is_frozen(item: ReleaseModel) -> bool:
            return _closed(item) or item.id in extra_pub or not self._managed_name(item.name)
        frozen = {item.name for item in releases if is_frozen(item)}
        ordered = sorted(
            releases,
            key=lambda item: _release_sort_key(
                item, overrides[item.id] if item.id in overrides else item.release_date
            ),
        )
        chosen: set[str] = set()
        desired: dict[uuid.UUID, str] = {}
        candidate = normalize_version(start_version) if enabled else ""
        for item in ordered:
            if is_frozen(item):
                continue
            effective_date = overrides[item.id] if item.id in overrides else item.release_date
            if not enabled:
                name = effective_date if effective_date else f"待定批次 · {item.id}"
                if name in frozen or name in chosen:
                    name = f"{name} · {item.id}"
            elif effective_date:
                while candidate in frozen or candidate in chosen:
                    candidate = next_version(candidate)
                name = candidate
                candidate = next_version(candidate)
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

    def _simulate_new_release(
        self,
        releases: list[ReleaseModel],
        config: ReleaseNumberingModel,
        date: str | None,
    ) -> tuple[str, list[dict[str, str | None]]]:
        draft = _draft_release(date)
        start = self._effective_start_version(config, releases)
        desired = self._desired_names(
            [*releases, draft], enabled=bool(config.enabled), start_version=start
        )
        name = desired.get(draft.id, date or "")
        changes = self._rename_changes(releases, desired) if config.enabled else []
        return name, changes

    async def _create_dated_release(
        self,
        releases: list[ReleaseModel],
        config: ReleaseNumberingModel,
        date: str | None,
        *,
        notes_md: str = "",
    ) -> ReleaseModel:
        target = ReleaseModel(name=f"pending:{uuid.uuid4()}", notes_md=notes_md, release_date=date)
        self.session.add(target)
        await self.session.flush()
        releases.append(target)
        await self._renumber(releases, config)
        return target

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
        occupant = _find_occupant(releases, date, exclude_id=row.id)
        if occupant is not None:
            if _closed(occupant):
                raise ConflictError("请选择未发布、未归档的批次")
            await self._reassign_links(row.id, occupant.id)
            occupant.notes_md = _append_notes(occupant.notes_md, notes)
            occupant.updated_at = utcnow()
            await self.session.delete(row)
            await self.session.flush()
            config = await self._numbering_row(create=True)
            await self._renumber([item for item in releases if item.id != row.id], config)
            await self.session.commit()
            await self.session.refresh(occupant)
            return occupant, await self._links(occupant.id)
        if body.notes_md is not None:
            row.notes_md = notes
        if changing_date and date != row.release_date:
            row.release_date = date
            config = await self._numbering_row(create=True)
            await self._renumber(releases, config)
        row.updated_at = utcnow()
        await self.session.commit()
        await self.session.refresh(row)
        return row, links

    async def _resolve_split_context(
        self,
        row: ReleaseModel,
        links: list[uuid.UUID],
        releases: list[ReleaseModel],
        release_date: str | None,
        requirement_ids: list[uuid.UUID],
        *,
        reject_duplicates: bool,
    ) -> tuple[str, list[uuid.UUID], ReleaseModel | None]:
        if row.archived_at is not None:
            raise ConflictError("已归档版本不能调整需求", code="RELEASE_ARCHIVED")
        selected = list(dict.fromkeys(requirement_ids))
        invalid_selection = (
            (len(selected) != len(requirement_ids) if reject_duplicates else not selected)
            or any(item not in links for item in selected)
        )
        if invalid_selection:
            raise ConflictError("请选择当前版本内需要调整排期的需求")
        cancelled_selected = await self.session.scalar(
            select(RequirementModel.id).where(
                RequirementModel.id.in_(selected),
                RequirementModel.cancelled_at.is_not(None),
            )
        )
        if cancelled_selected is not None:
            raise ConflictError("已取消的需求不能调整排期", code="REQUIREMENT_CANCELLED")
        date = normalize_release_date(release_date)
        if date is None:
            raise ConflictError("请选择计划发布日期")
        occupant = _find_occupant(releases, date)
        if occupant is not None and occupant.id == row.id:
            raise ConflictError("请选择其他目标版本")
        if occupant is not None and occupant.archived_at is not None:
            raise ConflictError("已归档版本不能调整需求", code="RELEASE_ARCHIVED")
        if occupant is None:
            self._assert_not_before_published(releases, date)
        return date, selected, occupant

    async def split_release(
        self, release_id: uuid.UUID, body: SplitReleaseRequest
    ) -> tuple[ReleaseModel, list[uuid.UUID]]:
        row, links = await self.get_release(release_id)
        releases = await self._all_releases()
        date, selected, occupant = await self._resolve_split_context(
            row, links, releases, body.release_date, body.requirement_ids, reject_duplicates=True
        )
        if body.token:
            await self._require_plan_token(body.token, "split", row.id, date, selected)
        config: ReleaseNumberingModel | None = None
        if occupant is None:
            config = await self._numbering_row(create=True)
            target = await self._create_dated_release(releases, config, date)
        else:
            target = occupant
        await self._reassign_links(row.id, target.id, set(selected))
        now = utcnow()
        target.updated_at = now
        pruned = await self._prune_empty_release(row.id, releases=releases, config=config)
        if not pruned:
            row.updated_at = now
        await self.session.commit()
        await self.session.refresh(target)
        return target, await self._links(target.id)

    def _assert_publish_order(self, releases: list[ReleaseModel], row: ReleaseModel) -> None:
        first = next(
            (item for item in releases if not _closed(item) and item.release_date),
            None,
        )
        if first is None or first.id != row.id:
            raise ConflictError("请按排期顺序确认发布，避免跳号")

    async def archive_release(self, release_id: uuid.UUID) -> tuple[ReleaseModel, list[uuid.UUID]]:
        row, links = await self.get_release(release_id)
        if row.archived_at is not None:
            return row, links
        now = utcnow()
        if _published(row):
            row.archived_at = now
            row.updated_at = now
            await self.session.commit()
            await self.session.refresh(row)
            return row, links
        if not row.release_date:
            raise ConflictError("请先确定发布日期")
        releases = await self._all_releases()
        config = await self._numbering_row(create=True)
        if config.enabled:
            self._assert_publish_order(releases, row)
        row.published_at = now
        row.archived_at = now
        row.updated_at = now
        await self._renumber(releases, config)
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
        if row.archived_at is not None:
            raise ConflictError("已归档版本不能修改", code="RELEASE_ARCHIVED")
        await self._assert_unscheduled([body.requirement_id])
        self.session.add(
            ReleaseRequirementModel(release_id=release_id, requirement_id=body.requirement_id)
        )
        await self.session.commit()
        return row, await self._links(release_id)

    async def replace_requirements(
        self, release_id: uuid.UUID, body: ReplaceReleaseRequirementsRequest
    ) -> tuple[ReleaseModel, list[uuid.UUID]]:
        row, current = await self.get_release(release_id)
        if row.archived_at is not None:
            raise ConflictError("已归档版本不能修改", code="RELEASE_ARCHIVED")
        selected = list(dict.fromkeys(body.requirement_ids))
        if len(selected) != len(body.requirement_ids):
            raise AppError("需求重复")
        current_ids = set(current)
        if selected:
            req_map = {
                item.id: item
                for item in (
                    await self.session.scalars(
                        select(RequirementModel).where(RequirementModel.id.in_(selected))
                    )
                ).all()
            }
            owner_rows = (
                await self.session.execute(
                    select(
                        ReleaseRequirementModel.requirement_id,
                        ReleaseRequirementModel.release_id,
                        ReleaseModel.name,
                    )
                    .join(ReleaseModel, ReleaseModel.id == ReleaseRequirementModel.release_id)
                    .where(ReleaseRequirementModel.requirement_id.in_(selected))
                )
            ).all()
            owners = {req_id: (rel_id, rel_name) for req_id, rel_id, rel_name in owner_rows}
            for requirement_id in selected:
                requirement = req_map.get(requirement_id)
                if requirement is None:
                    raise NotFoundError("需求不存在")
                if requirement.cancelled_at is not None and requirement_id not in current_ids:
                    raise ConflictError("已取消的需求不能排期", code="REQUIREMENT_CANCELLED")
                owner = owners.get(requirement_id)
                if owner is not None and owner[0] != release_id:
                    raise ConflictError(
                        f"已关联版本 {owner[1]}，一个需求只能属于一个版本，请先解除原关联"
                    )
        existing = (
            await self.session.scalars(
                select(ReleaseRequirementModel).where(
                    ReleaseRequirementModel.release_id == release_id
                )
            )
        ).all()
        cancelled_existing_ids: set[uuid.UUID] = set()
        if existing:
            cancelled_existing_ids = set(
                (
                    await self.session.scalars(
                        select(RequirementModel.id).where(
                            RequirementModel.id.in_([link.requirement_id for link in existing]),
                            RequirementModel.cancelled_at.is_not(None),
                        )
                    )
                ).all()
            )
        kept = set(selected)
        for link in existing:
            if link.requirement_id not in kept and link.requirement_id not in cancelled_existing_ids:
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

    async def _resolve_schedule_context(
        self,
        requirement_id: uuid.UUID,
        release_date: str,
        *,
        expected_release_id: uuid.UUID | None = None,
        check_expected: bool = False,
    ) -> tuple[str, ReleaseRequirementModel | None, list[ReleaseModel], ReleaseModel | None]:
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
        if check_expected and current_release_id != expected_release_id:
            raise ConflictError(
                "需求排期已变化，请刷新后重试", code="REQUIREMENT_SCHEDULE_CHANGED"
            )
        if current_release_id is not None:
            current_release = await self.session.get(ReleaseModel, current_release_id)
            if current_release is not None and current_release.archived_at is not None:
                raise ConflictError("已归档版本不能调整需求", code="RELEASE_ARCHIVED")
            if current_release is not None and current_release.release_date == date:
                raise ConflictError("该日期就是当前排期，请选择其他日期")
        releases = await self._all_releases()
        occupant = _find_occupant(releases, date, exclude_id=current_release_id)
        if occupant is not None and occupant.archived_at is not None:
            raise ConflictError("已归档版本不能调整需求", code="RELEASE_ARCHIVED")
        if occupant is None:
            self._assert_not_before_published(releases, date)
        return date, current, releases, occupant

    async def schedule_requirement(
        self, requirement_id: uuid.UUID, body: ScheduleRequirementRequest
    ) -> tuple[ReleaseModel, list[uuid.UUID]]:
        # Only enforce expected_release_id when the caller explicitly sends it
        # (distinguishing explicit null "must be unscheduled" from legacy omitted payloads).
        check_expected = "expected_release_id" in body.model_fields_set
        date, current, releases, occupant = await self._resolve_schedule_context(
            requirement_id,
            body.release_date,
            expected_release_id=body.expected_release_id,
            check_expected=check_expected,
        )
        if body.token:
            await self._require_plan_token(
                body.token, "schedule", requirement_id, date, [requirement_id]
            )
        config: ReleaseNumberingModel | None = None
        if occupant is None:
            config = await self._numbering_row(create=True)
            target = await self._create_dated_release(releases, config, date)
        else:
            target = occupant
        source_release_id = current.release_id if current is not None else None
        if current is not None:
            await self.session.delete(current)
            await self.session.flush()
        self.session.add(
            ReleaseRequirementModel(release_id=target.id, requirement_id=requirement_id)
        )
        await self.session.flush()
        if source_release_id is not None and source_release_id != target.id:
            await self._prune_empty_release(
                source_release_id, releases=releases, config=config
            )
        await self.session.commit()
        await self.session.refresh(target)
        return target, await self._links(target.id)

    async def preview_schedule(
        self, requirement_id: uuid.UUID, release_date: str
    ) -> dict[str, object]:
        date, current, releases, occupant = await self._resolve_schedule_context(
            requirement_id, release_date
        )
        config = await self._numbering_row(create=False)
        occ_label = (
            self._display_name_for(
                occupant.name, occupant.release_date, enabled=bool(config.enabled)
            )
            if occupant is not None
            else ""
        )
        pruned_source: ReleaseModel | None = None
        if current is not None:
            source = await self.session.get(ReleaseModel, current.release_id)
            if source is not None and not _closed(source):
                source_count = await self.session.scalar(
                    select(func.count())
                    .select_from(ReleaseRequirementModel)
                    .where(ReleaseRequirementModel.release_id == source.id)
                )
                if int(source_count or 0) <= 1:
                    pruned_source = source
        simulated_releases = (
            [item for item in releases if item.id != pruned_source.id]
            if pruned_source is not None
            else releases
        )
        summary = (
            f"将排到 {_format_date_label(date, occ_label)}"
            if occupant is not None
            else f"将排到 {date}，并新建版本"
        )
        if pruned_source is not None:
            source_label = self._display_name_for(
                pruned_source.name, pruned_source.release_date, enabled=bool(config.enabled)
            )
            summary += f"；原版本 {source_label} 将因无关联需求自动删除"
        if occupant is None:
            name, changes = self._simulate_new_release(simulated_releases, config, date)
        else:
            name = occ_label
            if pruned_source is not None and config.enabled:
                start = self._effective_start_version(config, simulated_releases)
                desired = self._desired_names(
                    simulated_releases, enabled=bool(config.enabled), start_version=start
                )
                changes = self._rename_changes(simulated_releases, desired)
            else:
                changes = []
        token = await self._plan_token("schedule", requirement_id, date, [requirement_id])
        return {
            "summary": summary,
            "token": token,
            "merged": occupant is not None,
            "name": name,
            "expected_release_id": current.release_id if current is not None else None,
            "changes": changes,
        }

    async def _numbering_row(self, *, create: bool = True) -> ReleaseNumberingModel:
        row = await self.session.get(ReleaseNumberingModel, 1)
        if row is None:
            row = ReleaseNumberingModel(
                id=1, baseline=DEFAULT_BASELINE, enabled=True, start_version=None
            )
            if create:
                self.session.add(row)
                await self.session.flush()
        return row

    async def _all_releases(self) -> list[ReleaseModel]:
        rows = (await self.session.scalars(select(ReleaseModel))).all()
        return sorted(rows, key=_release_sort_key)

    def _assert_date_allowed(
        self, releases: list[ReleaseModel], date: str | None, except_id: uuid.UUID | None = None
    ) -> None:
        if _find_occupant(releases, date, exclude_id=except_id) is not None:
            raise ConflictError("该日期已有版本，请将需求安排到已有版本，或选择其他日期")
        self._assert_not_before_published(releases, date)

    async def preview_plan(
        self,
        release_id: uuid.UUID,
        operation: str,
        release_date: str | None,
        requirement_ids: list[uuid.UUID],
    ) -> dict[str, object]:
        row, links = await self.get_release(release_id)
        releases = await self._all_releases()
        if operation == "publish":
            if _closed(row):
                raise ConflictError("请选择未发布、未归档的批次")
            return await self._preview_publish(row, releases)
        if operation not in {"edit", "split"}:
            raise ConflictError("未知计划操作")
        config = await self._numbering_row(create=False)
        if operation == "split":
            date, selected, occupant = await self._resolve_split_context(
                row, links, releases, release_date, requirement_ids, reject_duplicates=False
            )
            occ_label = (
                self._display_name_for(
                    occupant.name, occupant.release_date, enabled=bool(config.enabled)
                )
                if occupant is not None
                else ""
            )
            summary = (
                f"将 {len(selected)} 个需求移至 {_format_date_label(date, occ_label)}"
                if occupant is not None
                else f"将 {len(selected)} 个需求移至 {date}，并新建版本"
            )
            merged = occupant is not None
            name, changes = (
                ("", []) if merged else self._simulate_new_release(releases, config, date)
            )
        else:
            if _closed(row):
                raise ConflictError("请选择未发布、未归档的批次")
            date = normalize_release_date(release_date)
            self._assert_not_before_published(releases, date)
            occupant = _find_occupant(releases, date, exclude_id=row.id)
            if occupant is not None and _closed(occupant):
                raise ConflictError("请选择未发布、未归档的批次")
            name = ""
            changes: list[dict[str, str | None]] = []
            if occupant is not None:
                occ_label = self._display_name_for(
                    occupant.name, occupant.release_date, enabled=bool(config.enabled)
                )
                row_label = self._display_name_for(
                    row.name, row.release_date, enabled=bool(config.enabled)
                )
                target_text = _format_date_label(date or "", occ_label)
                summary = f"将把本版本 {len(links)} 个需求并入 {target_text}，并删除 {row_label}"
                merged = True
            elif date != row.release_date:
                summary = (
                    f"发布日期改为 {date or '待定'}，版本号将按日期重算"
                    if config.enabled
                    else f"发布日期改为 {date or '待定'}"
                )
                merged = False
                start = self._effective_start_version(config, releases)
                desired = self._desired_names(
                    releases,
                    enabled=bool(config.enabled),
                    start_version=start,
                    date_overrides={row.id: date},
                )
                name = desired.get(row.id, row.name)
                changes = self._rename_changes(releases, desired) if config.enabled else []
            else:
                summary = "将更新版本说明"
                merged = False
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
    ) -> dict[str, object]:
        if not row.release_date:
            raise ConflictError("请先确定发布日期")
        config = await self._numbering_row(create=False)
        if not config.enabled:
            token = await self._plan_token("publish", row.id, row.release_date, [])
            return {
                "summary": "确认发布并归档后，该版本将进入归档中心。",
                "token": token,
                "merged": False,
                "name": row.release_date,
                "changes": [],
            }
        self._assert_publish_order(releases, row)
        extra_pub = {row.id}
        start = self._effective_start_version(config, releases, extra_published_ids=extra_pub)
        desired = self._desired_names(
            releases,
            enabled=bool(config.enabled),
            start_version=start,
            extra_published_ids=extra_pub,
        )
        changes = self._rename_changes(releases, desired)
        summary = "编号永久保留，后续版本继续顺延。" + (
            " " + "；".join(f"{item['from_name']} → {item['to_name']}" for item in changes)
            if changes
            else " 其他版本编号不变。"
        )
        token = await self._plan_token("publish", row.id, row.release_date, [])
        return {
            "summary": summary,
            "token": token,
            "merged": False,
            "name": row.name,
            "changes": changes,
        }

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
            raise ConflictError("发布计划已变化，请重新预览", code="PLAN_TOKEN_MISMATCH")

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
        config = await self._numbering_row(create=False)
        payload = {
            "operation": operation,
            "release_id": str(release_id),
            "date": date,
            "numbering_enabled": bool(config.enabled),
            "start_version": self._effective_start_version(config, releases),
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
        max_order = await self.session.scalar(
            select(func.max(ReleaseRequirementModel.sort_order)).where(
                ReleaseRequirementModel.release_id == target_id
            )
        )
        offset = int(max_order) + 1 if max_order is not None else 0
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

    async def _prune_empty_release(
        self,
        release_id: uuid.UUID | None,
        *,
        releases: list[ReleaseModel],
        config: ReleaseNumberingModel | None = None,
    ) -> bool:
        """Delete an unpublished, unarchived release once its last requirement leaves, then renumber."""
        if release_id is None:
            return False
        source = await self.session.get(ReleaseModel, release_id)
        if source is None or _closed(source):
            return False
        remaining = await self.session.scalar(
            select(func.count())
            .select_from(ReleaseRequirementModel)
            .where(ReleaseRequirementModel.release_id == source.id)
        )
        if int(remaining or 0) > 0:
            return False
        await self.session.delete(source)
        await self.session.flush()
        remaining_releases = [item for item in releases if item.id != source.id]
        releases[:] = remaining_releases
        numbering = config if config is not None else await self._numbering_row(create=True)
        await self._renumber(remaining_releases, numbering)
        return True

    async def _renumber(
        self, releases: list[ReleaseModel], config: ReleaseNumberingModel
    ) -> None:
        start = self._effective_start_version(config, releases)
        desired = self._desired_names(
            releases, enabled=bool(config.enabled), start_version=start
        )
        planned = [
            (row, desired[row.id])
            for row in releases
            if row.id in desired and row.name != desired[row.id]
        ]
        for row, _desired in planned:
            row.name = f"pending:{uuid.uuid4()}"
        if planned:
            await self.session.flush()
        for row, target_name in planned:
            row.name = target_name
        if planned:
            await self.session.flush()

    def _managed_name(self, name: str) -> bool:
        return (
            name.startswith("pending:")
            or name.startswith("待定批次")
            or is_version_name(name)
            or is_date_name(name)
        )
