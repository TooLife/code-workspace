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
from app.modules.members.models import MemberModel
from app.modules.members.service import MemberService, parse_member_im_handles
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
        labels = {
            "review": "请先配置版本审查 Webhook",
            "plan": "请先配置版本计划 Webhook",
            "team": "请先在「设置 → 通知配置」设置团队协作与部署提醒群机器人 Webhook",
        }
        raise ConflictError(labels.get(purpose, "请先配置对应通知 Webhook"))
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
    mention_user_ids: list[str] | None = None,
    mention_mobiles: list[str] | None = None,
    mention_feishu_open_ids: list[tuple[str, str]] | None = None,
    mention_fallback_names: list[str] | None = None,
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
        has_mentions = bool(
            mention_user_ids
            or mention_mobiles
            or mention_feishu_open_ids
            or mention_fallback_names
        )
        if has_mentions:
            result = await deliver(
                channel.platform,
                channel.webhook,
                decrypt_secret(channel.secret),
                content,
                mention_user_ids=mention_user_ids,
                mention_mobiles=mention_mobiles,
                mention_feishu_open_ids=mention_feishu_open_ids,
                mention_fallback_names=mention_fallback_names,
            )
        else:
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
    if purpose not in {"review", "plan", "team"}:
        raise AppError("功能无效")
    channel = await session.scalar(
        select(NotificationChannelModel)
        .where(NotificationChannelModel.purpose == purpose)
        .order_by(NotificationChannelModel.updated_at.desc())
    )
    if channel is None or not channel.webhook:
        raise AppError("请先保存 Webhook")
    purpose_labels = {
        "review": "版本审查",
        "plan": "版本计划",
        "team": "团队协作与部署提醒",
    }
    content = f"Code Workspace：{purpose_labels[purpose]}通知测试，请忽略。"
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


async def notify_team_members(
    session: AsyncSession,
    *,
    target_members: list[str],
    title: str = "",
    content: str,
    event_type: str = "team_remind",
    ref_id: str | None = None,
    strict: bool = False,
    confirm_repeat: bool = False,
) -> dict:
    channel = await session.scalar(
        select(NotificationChannelModel)
        .where(NotificationChannelModel.purpose == "team")
        .order_by(NotificationChannelModel.updated_at.desc())
    )
    if channel is None or not channel.webhook:
        if strict:
            raise ConflictError("请先在「设置 → 通知配置」设置团队协作与部署提醒群机器人 Webhook")
        return {
            "state": "skipped",
            "message": "未配置团队协作群机器人，已跳过群通知",
            "platform": "",
            "mentioned_members": [],
            "missing_im_handles": [],
        }

    member_svc = MemberService(session)
    resolved_slugs: list[str] = []
    seen_slugs: set[str] = set()
    for raw in target_members:
        text = str(raw or "").strip()
        if not text:
            continue
        slug = await member_svc.resolve_member_slug(text)
        if slug and slug != "__unowned__" and slug not in seen_slugs:
            seen_slugs.add(slug)
            resolved_slugs.append(slug)
    # 若未显式传 target_members，但正文中写了 @显示名称 / @别名 / @成员ID，底层自动解析为成员 ID 触发原生 @
    if not resolved_slugs:
        for slug in await member_svc.extract_mentioned_member_slugs(f"{title}\n{content}"):
            if slug not in seen_slugs:
                seen_slugs.add(slug)
                resolved_slugs.append(slug)

    member_rows: dict[str, MemberModel] = {}
    if resolved_slugs:
        rows = (
            await session.scalars(select(MemberModel).where(MemberModel.slug.in_(resolved_slugs)))
        ).all()
        member_rows = {row.slug: row for row in rows}

    wecom_user_ids: list[str] = []
    wecom_mobiles: list[str] = []
    feishu_open_ids: list[tuple[str, str]] = []
    fallback_names: list[str] = []
    missing_im_handles: list[str] = []

    for slug in resolved_slugs:
        row = member_rows.get(slug)
        display = (row.display_name if row and row.display_name else slug).strip()
        handles = parse_member_im_handles(row.im_handles_json if row else None)
        if channel.platform == "wecom":
            if handles.wecom_userid:
                wecom_user_ids.append(handles.wecom_userid)
            elif handles.mobile:
                wecom_mobiles.append(handles.mobile)
            else:
                missing_im_handles.append(slug)
                fallback_names.append(display)
        else:
            if handles.feishu_open_id:
                feishu_open_ids.append((handles.feishu_open_id, display))
            else:
                missing_im_handles.append(slug)
                fallback_names.append(display)

    body_lines = [line for line in [title.strip(), content.strip()] if line]
    rendered_content = "\n".join(body_lines)
    digest_seed = json.dumps(
        {
            "event_type": event_type,
            "ref_id": ref_id or "",
            "members": resolved_slugs,
            "content": rendered_content,
            "channel": channel.webhook,
        },
        ensure_ascii=False,
        sort_keys=True,
    )
    digest = hashlib.sha256(digest_seed.encode()).hexdigest()
    if strict:
        previous = await _latest_delivery_state(session, digest, "team")
        _assert_not_duplicate(previous, confirm_repeat=confirm_repeat)
    else:
        digest = hashlib.sha256(f"{digest}:{uuid.uuid4().hex}".encode()).hexdigest()

    result = await _record_and_deliver(
        session,
        channel=channel,
        release_id=None,
        purpose="team",
        digest=digest,
        content=rendered_content,
        mention_user_ids=wecom_user_ids,
        mention_mobiles=wecom_mobiles,
        mention_feishu_open_ids=feishu_open_ids,
        mention_fallback_names=fallback_names,
    )
    return {
        "state": result["state"],
        "message": result["message"],
        "platform": channel.platform,
        "mentioned_members": resolved_slugs,
        "missing_im_handles": missing_im_handles,
    }


async def deliver(
    platform: str,
    webhook: str,
    secret: str,
    content: str,
    *,
    mention_user_ids: list[str] | None = None,
    mention_mobiles: list[str] | None = None,
    mention_feishu_open_ids: list[tuple[str, str]] | None = None,
    mention_fallback_names: list[str] | None = None,
) -> dict[str, str]:
    timestamp = str(int(utcnow().timestamp()))
    fallback_prefix = " ".join(
        f"@{name}" for name in (mention_fallback_names or []) if name.strip()
    )
    if platform == "wecom":
        final_text = f"{fallback_prefix}\n{content}".strip() if fallback_prefix else content
        text_body: dict = {"content": final_text}
        if mention_user_ids:
            text_body["mentioned_list"] = mention_user_ids
        if mention_mobiles:
            text_body["mentioned_mobile_list"] = mention_mobiles
        payload: dict = {"msgtype": "text", "text": text_body}
    else:
        feishu_tags = " ".join(
            f'<at user_id="{open_id}">{name}</at>'
            for open_id, name in (mention_feishu_open_ids or [])
            if open_id.strip()
        )
        prefix = " ".join(part for part in [feishu_tags, fallback_prefix] if part)
        final_text = f"{prefix}\n{content}".strip() if prefix else content
        payload = {"msg_type": "text", "content": {"text": final_text}}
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
