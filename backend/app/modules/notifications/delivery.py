from __future__ import annotations

import hashlib
import hmac
import json
import uuid
from base64 import b64encode

import httpx
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.crypto import decrypt_secret
from app.core.exceptions import AppError, ConflictError
from app.infra.db.base import utcnow
from app.modules.notifications.models import NotificationChannelModel, NotificationDeliveryModel
from app.modules.releases.push_plan import push_plan
from app.modules.releases.push_plan_text import render_push_plan
from app.modules.reviews.models import ReviewModel

SEND_TIMEOUT = 15


def fingerprint(release_id: uuid.UUID, content: str, channel: NotificationChannelModel) -> str:
    payload = {
        "id": str(release_id),
        "content": content,
        "channel": {
            "platform": channel.platform,
            "webhook": channel.webhook,
            "secret": decrypt_secret(channel.secret),
        },
    }
    return hashlib.sha256(
        json.dumps(payload, ensure_ascii=False, sort_keys=True).encode()
    ).hexdigest()


async def purpose_channel(session: AsyncSession, purpose: str) -> NotificationChannelModel:
    row = await session.scalar(
        select(NotificationChannelModel)
        .where(NotificationChannelModel.purpose == purpose)
        .order_by(NotificationChannelModel.updated_at.desc())
    )
    if row is None or not row.webhook:
        raise ConflictError(
            "请先配置版本审查 Webhook" if purpose == "review" else "请先配置版本计划 Webhook"
        )
    return row


async def _latest_delivery_state(
    session: AsyncSession, digest: str, purpose: str
) -> str | None:
    return await session.scalar(
        select(NotificationDeliveryModel.state)
        .where(
            NotificationDeliveryModel.fingerprint == digest,
            NotificationDeliveryModel.purpose == purpose,
        )
        .order_by(NotificationDeliveryModel.created_at.desc())
    )


def _assert_not_duplicate(previous: str | None, *, confirm_repeat: bool) -> None:
    if previous == "pending":
        raise ConflictError("上次发送仍在处理中或中断，不能重复发送，请先核对群消息")
    if previous and previous != "failed" and not confirm_repeat:
        raise ConflictError("已发送或结果未知，请确认重复发送")


async def _record_and_deliver(
    session: AsyncSession,
    *,
    channel: NotificationChannelModel,
    release_id: uuid.UUID | None,
    purpose: str,
    digest: str,
    content: str,
    delivery_id: uuid.UUID | None = None,
) -> dict[str, str]:
    delivery = NotificationDeliveryModel(
        **(dict(id=delivery_id) if delivery_id is not None else {}),
        release_id=release_id,
        purpose=purpose,
        fingerprint=digest,
        content=content,
        state="pending",
        message="正在发送",
        created_at=utcnow(),
    )
    session.add(delivery)
    await session.commit()
    try:
        result = await deliver(
            channel.platform, channel.webhook, decrypt_secret(channel.secret), content
        )
    except Exception:
        delivery.state = "unknown"
        delivery.message = "发送过程异常，请先核对群消息，不要直接重复发送"
        await session.commit()
        raise
    delivery.state = result["state"]
    delivery.message = result["message"]
    await session.commit()
    return result


async def preview_push_plan_notification(session: AsyncSession, release_id: uuid.UUID) -> dict:
    channel = await purpose_channel(session, "plan")
    content = render_push_plan(await push_plan(session, release_id))
    token = fingerprint(release_id, content, channel)
    previous = await _latest_delivery_state(session, token, "plan")
    return {
        "content": content,
        "token": token,
        "previous": previous,
        "platform": channel.platform,
    }


async def notify_push_plan(
    session: AsyncSession,
    release_id: uuid.UUID,
    *,
    token: str,
    content: str,
    confirm_repeat: bool,
) -> dict[str, str]:
    if not content.strip():
        raise ConflictError("推送计划为空，请先生成或填写")
    channel = await purpose_channel(session, "plan")
    expected_content = render_push_plan(await push_plan(session, release_id))
    expected_token = fingerprint(release_id, expected_content, channel)
    if token != expected_token and content != expected_content:
        raise ConflictError("推送计划已变化，请重新预览")
    sent_fingerprint = (
        expected_token if content == expected_content else fingerprint(release_id, content, channel)
    )
    previous = await _latest_delivery_state(session, sent_fingerprint, "plan")
    _assert_not_duplicate(previous, confirm_repeat=confirm_repeat)
    return await _record_and_deliver(
        session,
        channel=channel,
        release_id=release_id,
        purpose="plan",
        digest=sent_fingerprint,
        content=content,
    )


async def preview_review_notification(session: AsyncSession, release_id: uuid.UUID) -> dict:
    channel = await purpose_channel(session, "review")
    review = await session.scalar(
        select(ReviewModel)
        .where(ReviewModel.release_id == release_id)
        .order_by(ReviewModel.created_at.desc())
    )
    if review is None or not review.summary.strip():
        raise ConflictError("请先完成版本审查")
    content = review.summary
    token = fingerprint(release_id, content, channel)
    previous = await _latest_delivery_state(session, token, "review")
    return {
        "content": content,
        "token": token,
        "previous": previous,
        "platform": channel.platform,
        "stale": False,
    }


async def notify_review(
    session: AsyncSession,
    release_id: uuid.UUID,
    *,
    token: str,
    confirm_repeat: bool,
    confirm_stale: bool = False,
) -> dict[str, str]:
    _ = confirm_stale
    channel = await purpose_channel(session, "review")
    review = await session.scalar(
        select(ReviewModel)
        .where(ReviewModel.release_id == release_id)
        .order_by(ReviewModel.created_at.desc())
    )
    if review is None or not review.summary.strip():
        raise ConflictError("请先完成版本审查")
    content = review.summary
    sent_fingerprint = fingerprint(release_id, content, channel)
    if token != sent_fingerprint:
        raise ConflictError("报告或配置变化，请重新预览")
    previous = await _latest_delivery_state(session, sent_fingerprint, "review")
    _assert_not_duplicate(previous, confirm_repeat=confirm_repeat)
    return await _record_and_deliver(
        session,
        channel=channel,
        release_id=release_id,
        purpose="review",
        digest=sent_fingerprint,
        content=content,
    )


async def list_push_plan_deliveries(
    session: AsyncSession, release_id: uuid.UUID, purpose: str = "plan"
) -> list[NotificationDeliveryModel]:
    rows = (
        await session.scalars(
            select(NotificationDeliveryModel)
            .where(
                NotificationDeliveryModel.release_id == release_id,
                NotificationDeliveryModel.purpose == purpose,
            )
            .order_by(NotificationDeliveryModel.created_at.desc())
        )
    ).all()
    return list(rows)


async def send_notification_test(session: AsyncSession, purpose: str) -> dict[str, str]:
    if purpose not in {"review", "plan"}:
        raise AppError("功能无效")
    channel = await session.scalar(
        select(NotificationChannelModel)
        .where(NotificationChannelModel.purpose == purpose)
        .order_by(NotificationChannelModel.updated_at.desc())
    )
    if channel is None or not channel.webhook:
        raise AppError("请先保存 Webhook")
    content = (
        "Code Workspace："
        + ("版本审查" if purpose == "review" else "版本计划")
        + "通知测试，请忽略。"
    )
    delivery_id = uuid.uuid4()
    return await _record_and_deliver(
        session,
        channel=channel,
        release_id=None,
        purpose=purpose,
        digest="test-" + delivery_id.hex,
        content=content,
        delivery_id=delivery_id,
    )


async def deliver(platform: str, webhook: str, secret: str, content: str) -> dict[str, str]:
    timestamp = str(int(utcnow().timestamp()))
    if platform == "wecom":
        payload: dict = {"msgtype": "text", "text": {"content": content}}
    else:
        payload = {"msg_type": "text", "content": {"text": content}}
        if secret:
            digest = hmac.new(f"{timestamp}\n{secret}".encode(), b"", hashlib.sha256).digest()
            payload["timestamp"] = timestamp
            payload["sign"] = b64encode(digest).decode()
    try:
        async with httpx.AsyncClient(timeout=SEND_TIMEOUT, follow_redirects=False) as client:
            response = await client.post(webhook, json=payload)
    except httpx.HTTPError:
        return {"state": "unknown", "message": "发送结果未知，请先查看群消息，不要直接重复发送"}
    if response.status_code != 200:
        return {"state": "failed", "message": f"平台返回 HTTP {response.status_code}"}
    try:
        result = response.json()
    except ValueError:
        return {"state": "unknown", "message": "平台响应格式异常，请先核对群消息"}
    if not isinstance(result, dict):
        return {"state": "unknown", "message": "平台响应格式异常，请先核对群消息"}
    code = (
        result.get("errcode")
        if platform == "wecom"
        else result.get("code", result.get("StatusCode"))
    )
    if code == 0:
        return {"state": "sent", "message": "平台已接收"}
    return {"state": "failed", "message": "平台未确认成功，请检查机器人安全配置"}
