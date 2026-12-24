from __future__ import annotations

import json
import re
import uuid
from datetime import datetime

from sqlalchemy import delete, func, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.api.context import normalize_member_slug
from app.core.exceptions import AppError, ConflictError, NotFoundError
from app.infra.db.base import utcnow
from app.modules.members.service import MemberService
from app.modules.releases.models import ReleaseModel, ReleaseRequirementModel
from app.modules.repositories.models import RepositoryModel
from app.modules.requirements.models import (
    AcceptanceItemModel,
    RequirementModel,
)
from app.modules.requirements.schemas import (
    CreateAcceptanceItemRequest,
    CreateRequirementRequest,
    ImportRequirementsRequest,
    ImportRequirementsResponse,
    NextDraftKeyResponse,
    RequirementCollisionItem,
    RequirementCollisionsResponse,
    SavePredevAnalysisRequest,
    UpdateRequirementRequest,
)
from app.modules.workspaces.models import WorkspaceModel, WorkspaceRepositoryModel

_SHORT_DRAFT_KEY = re.compile(r"^D-(\d+)$")
_IMPORT_KEY = re.compile(r"^(?:#\d+|D-\d{1,12}|DRAFT-[A-Za-z0-9-]{1,58})$")


def format_draft_key(number: int) -> str:
    return f"D-{number:03d}"


def is_temporary_key(value: str) -> bool:
    return bool(_SHORT_DRAFT_KEY.fullmatch(value) or value.startswith("DRAFT-"))


def _extract_anchor_files(analysis_json: str) -> dict[str, str]:
    """Return mapping of normalized `repo:path` -> original anchor string from stored JSON."""
    if not analysis_json or not analysis_json.strip():
        return {}
    try:
        parsed = json.loads(analysis_json)
    except json.JSONDecodeError:
        return {}
    if not isinstance(parsed, dict):
        return {}
    anchors = parsed.get("code_anchors")
    if not isinstance(anchors, list):
        return {}
    files: dict[str, str] = {}
    for raw in anchors:
        if not isinstance(raw, str):
            continue
        text = raw.strip().strip("`")
        parts = text.split(":")
        if len(parts) < 2:
            continue
        repo_alias = parts[0].strip().lower()
        rel_path = parts[1].strip().lstrip("./").replace("\\", "/")
        if not repo_alias or not rel_path:
            continue
        key = f"{repo_alias}:{rel_path}"
        if key not in files:
            files[key] = f"{parts[0].strip()}:{rel_path}"
    return files


class RequirementService:
    def __init__(self, session: AsyncSession) -> None:
        self.session = session

    async def list_requirements(
        self,
        page: int,
        page_size: int,
        *,
        include_archived: bool = False,
        owner: str | None = None,
        query: str | None = None,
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
        if owner is not None and owner.strip():
            owner_filter = "" if owner.strip() == "__unowned__" else normalize_member_slug(owner)
            statement = statement.where(RequirementModel.owner == owner_filter)
        if query is not None and query.strip():
            escaped = (
                query.strip()
                .lower()
                .replace("\\", "\\\\")
                .replace("%", "\\%")
                .replace("_", "\\_")
            )
            pattern = f"%{escaped}%"
            statement = statement.where(
                or_(
                    func.lower(RequirementModel.key).like(pattern, escape="\\"),
                    func.lower(RequirementModel.title).like(pattern, escape="\\"),
                    func.lower(RequirementModel.content_md).like(pattern, escape="\\"),
                )
            )
        total = await self.session.scalar(select(func.count()).select_from(statement.subquery()))
        rows = (
            await self.session.scalars(
                statement.options(selectinload(RequirementModel.acceptance_items))
                .order_by(RequirementModel.created_at.desc())
                .offset((page - 1) * page_size)
                .limit(page_size)
            )
        ).all()
        return list(rows), int(total or 0)

    async def get_requirement(self, requirement_id: uuid.UUID) -> RequirementModel:
        row = await self.session.scalar(
            select(RequirementModel)
            .options(selectinload(RequirementModel.acceptance_items))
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

    async def create_requirement(
        self, body: CreateRequirementRequest, *, default_owner: str = ""
    ) -> RequirementModel:
        owner = await self._resolve_owner_for_write(body.owner, default_owner=default_owner)
        explicit_key = (body.key or "").strip()
        if explicit_key:
            existing = await self.session.scalar(
                select(RequirementModel).where(RequirementModel.key == explicit_key)
            )
            if existing is not None:
                raise ConflictError("需求标识已存在", code="REQUIREMENT_KEY_TAKEN")
            row = RequirementModel(
                key=explicit_key,
                title=body.title,
                owner=owner,
                content_md=body.content_md,
            )
            self.session.add(row)
            await self.session.commit()
            await self.session.refresh(row, attribute_names=["acceptance_items"])
            return row

        # 多人并发创建临时草稿号 D-xxx 时，遇到唯一键冲突自动递增重试
        for attempt in range(3):
            key = format_draft_key(await self.next_draft_number())
            row = RequirementModel(
                key=key,
                title=body.title,
                owner=owner,
                content_md=body.content_md,
            )
            self.session.add(row)
            try:
                await self.session.commit()
            except IntegrityError as exc:
                await self.session.rollback()
                if attempt == 2:
                    raise ConflictError("需求标识已存在", code="REQUIREMENT_KEY_TAKEN") from exc
                continue
            await self.session.refresh(row, attribute_names=["acceptance_items"])
            return row
        raise ConflictError("需求标识已存在", code="REQUIREMENT_KEY_TAKEN")

    async def update_requirement(
        self, requirement_id: uuid.UUID, body: UpdateRequirementRequest
    ) -> RequirementModel:
        row = await self.get_requirement(requirement_id)
        if row.cancelled_at is not None:
            raise ConflictError("已取消的需求不能修改", code="REQUIREMENT_CANCELLED")
        if body.title is not None:
            row.title = body.title
        if "owner" in body.model_fields_set:
            row.owner = await self._resolve_owner_for_write(body.owner)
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
        if "acceptance_items" in body.model_fields_set and body.acceptance_items is not None:
            self._replace_acceptance_items(row, body.acceptance_items)
        row.updated_at = utcnow()
        await self.session.commit()
        await self.session.refresh(row, attribute_names=["acceptance_items"])
        return row

    def _replace_acceptance_items(self, row: RequirementModel, items: list[str]) -> None:
        normalized: list[str] = []
        for raw in items:
            content = raw.strip()
            if not content:
                continue
            if len(content) > 500:
                raise AppError("单条验收项不能超过 500 字")
            normalized.append(content)
        checked_by_content: dict[str, datetime | None] = {}
        for existing in row.acceptance_items:
            if existing.content not in checked_by_content:
                checked_by_content[existing.content] = existing.checked_at
        row.acceptance_items.clear()
        for index, content in enumerate(normalized):
            row.acceptance_items.append(
                AcceptanceItemModel(
                    content=content,
                    checked_at=checked_by_content.get(content),
                    sort_order=index,
                )
            )

    async def cancel_requirement(self, requirement_id: uuid.UUID) -> RequirementModel:
        row = await self.get_requirement(requirement_id)
        now = utcnow()
        row.cancelled_at = now
        row.updated_at = now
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
        self, body: ImportRequirementsRequest, *, default_owner: str = ""
    ) -> ImportRequirementsResponse:
        owner = await self._resolve_owner_for_write(body.owner, default_owner=default_owner)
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
                row = RequirementModel(key=key, title=title, owner=owner, content_md="")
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

    async def save_predev_analysis(
        self, requirement_id: uuid.UUID, body: SavePredevAnalysisRequest
    ) -> RequirementModel:
        row = await self.get_requirement(requirement_id)
        if row.cancelled_at is not None:
            raise ConflictError("已取消的需求不能修改", code="REQUIREMENT_CANCELLED")
        normalized_json = body.analysis_json.strip()
        if normalized_json:
            try:
                parsed = json.loads(normalized_json)
            except json.JSONDecodeError as exc:
                raise AppError("结构化前置分析结果必须是合法 JSON") from exc
            if not isinstance(parsed, dict):
                raise AppError("结构化前置分析结果必须是 JSON 对象")
            normalized_json = json.dumps(parsed, ensure_ascii=False)
        now = utcnow()
        row.predev_analysis_md = body.markdown.strip()
        row.predev_analysis_json = normalized_json
        row.predev_analysis_updated_at = now
        row.updated_at = now
        await self.session.commit()
        await self.session.refresh(row, attribute_names=["acceptance_items"])
        return row

    async def clear_predev_analysis(self, requirement_id: uuid.UUID) -> RequirementModel:
        row = await self.get_requirement(requirement_id)
        if row.cancelled_at is not None:
            raise ConflictError("已取消的需求不能修改", code="REQUIREMENT_CANCELLED")
        row.predev_analysis_md = ""
        row.predev_analysis_json = ""
        row.predev_analysis_updated_at = None
        row.updated_at = utcnow()
        await self.session.commit()
        await self.session.refresh(row, attribute_names=["acceptance_items"])
        return row

    async def find_collisions(
        self,
        *,
        requirement_id: uuid.UUID | None = None,
        repository_ids: list[uuid.UUID] | None = None,
    ) -> RequirementCollisionsResponse:
        target_repo_ids: list[uuid.UUID] = list(dict.fromkeys(repository_ids or []))
        source_anchor_files: dict[str, str] = {}

        if requirement_id is not None:
            source_req = await self.session.get(RequirementModel, requirement_id)
            if source_req is None:
                raise NotFoundError("需求不存在")
            source_anchor_files = _extract_anchor_files(source_req.predev_analysis_json)
            mounted_ids = (
                await self.session.scalars(
                    select(WorkspaceRepositoryModel.repository_id)
                    .join(WorkspaceModel, WorkspaceModel.id == WorkspaceRepositoryModel.workspace_id)
                    .where(
                        WorkspaceModel.requirement_id == requirement_id,
                        WorkspaceModel.archived_at.is_(None),
                    )
                    .distinct()
                )
            ).all()
            for repo_id in mounted_ids:
                if repo_id not in target_repo_ids:
                    target_repo_ids.append(repo_id)

        if not target_repo_ids:
            return RequirementCollisionsResponse(repository_ids=[], repository_aliases=[], items=[])

        target_repos = (
            await self.session.execute(
                select(RepositoryModel.id, RepositoryModel.alias).where(
                    RepositoryModel.id.in_(target_repo_ids)
                )
            )
        ).all()
        alias_by_id = {row.id: row.alias for row in target_repos}
        resolved_ids = [repo_id for repo_id in target_repo_ids if repo_id in alias_by_id]
        resolved_aliases = [alias_by_id[repo_id] for repo_id in resolved_ids]
        if not resolved_ids:
            return RequirementCollisionsResponse(repository_ids=[], repository_aliases=[], items=[])

        archived_req_ids = (
            select(ReleaseRequirementModel.requirement_id)
            .join(ReleaseModel, ReleaseModel.id == ReleaseRequirementModel.release_id)
            .where(ReleaseModel.archived_at.is_not(None))
        )

        stmt = (
            select(
                RequirementModel.id.label("requirement_id"),
                RequirementModel.key.label("requirement_key"),
                RequirementModel.title.label("requirement_title"),
                RequirementModel.owner.label("requirement_owner"),
                RequirementModel.updated_at.label("requirement_updated_at"),
                RequirementModel.predev_analysis_md.label("predev_analysis_md"),
                RequirementModel.predev_analysis_json.label("predev_analysis_json"),
                WorkspaceModel.slug.label("workspace_slug"),
                RepositoryModel.id.label("repository_id"),
                RepositoryModel.alias.label("repository_alias"),
            )
            .join(WorkspaceModel, WorkspaceModel.requirement_id == RequirementModel.id)
            .join(
                WorkspaceRepositoryModel,
                WorkspaceRepositoryModel.workspace_id == WorkspaceModel.id,
            )
            .join(RepositoryModel, RepositoryModel.id == WorkspaceRepositoryModel.repository_id)
            .where(
                WorkspaceRepositoryModel.repository_id.in_(resolved_ids),
                WorkspaceModel.archived_at.is_(None),
                RequirementModel.cancelled_at.is_(None),
                RequirementModel.id.not_in(archived_req_ids),
            )
        )
        if requirement_id is not None:
            stmt = stmt.where(RequirementModel.id != requirement_id)

        rows = (await self.session.execute(stmt)).all()
        if not rows:
            return RequirementCollisionsResponse(
                repository_ids=resolved_ids,
                repository_aliases=resolved_aliases,
                items=[],
            )

        grouped: dict[uuid.UUID, dict[str, object]] = {}
        for row in rows:
            bucket = grouped.get(row.requirement_id)
            if bucket is None:
                bucket = {
                    "requirement_id": row.requirement_id,
                    "requirement_key": row.requirement_key,
                    "requirement_title": row.requirement_title,
                    "owner": row.requirement_owner or "",
                    "updated_at": row.requirement_updated_at,
                    "has_predev_analysis": bool(
                        (row.predev_analysis_md or "").strip()
                        or (row.predev_analysis_json or "").strip()
                    ),
                    "predev_analysis_json": row.predev_analysis_json or "",
                    "repo_ids": [],
                    "repo_aliases": [],
                    "workspace_slugs": [],
                }
                grouped[row.requirement_id] = bucket
            repo_ids = bucket["repo_ids"]
            assert isinstance(repo_ids, list)
            if row.repository_id not in repo_ids:
                repo_ids.append(row.repository_id)
                repo_aliases = bucket["repo_aliases"]
                assert isinstance(repo_aliases, list)
                repo_aliases.append(row.repository_alias)
            ws_slugs = bucket["workspace_slugs"]
            assert isinstance(ws_slugs, list)
            if row.workspace_slug and row.workspace_slug not in ws_slugs:
                ws_slugs.append(row.workspace_slug)

        colliding_ids = list(grouped.keys())
        release_rows = (
            await self.session.execute(
                select(
                    ReleaseRequirementModel.requirement_id,
                    ReleaseModel.id.label("release_id"),
                    ReleaseModel.name.label("release_name"),
                    ReleaseModel.release_date.label("release_date"),
                )
                .join(ReleaseModel, ReleaseModel.id == ReleaseRequirementModel.release_id)
                .where(
                    ReleaseRequirementModel.requirement_id.in_(colliding_ids),
                    ReleaseModel.archived_at.is_(None),
                )
            )
        ).all()
        release_by_req = {row.requirement_id: row for row in release_rows}

        items: list[tuple[int, int, datetime, RequirementCollisionItem]] = []
        for req_id, bucket in grouped.items():
            other_anchors = _extract_anchor_files(str(bucket["predev_analysis_json"]))
            overlaps = (
                [
                    other_anchors[key]
                    for key in sorted(set(source_anchor_files).intersection(other_anchors))
                ]
                if source_anchor_files
                else []
            )
            release = release_by_req.get(req_id)
            repo_ids = bucket["repo_ids"]
            repo_aliases = bucket["repo_aliases"]
            ws_slugs = bucket["workspace_slugs"]
            assert isinstance(repo_ids, list)
            assert isinstance(repo_aliases, list)
            assert isinstance(ws_slugs, list)
            item = RequirementCollisionItem(
                requirement_id=req_id,
                requirement_key=str(bucket["requirement_key"]),
                requirement_title=str(bucket["requirement_title"]),
                owner=str(bucket["owner"]),
                shared_repository_ids=repo_ids,
                shared_repository_aliases=repo_aliases,
                workspace_slugs=ws_slugs,
                release_id=release.release_id if release is not None else None,
                release_name=release.release_name if release is not None else None,
                release_date=release.release_date if release is not None else None,
                has_predev_analysis=bool(bucket["has_predev_analysis"]),
                overlapping_code_anchors=overlaps,
            )
            updated_at = bucket["updated_at"]
            assert isinstance(updated_at, datetime)
            items.append((len(overlaps), len(repo_ids), updated_at, item))

        items.sort(key=lambda entry: (entry[0], entry[1], entry[2]), reverse=True)
        return RequirementCollisionsResponse(
            repository_ids=resolved_ids,
            repository_aliases=resolved_aliases,
            items=[entry[3] for entry in items],
        )
