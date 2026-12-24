from __future__ import annotations

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import notification_service
from app.infra.db.session import get_db_session
from app.modules.notifications.delivery import notify_team_members, send_notification_test
from app.modules.notifications.schemas import (
    NotificationChannelResponse,
    ReplaceNotificationsRequest,
    TeamReminderRequest,
    TeamReminderResponse,
)
from app.modules.notifications.service import NotificationService

router = APIRouter(prefix="/notifications", tags=["notifications"])


def _present(rows: list) -> list[NotificationChannelResponse]:
    return [
        NotificationChannelResponse(
            id=row.id,
            platform=row.platform,
            purpose=row.purpose,
            webhook=row.webhook,
            secret_set=bool(row.secret),
        )
        for row in rows
    ]


@router.get("", response_model=list[NotificationChannelResponse])
async def list_notifications(
    service: NotificationService = Depends(notification_service),
) -> list[NotificationChannelResponse]:
    return _present(await service.list_channels())


@router.put("", response_model=list[NotificationChannelResponse])
async def replace_notifications(
    body: ReplaceNotificationsRequest,
    service: NotificationService = Depends(notification_service),
) -> list[NotificationChannelResponse]:
    return _present(await service.replace_channels(body))


@router.delete("/{purpose}", response_model=list[NotificationChannelResponse])
async def delete_notification(
    purpose: str,
    service: NotificationService = Depends(notification_service),
) -> list[NotificationChannelResponse]:
    return _present(await service.delete_purpose(purpose))


@router.post("/{purpose}/test")
async def test_notification(
    purpose: str,
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, str]:
    return await send_notification_test(session, purpose)


@router.post("/team/remind", response_model=TeamReminderResponse)
async def send_team_reminder(
    body: TeamReminderRequest,
    session: AsyncSession = Depends(get_db_session),
) -> TeamReminderResponse:
    result = await notify_team_members(
        session,
        target_members=body.target_members,
        title=body.title,
        content=body.content,
        event_type=body.event_type,
        ref_id=body.ref_id,
        strict=True,
        confirm_repeat=body.confirm_repeat,
    )
    return TeamReminderResponse(**result)
