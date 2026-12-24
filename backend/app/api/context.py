from __future__ import annotations

import hmac
import re
from dataclasses import dataclass
from datetime import timedelta

from fastapi import Depends, Header
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.exceptions import AppError, UnauthorizedError
from app.infra.db.base import utcnow
from app.infra.db.session import get_db_session
from app.modules.members.models import MemberModel

MEMBER_SLUG_PATTERN = re.compile(r"^[a-z0-9][a-z0-9._-]{0,31}$")
_LAST_SEEN_REFRESH_INTERVAL = timedelta(seconds=60)


@dataclass(frozen=True)
class RequestContext:
    member: str = ""
    device_id: str = ""


def normalize_member_slug(raw: str | None) -> str:
    if raw is None:
        return ""
    cleaned = raw.strip().lower()
    if not cleaned:
        return ""
    if not MEMBER_SLUG_PATTERN.fullmatch(cleaned):
        raise AppError(
            "成员标识无效：仅允许小写字母、数字、点、下划线和连字符（1~32 字符）",
            code="INVALID_MEMBER_SLUG",
            status_code=400,
        )
    return cleaned


def normalize_device_id(raw: str | None) -> str:
    if raw is None:
        return ""
    cleaned = raw.strip()
    if len(cleaned) > 64:
        raise AppError("设备标识长度不能超过 64 字符", code="INVALID_DEVICE_ID", status_code=400)
    return cleaned


def _extract_bearer_token(authorization: str | None) -> str:
    if not authorization:
        return ""
    parts = authorization.strip().split(None, 1)
    if len(parts) != 2 or parts[0].lower() != "bearer":
        return ""
    return parts[1].strip()


def verify_bearer_token(authorization: str | None, expected: str, *, error_message: str) -> None:
    expected_token = expected.strip()
    if not expected_token:
        return
    provided = _extract_bearer_token(authorization)
    if not provided or not hmac.compare_digest(provided, expected_token):
        raise UnauthorizedError(error_message)


async def touch_member_presence(session: AsyncSession, member_slug: str) -> None:
    if not member_slug:
        return
    now = utcnow()
    existing = await session.get(MemberModel, member_slug)
    if existing is None:
        try:
            async with session.begin_nested():
                session.add(
                    MemberModel(
                        slug=member_slug,
                        display_name=member_slug,
                        aliases_json="[]",
                        last_seen_at=now,
                    )
                )
            await session.commit()
        except IntegrityError:
            pass
        return

    last_seen = existing.last_seen_at
    if last_seen is not None and last_seen.tzinfo is None:
        last_seen = last_seen.replace(tzinfo=now.tzinfo)
    if last_seen is None or (now - last_seen) >= _LAST_SEEN_REFRESH_INTERVAL:
        existing.last_seen_at = now
        existing.updated_at = now
        await session.commit()


async def require_api_context(
    x_cwm_member: str | None = Header(default=None, alias="X-CWM-Member"),
    x_cwm_device_id: str | None = Header(default=None, alias="X-CWM-Device-Id"),
    authorization: str | None = Header(default=None, alias="Authorization"),
    session: AsyncSession = Depends(get_db_session),
) -> RequestContext:
    settings = get_settings()
    verify_bearer_token(
        authorization,
        settings.security.team_token,
        error_message="团队访问口令无效或未配置",
    )
    member = normalize_member_slug(x_cwm_member)
    device_id = normalize_device_id(x_cwm_device_id)
    if member:
        await touch_member_presence(session, member)
    return RequestContext(member=member, device_id=device_id)


async def verify_mcp_token(
    authorization: str | None = Header(default=None, alias="Authorization"),
) -> None:
    settings = get_settings()
    verify_bearer_token(
        authorization,
        settings.security.mcp_token,
        error_message="只读 MCP 访问口令无效或未配置",
    )
