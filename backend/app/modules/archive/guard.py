"""Block writes to archived releases, requirements, and workspaces."""

from __future__ import annotations

import json
import re
import uuid

from fastapi import Depends, Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.exceptions import ConflictError
from app.infra.db.session import get_db_session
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


async def reject_archived_mutation(
    request: Request,
    session: AsyncSession = Depends(get_db_session),
) -> None:
    if request.method in {"GET", "HEAD", "OPTIONS"} or _SKIP.match(request.url.path):
        return
    body = await _json_body(request)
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
        item_id = _uuid(match.group(2))
        if item_id is not None:
            message = await _path_message(session, match.group(1), item_id)
            if message:
                raise ConflictError(message, code="ARCHIVED_READ_ONLY")

    release_id = _uuid(body.get("release_id"))
    workspace_id = _uuid(body.get("workspace_id"))
    req_ids = [uid for uid in [_uuid(body.get("requirement_id"))] if uid is not None]
    if isinstance(body.get("requirement_ids"), list):
        req_ids.extend(uid for value in body["requirement_ids"] if (uid := _uuid(value)))

    linked = (release_id is not None and await _release_archived(session, release_id)) or (
        bool(req_ids) and await _any_requirement_archived(session, req_ids)
    )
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
        return _VERSION if await _any_requirement_archived(session, [item_id]) else None
    return await _workspace_message(session, item_id)


async def _release_archived(session: AsyncSession, release_id: uuid.UUID) -> bool:
    row = await session.get(ReleaseModel, release_id)
    return row is not None and row.archived_at is not None


async def _any_requirement_archived(
    session: AsyncSession, requirement_ids: list[uuid.UUID]
) -> bool:
    archived_id = await session.scalar(
        select(ReleaseRequirementModel.requirement_id)
        .join(ReleaseModel, ReleaseModel.id == ReleaseRequirementModel.release_id)
        .where(
            ReleaseRequirementModel.requirement_id.in_(requirement_ids),
            ReleaseModel.archived_at.is_not(None),
        )
        .limit(1)
    )
    return archived_id is not None


async def _workspace_message(session: AsyncSession, workspace_id: uuid.UUID) -> str | None:
    row = await session.get(WorkspaceModel, workspace_id)
    if row is None:
        return None
    if row.requirement_id is None and row.archived_at is not None:
        return _WORKSPACE
    if row.requirement_id is not None and await _any_requirement_archived(
        session, [row.requirement_id]
    ):
        return _VERSION
    return None


async def _assert_import(session: AsyncSession, rows: object) -> None:
    if not isinstance(rows, list):
        return
    keys = [
        row["key"]
        for row in rows
        if isinstance(row, dict) and isinstance(row.get("key"), str) and row["key"]
    ]
    if not keys:
        return
    archived_key = await session.scalar(
        select(RequirementModel.key)
        .join(ReleaseRequirementModel, ReleaseRequirementModel.requirement_id == RequirementModel.id)
        .join(ReleaseModel, ReleaseModel.id == ReleaseRequirementModel.release_id)
        .where(RequirementModel.key.in_(keys), ReleaseModel.archived_at.is_not(None))
        .limit(1)
    )
    if archived_key is not None:
        raise ConflictError(
            f"导入包含已归档需求 {archived_key}，请先恢复相关版本",
            code="ARCHIVED_READ_ONLY",
        )


def _uuid(value: object) -> uuid.UUID | None:
    if not isinstance(value, str):
        return None
    try:
        return uuid.UUID(value)
    except ValueError:
        return None
