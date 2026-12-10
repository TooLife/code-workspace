from __future__ import annotations

from fastapi import APIRouter, Depends

from app.api.deps import notification_service
from app.modules.archive.guard import reject_archived_mutation
from app.modules.notifications.delivery import send_notification_test
from app.modules.notifications.schemas import (
    NotificationChannelResponse,
    ReplaceNotificationsRequest,
)
from app.modules.notifications.service import NotificationService

router = APIRouter(
    prefix="/notifications",
    tags=["notifications"],
    dependencies=[Depends(reject_archived_mutation)],
)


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
    service: NotificationService = Depends(notification_service),
) -> dict[str, str]:
    return await send_notification_test(service.session, purpose)
