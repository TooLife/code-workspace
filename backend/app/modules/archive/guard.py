"""Block writes to archived releases, requirements, and workspaces."""

from __future__ import annotations

import json
import re
import uuid

from fastapi import Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.exceptions import ConflictError
from app.infra.db.session import session_factory
from app.modules.releases.models import ReleaseModel, ReleaseRequirementModel
from app.modules.requirements.models import RequirementModel
from app.modules.workspaces.models import WorkspaceModel

_SKIP = re.compile(
    r"^/api/(?:releases|workspaces)/[^/]+/(?:archive|restore)$"
    r"|^/api/requirements/[^/]+/restore$"
)
_PATH_ID = re.compile(r"^/api/(releases|requirements|workspaces)/([^/]+)")

_VERSION = "内容已归档，请先在归档中心恢复相关版本"
_WORKSPACE = "内容已归档，请先在归档中心恢复该 Workspace"
_LINK = "不能修改或关联已归档内容，请先恢复版本"


async def reject_archived_mutation(request: Request) -> None:
    if request.method in {"GET", "HEAD", "OPTIONS"} or _SKIP.match(request.url.path):
        return
    body = await _json_body(request)
    async with session_factory()() as session:
        await _assert_writable(session, request.url.path, body)


async def _json_body(request: Request) -> dict:
    raw = await request.body()
    if not raw:
        return {}
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        return {}
    return parsed if isinstance(parsed, dict) else {}


async def _assert_writable(session: AsyncSession, path: str, body: dict) -> None:
    match = _PATH_ID.match(path)
    if match:
        kind, raw_id = match.group(1), match.group(2)
        item_id = _uuid(raw_id)
        if item_id is not None:
            message = await _path_message(session, kind, item_id)
            if message:
                raise ConflictError(message, code="ARCHIVED_READ_ONLY")
    release_id = _uuid(body.get("release_id"))
    requirement_id = _uuid(body.get("requirement_id"))
    workspace_id = _uuid(body.get("workspace_id"))
    requirement_ids = body.get("requirement_ids")
    linked = False
    if release_id is not None and await _release_archived(session, release_id):
        linked = True
    if requirement_id is not None and await _requirement_archived(session, requirement_id):
        linked = True
    if isinstance(requirement_ids, list):
        for value in requirement_ids:
            item = _uuid(value)
            if item is not None and await _requirement_archived(session, item):
                linked = True
                break
    workspace_message = (
        await _workspace_message(session, workspace_id) if workspace_id is not None else None
    )
    if workspace_message == _WORKSPACE:
        raise ConflictError(_WORKSPACE, code="ARCHIVED_READ_ONLY")
    if linked or workspace_message:
        raise ConflictError(_LINK, code="ARCHIVED_READ_ONLY")
    if path == "/api/requirements/import":
        await _assert_import(session, body.get("rows"))


async def _path_message(session: AsyncSession, kind: str, item_id: uuid.UUID) -> str | None:
    if kind == "releases":
        return _VERSION if await _release_archived(session, item_id) else None
    if kind == "requirements":
        return _VERSION if await _requirement_archived(session, item_id) else None
    return await _workspace_message(session, item_id)


async def _release_archived(session: AsyncSession, release_id: uuid.UUID) -> bool:
    row = await session.get(ReleaseModel, release_id)
    return row is not None and row.archived_at is not None


async def _requirement_archived(session: AsyncSession, requirement_id: uuid.UUID) -> bool:
    release_id = await session.scalar(
        select(ReleaseRequirementModel.release_id).where(
            ReleaseRequirementModel.requirement_id == requirement_id
        )
    )
    return release_id is not None and await _release_archived(session, release_id)


async def _workspace_message(session: AsyncSession, workspace_id: uuid.UUID) -> str | None:
    row = await session.get(WorkspaceModel, workspace_id)
    if row is None:
        return None
    if row.requirement_id is None and row.archived_at is not None:
        return _WORKSPACE
    if row.requirement_id is not None and await _requirement_archived(session, row.requirement_id):
        return _VERSION
    return None


async def _assert_import(session: AsyncSession, rows: object) -> None:
    if not isinstance(rows, list):
        return
    for row in rows:
        if not isinstance(row, dict):
            continue
        key = row.get("key")
        if not isinstance(key, str) or not key:
            continue
        requirement_id = await session.scalar(
            select(RequirementModel.id).where(RequirementModel.key == key)
        )
        if requirement_id is not None and await _requirement_archived(session, requirement_id):
            raise ConflictError(
                f"导入包含已归档需求 {key}，请先恢复相关版本",
                code="ARCHIVED_READ_ONLY",
            )


def _uuid(value: object) -> uuid.UUID | None:
    if not isinstance(value, str):
        return None
    try:
        return uuid.UUID(value)
    except ValueError:
        return None
