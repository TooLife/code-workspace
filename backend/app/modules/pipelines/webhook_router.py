from __future__ import annotations

import hmac
from typing import Any

from fastapi import APIRouter, Depends, Header, Request
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.exceptions import UnauthorizedError
from app.infra.db.session import get_db_session
from app.modules.pipelines.schemas import WebhookIngestResponse
from app.modules.pipelines.service import PipelineService

router = APIRouter(prefix="/webhooks", tags=["webhooks"])


def _verify_webhook_secret(
    authorization: str | None,
    x_webhook_token: str | None,
    x_gitlab_token: str | None,
) -> None:
    expected = get_settings().security.webhook_token.strip()
    if not expected:
        return
    candidates: list[str] = []
    if authorization:
        parts = authorization.strip().split(None, 1)
        if len(parts) == 2 and parts[0].lower() == "bearer":
            candidates.append(parts[1].strip())
    if x_webhook_token:
        candidates.append(x_webhook_token.strip())
    if x_gitlab_token:
        candidates.append(x_gitlab_token.strip())
    for provided in candidates:
        if provided and hmac.compare_digest(provided, expected):
            return
    raise UnauthorizedError("Webhook 访问令牌无效或未提供")


@router.post("/deploy/{provider}", response_model=WebhookIngestResponse)
async def ingest_deploy_webhook(
    provider: str,
    request: Request,
    authorization: str | None = Header(default=None, alias="Authorization"),
    x_webhook_token: str | None = Header(default=None, alias="X-Webhook-Token"),
    x_gitlab_token: str | None = Header(default=None, alias="X-Gitlab-Token"),
    session: AsyncSession = Depends(get_db_session),
) -> WebhookIngestResponse:
    _verify_webhook_secret(authorization, x_webhook_token, x_gitlab_token)
    raw: Any = await request.json()
    payload = raw if isinstance(raw, dict) else {"raw": raw}
    service = PipelineService(session)
    return await service.ingest_webhook(provider, payload)
