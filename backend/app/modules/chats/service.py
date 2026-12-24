from __future__ import annotations

import hashlib
import json
import uuid
from datetime import timedelta
from typing import Any

from sqlalchemy import delete, desc, func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import defer, selectinload

from app.core.exceptions import AppError, ConflictError, NotFoundError
from app.infra.db.base import utcnow
from app.modules.chats.image_utils import (
    MAX_ATTACHMENTS_PER_MESSAGE,
    inspect_image_bytes,
    sanitize_filename,
)
from app.modules.chats.models import (
    ChatActionCardModel,
    ChatAttachmentModel,
    ChatMessageModel,
    ChatSessionModel,
)
from app.modules.chats.schemas import (
    ChatActionCardResponse,
    ChatAttachmentResponse,
    ChatMessageResponse,
    ChatMessageSearchHit,
    ChatSessionDetailResponse,
    ChatSessionSummaryResponse,
    CreateChatMessageRequest,
    CreateChatSessionRequest,
    UpdateActionCardRequest,
    UpdateChatAttachmentRequest,
    UpdateChatSessionRequest,
)

_TERMINAL_CARD_STATUSES = frozenset({"succeeded", "cancelled"})
# 未绑定消息的草稿图片超过 24 小时后由上传路径惰性清理，避免表无限增长
_ORPHAN_ATTACHMENT_TTL_HOURS = 24


def _loads(raw: str, fallback: Any) -> Any:
    if not raw:
        return fallback
    try:
        parsed = json.loads(raw)
    except ValueError:
        return fallback
    return parsed if isinstance(parsed, type(fallback)) else fallback


def _dumps(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False)


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def present_action_card(row: ChatActionCardModel) -> ChatActionCardResponse:
    return ChatActionCardResponse(
        id=row.id,
        session_id=row.session_id,
        message_id=row.message_id,
        intent=row.intent,
        title=row.title,
        status=row.status,
        payload=_loads(row.payload_json, {}),
        preview=_loads(row.preview_json, {}),
        result=_loads(row.result_json, {}),
        error_message=row.error_message,
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


def present_attachment(row: ChatAttachmentModel) -> ChatAttachmentResponse:
    return ChatAttachmentResponse(
        id=row.id,
        session_id=row.session_id,
        message_id=row.message_id,
        filename=row.filename,
        mime_type=row.mime_type,
        size_bytes=int(row.size_bytes),
        width=int(row.width or 0),
        height=int(row.height or 0),
        vision_summary=row.vision_summary or "",
        vision_model=row.vision_model or "",
        vision_analyzed_at=row.vision_analyzed_at,
        url=f"/api/chats/attachments/{row.id}",
        created_at=row.created_at,
    )


def present_message(row: ChatMessageModel) -> ChatMessageResponse:
    return ChatMessageResponse(
        id=row.id,
        session_id=row.session_id,
        seq=row.seq,
        role=row.role,
        content_md=row.content_md,
        mentions=_loads(row.mentions_json, []),
        steps=_loads(row.steps_json, []),
        status=row.status,
        error_message=row.error_message,
        action_cards=[present_action_card(card) for card in row.action_cards],
        attachments=[present_attachment(att) for att in row.attachments],
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


def present_session_summary(row: ChatSessionModel) -> ChatSessionSummaryResponse:
    return ChatSessionSummaryResponse(
        id=row.id,
        owner=row.owner or "",
        title=row.title,
        pinned=row.pinned,
        last_message_at=row.last_message_at,
        summary_md=row.summary_md or "",
        summary_upto_seq=int(row.summary_upto_seq or 0),
        compacted_at=row.compacted_at,
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


def present_session_detail(row: ChatSessionModel) -> ChatSessionDetailResponse:
    return ChatSessionDetailResponse(
        id=row.id,
        owner=row.owner or "",
        title=row.title,
        pinned=row.pinned,
        last_message_at=row.last_message_at,
        summary_md=row.summary_md or "",
        summary_upto_seq=int(row.summary_upto_seq or 0),
        compacted_at=row.compacted_at,
        created_at=row.created_at,
        updated_at=row.updated_at,
        messages=[present_message(message) for message in row.messages],
    )


class ChatService:
    def __init__(self, session: AsyncSession) -> None:
        self.session = session

    async def list_sessions(
        self, page: int, page_size: int, query: str | None = None, *, owner: str = ""
    ) -> tuple[list[ChatSessionModel], int]:
        stmt = select(ChatSessionModel).where(ChatSessionModel.owner == owner)
        count_stmt = select(func.count(ChatSessionModel.id)).where(ChatSessionModel.owner == owner)
        keyword = (query or "").strip()
        if keyword:
            pattern = f"%{_escape_like(keyword.lower())}%"
            cond = func.lower(ChatSessionModel.title).like(pattern, escape="\\")
            stmt = stmt.where(cond)
            count_stmt = count_stmt.where(cond)
        order_time = func.coalesce(ChatSessionModel.last_message_at, ChatSessionModel.created_at)
        stmt = (
            stmt.order_by(
                desc(ChatSessionModel.pinned), desc(order_time), desc(ChatSessionModel.id)
            )
            .offset((page - 1) * page_size)
            .limit(page_size)
        )
        rows = list((await self.session.execute(stmt)).scalars().all())
        total = int((await self.session.execute(count_stmt)).scalar_one())
        return rows, total

    async def search_messages(
        self,
        query: str,
        session_id: uuid.UUID | None = None,
        limit: int = 12,
        *,
        owner: str = "",
    ) -> tuple[list[ChatMessageSearchHit], int]:
        keyword = (query or "").strip()
        if not keyword:
            return [], 0
        pattern = f"%{_escape_like(keyword.lower())}%"
        cond = func.lower(ChatMessageModel.content_md).like(pattern, escape="\\")
        base_filter = [cond, ChatSessionModel.owner == owner]
        if session_id is not None:
            base_filter.append(ChatMessageModel.session_id == session_id)

        count_stmt = (
            select(func.count(ChatMessageModel.id))
            .join(ChatSessionModel, ChatMessageModel.session_id == ChatSessionModel.id)
            .where(*base_filter)
        )
        total = int((await self.session.execute(count_stmt)).scalar_one())
        if total == 0:
            return [], 0

        stmt = (
            select(ChatMessageModel, ChatSessionModel.title)
            .join(ChatSessionModel, ChatMessageModel.session_id == ChatSessionModel.id)
            .where(*base_filter)
            .order_by(desc(ChatMessageModel.created_at), desc(ChatMessageModel.seq))
            .limit(max(1, min(50, limit)))
        )
        rows = (await self.session.execute(stmt)).all()
        low_kw = keyword.lower()
        hits: list[ChatMessageSearchHit] = []
        for msg, session_title in rows:
            content = (msg.content_md or "").strip()
            pos = content.lower().find(low_kw)
            if pos >= 0:
                start = max(0, pos - 90)
                end = min(len(content), pos + len(keyword) + 180)
                prefix = "…" if start > 0 else ""
                suffix = "…" if end < len(content) else ""
                snippet = prefix + content[start:end].replace("\n", " ") + suffix
            else:
                snippet = content[:260].replace("\n", " ")
            hits.append(
                ChatMessageSearchHit(
                    message_id=msg.id,
                    session_id=msg.session_id,
                    session_title=session_title or "新对话",
                    seq=msg.seq,
                    role=msg.role,
                    snippet=snippet,
                    created_at=msg.created_at,
                )
            )
        return hits, total

    async def create_session(
        self, body: CreateChatSessionRequest, *, owner: str = ""
    ) -> ChatSessionModel:
        row = ChatSessionModel(owner=owner, title=body.title.strip() or "新对话")
        self.session.add(row)
        await self.session.commit()
        await self.session.refresh(row)
        return row

    async def get_session(self, session_id: uuid.UUID, *, owner: str = "") -> ChatSessionModel:
        stmt = (
            select(ChatSessionModel)
            .where(ChatSessionModel.id == session_id, ChatSessionModel.owner == owner)
            .options(
                selectinload(ChatSessionModel.messages).selectinload(ChatMessageModel.action_cards),
                selectinload(ChatSessionModel.messages)
                .selectinload(ChatMessageModel.attachments)
                .defer(ChatAttachmentModel.data),
            )
        )
        row = (await self.session.execute(stmt)).scalar_one_or_none()
        if row is None:
            raise NotFoundError("对话会话不存在", code="CHAT_SESSION_NOT_FOUND")
        return row

    async def update_session(
        self, session_id: uuid.UUID, body: UpdateChatSessionRequest, *, owner: str = ""
    ) -> ChatSessionModel:
        row = (
            await self.session.execute(
                select(ChatSessionModel).where(
                    ChatSessionModel.id == session_id, ChatSessionModel.owner == owner
                )
            )
        ).scalar_one_or_none()
        if row is None:
            raise NotFoundError("对话会话不存在", code="CHAT_SESSION_NOT_FOUND")
        if body.title is not None:
            row.title = body.title.strip() or row.title
        if body.pinned is not None:
            row.pinned = body.pinned
        if body.summary_md is not None:
            cleaned_summary = body.summary_md.strip()
            row.summary_md = cleaned_summary
            if body.summary_upto_seq is not None:
                row.summary_upto_seq = body.summary_upto_seq
            elif not cleaned_summary:
                row.summary_upto_seq = 0
            row.compacted_at = utcnow() if cleaned_summary else None
        elif body.summary_upto_seq is not None:
            row.summary_upto_seq = body.summary_upto_seq
        row.updated_at = utcnow()
        await self.session.commit()
        await self.session.refresh(row)
        return row

    async def delete_session(self, session_id: uuid.UUID, *, owner: str = "") -> None:
        exists = await self.session.scalar(
            select(ChatSessionModel.id).where(
                ChatSessionModel.id == session_id, ChatSessionModel.owner == owner
            )
        )
        if exists is None:
            raise NotFoundError("对话会话不存在", code="CHAT_SESSION_NOT_FOUND")
        await self.session.execute(
            delete(ChatAttachmentModel).where(ChatAttachmentModel.session_id == session_id)
        )
        await self.session.execute(
            delete(ChatActionCardModel).where(ChatActionCardModel.session_id == session_id)
        )
        await self.session.execute(
            delete(ChatMessageModel).where(ChatMessageModel.session_id == session_id)
        )
        await self.session.execute(
            delete(ChatSessionModel).where(ChatSessionModel.id == session_id)
        )
        await self.session.commit()

    async def create_attachment(
        self,
        raw: bytes,
        filename: str | None = None,
        session_id: uuid.UUID | None = None,
        *,
        owner: str = "",
    ) -> ChatAttachmentModel:
        mime_type, width, height = inspect_image_bytes(raw)
        if session_id is not None:
            exists = await self.session.scalar(
                select(ChatSessionModel.id).where(
                    ChatSessionModel.id == session_id, ChatSessionModel.owner == owner
                )
            )
            if exists is None:
                raise NotFoundError("对话会话不存在", code="CHAT_SESSION_NOT_FOUND")

        cutoff = utcnow() - timedelta(hours=_ORPHAN_ATTACHMENT_TTL_HOURS)
        await self.session.execute(
            delete(ChatAttachmentModel).where(
                ChatAttachmentModel.message_id.is_(None),
                ChatAttachmentModel.created_at < cutoff,
            )
        )

        row = ChatAttachmentModel(
            owner=owner,
            session_id=session_id,
            message_id=None,
            filename=sanitize_filename(filename, mime_type),
            mime_type=mime_type,
            size_bytes=len(raw),
            width=width,
            height=height,
            sha256=hashlib.sha256(raw).hexdigest(),
            vision_summary="",
            vision_model="",
            vision_analyzed_at=None,
            data=raw,
        )
        self.session.add(row)
        await self.session.commit()
        await self.session.refresh(row)
        return row

    async def get_attachment(
        self, attachment_id: uuid.UUID, *, owner: str = ""
    ) -> ChatAttachmentModel:
        row = (
            await self.session.execute(
                select(ChatAttachmentModel).where(
                    ChatAttachmentModel.id == attachment_id, ChatAttachmentModel.owner == owner
                )
            )
        ).scalar_one_or_none()
        if row is None:
            raise NotFoundError("对话图片附件不存在", code="CHAT_ATTACHMENT_NOT_FOUND")
        return row

    async def update_attachment_vision(
        self, attachment_id: uuid.UUID, body: UpdateChatAttachmentRequest, *, owner: str = ""
    ) -> ChatAttachmentModel:
        stmt = (
            select(ChatAttachmentModel)
            .where(ChatAttachmentModel.id == attachment_id, ChatAttachmentModel.owner == owner)
            .options(defer(ChatAttachmentModel.data))
        )
        row = (await self.session.execute(stmt)).scalar_one_or_none()
        if row is None:
            raise NotFoundError("对话图片附件不存在", code="CHAT_ATTACHMENT_NOT_FOUND")
        summary = body.vision_summary.strip()
        if not summary:
            raise AppError("图片视觉解析内容不能为空", code="EMPTY_VISION_SUMMARY", status_code=400)
        now = utcnow()
        row.vision_summary = summary
        row.vision_model = body.vision_model.strip()
        row.vision_analyzed_at = now
        row.updated_at = now
        await self.session.commit()
        await self.session.refresh(row)
        return row

    async def delete_unbound_attachment(
        self, attachment_id: uuid.UUID, *, owner: str = ""
    ) -> None:
        stmt = (
            select(ChatAttachmentModel)
            .where(ChatAttachmentModel.id == attachment_id, ChatAttachmentModel.owner == owner)
            .options(defer(ChatAttachmentModel.data))
        )
        row = (await self.session.execute(stmt)).scalar_one_or_none()
        if row is None:
            raise NotFoundError("对话图片附件不存在", code="CHAT_ATTACHMENT_NOT_FOUND")
        if row.message_id is not None:
            raise ConflictError(
                "该图片已绑定至历史消息，不能单独删除",
                code="CHAT_ATTACHMENT_BOUND",
            )
        await self.session.delete(row)
        await self.session.commit()

    async def add_message(
        self, session_id: uuid.UUID, body: CreateChatMessageRequest, *, owner: str = ""
    ) -> ChatMessageModel:
        chat = (
            await self.session.execute(
                select(ChatSessionModel)
                .where(ChatSessionModel.id == session_id, ChatSessionModel.owner == owner)
                .with_for_update()
            )
        ).scalar_one_or_none()
        if chat is None:
            raise NotFoundError("对话会话不存在", code="CHAT_SESSION_NOT_FOUND")
        max_seq = (
            await self.session.execute(
                select(func.coalesce(func.max(ChatMessageModel.seq), 0)).where(
                    ChatMessageModel.session_id == session_id
                )
            )
        ).scalar_one()
        unique_attachment_ids = list(dict.fromkeys(body.attachment_ids))
        if len(unique_attachment_ids) > MAX_ATTACHMENTS_PER_MESSAGE:
            raise AppError(
                f"单条消息最多关联 {MAX_ATTACHMENTS_PER_MESSAGE} 张图片",
                code="TOO_MANY_ATTACHMENTS",
                status_code=400,
            )
        attachments_to_bind: list[ChatAttachmentModel] = []
        if unique_attachment_ids:
            att_stmt = (
                select(ChatAttachmentModel)
                .where(
                    ChatAttachmentModel.id.in_(unique_attachment_ids),
                    ChatAttachmentModel.owner == owner,
                )
                .options(defer(ChatAttachmentModel.data))
            )
            found = {row.id: row for row in (await self.session.execute(att_stmt)).scalars().all()}
            for att_id in unique_attachment_ids:
                row = found.get(att_id)
                if row is None:
                    raise NotFoundError("关联的图片附件不存在或已过期", code="CHAT_ATTACHMENT_NOT_FOUND")
                if row.message_id is not None:
                    raise ConflictError(
                        "图片附件已关联到其他消息，不能重复绑定",
                        code="CHAT_ATTACHMENT_ALREADY_BOUND",
                    )
                if row.session_id is not None and row.session_id != session_id:
                    raise ConflictError(
                        "图片附件归属于其他对话会话",
                        code="CHAT_ATTACHMENT_SESSION_MISMATCH",
                    )
                attachments_to_bind.append(row)

        now = utcnow()
        message = ChatMessageModel(
            session_id=session_id,
            seq=int(max_seq) + 1,
            role=body.role,
            content_md=body.content_md,
            mentions_json=_dumps([item.model_dump() for item in body.mentions]),
            steps_json=_dumps([item.model_dump() for item in body.steps]),
            status=body.status,
            error_message=body.error_message,
        )
        self.session.add(message)
        await self.session.flush()
        for idx, attachment in enumerate(attachments_to_bind):
            attachment.session_id = session_id
            attachment.message_id = message.id
            attachment.updated_at = now + timedelta(microseconds=idx)
        for idx, card in enumerate(body.action_cards):
            card_time = now + timedelta(microseconds=idx)
            self.session.add(
                ChatActionCardModel(
                    session_id=session_id,
                    message_id=message.id,
                    intent=card.intent,
                    title=card.title,
                    status="pending",
                    payload_json=_dumps(card.payload),
                    preview_json=_dumps(card.preview),
                    result_json="{}",
                    error_message="",
                    created_at=card_time,
                    updated_at=card_time,
                )
            )
        chat.last_message_at = now
        chat.updated_at = now
        await self.session.commit()
        return await self._load_message(message.id)

    async def get_action_card(
        self, card_id: uuid.UUID, *, owner: str = ""
    ) -> ChatActionCardModel:
        stmt = (
            select(ChatActionCardModel)
            .join(ChatSessionModel, ChatActionCardModel.session_id == ChatSessionModel.id)
            .where(ChatActionCardModel.id == card_id, ChatSessionModel.owner == owner)
        )
        card = (await self.session.execute(stmt)).scalar_one_or_none()
        if card is None:
            raise NotFoundError("动作卡片不存在", code="ACTION_CARD_NOT_FOUND")
        return card

    async def update_action_card(
        self, card_id: uuid.UUID, body: UpdateActionCardRequest, *, owner: str = ""
    ) -> ChatActionCardModel:
        card = await self.get_action_card(card_id, owner=owner)
        if (
            body.status is not None
            and card.status in _TERMINAL_CARD_STATUSES
            and body.status != card.status
        ):
            raise ConflictError(
                "该动作卡片已结束，不能再变更状态",
                code="ACTION_CARD_FINAL",
            )
        if body.status is not None:
            card.status = body.status
        if body.title is not None:
            card.title = body.title.strip() or card.title
        if body.payload is not None:
            card.payload_json = _dumps(body.payload)
        if body.preview is not None:
            card.preview_json = _dumps(body.preview)
        if body.result is not None:
            card.result_json = _dumps(body.result)
        if body.error_message is not None:
            card.error_message = body.error_message
        card.updated_at = utcnow()
        await self.session.commit()
        await self.session.refresh(card)
        return card

    async def _load_message(self, message_id: uuid.UUID) -> ChatMessageModel:
        stmt = (
            select(ChatMessageModel)
            .where(ChatMessageModel.id == message_id)
            .options(
                selectinload(ChatMessageModel.action_cards),
                selectinload(ChatMessageModel.attachments).defer(ChatAttachmentModel.data),
            )
        )
        row = (await self.session.execute(stmt)).scalar_one_or_none()
        if row is None:
            raise NotFoundError("对话消息不存在", code="CHAT_MESSAGE_NOT_FOUND")
        return row
