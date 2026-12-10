from __future__ import annotations

from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.crypto import encrypt_secret
from app.core.exceptions import AppError
from app.infra.db.base import utcnow
from app.modules.notifications.models import NotificationChannelModel
from app.modules.notifications.schemas import NotificationChannelInput, ReplaceNotificationsRequest


def _valid_webhook(channel: NotificationChannelInput) -> None:
    webhook = channel.webhook
    if not webhook.startswith("https://") or " " in webhook:
        raise AppError("Webhook 地址无效", code="WEBHOOK_INVALID")
    if channel.platform == "wecom" and "qyapi.weixin.qq.com/cgi-bin/webhook/send" not in webhook:
        raise AppError("请填写企业微信官方群机器人地址", code="WEBHOOK_INVALID")
    if channel.platform == "feishu" and "open.feishu.cn/open-apis/bot/v2/hook/" not in webhook:
        raise AppError("请填写飞书官方群机器人地址", code="WEBHOOK_INVALID")


class NotificationService:
    def __init__(self, session: AsyncSession) -> None:
        self.session = session

    async def list_channels(self) -> list[NotificationChannelModel]:
        rows = (
            await self.session.scalars(
                select(NotificationChannelModel).order_by(NotificationChannelModel.platform)
            )
        ).all()
        return list(rows)

    async def replace_channels(
        self, body: ReplaceNotificationsRequest
    ) -> list[NotificationChannelModel]:
        for channel in body.channels:
            _valid_webhook(channel)
        if not body.channels:
            await self.session.execute(delete(NotificationChannelModel))
        now = utcnow()
        for channel in body.channels:
            current = await self.session.scalar(
                select(NotificationChannelModel)
                .where(NotificationChannelModel.purpose == channel.purpose)
                .order_by(NotificationChannelModel.updated_at.desc())
            )
            secret = encrypt_secret(channel.secret) if channel.secret else ""
            if current and not secret and current.webhook == channel.webhook:
                secret = encrypt_secret(current.secret) if current.secret else ""
            await self.session.execute(
                delete(NotificationChannelModel).where(
                    NotificationChannelModel.purpose == channel.purpose
                )
            )
            self.session.add(
                NotificationChannelModel(
                    platform=channel.platform,
                    purpose=channel.purpose,
                    webhook=channel.webhook,
                    secret=secret,
                    updated_at=now,
                )
            )
        await self.session.commit()
        return await self.list_channels()

    async def delete_purpose(self, purpose: str) -> list[NotificationChannelModel]:
        if purpose not in {"plan", "review"}:
            raise AppError("功能无效")
        await self.session.execute(
            delete(NotificationChannelModel).where(NotificationChannelModel.purpose == purpose)
        )
        await self.session.commit()
        return await self.list_channels()
