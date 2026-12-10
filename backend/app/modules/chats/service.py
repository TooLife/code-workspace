from __future__ import annotations

import json
import uuid
from typing import Any

from sqlalchemy import desc, func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.core.exceptions import NotFoundError
from app.infra.db.base import utcnow
from app.modules.chats.models import ChatActionCardModel, ChatMessageModel, ChatSessionModel
from app.modules.chats.schemas import (
    ChatActionCardResponse,
    ChatMessageResponse,
    ChatSessionDetailResponse,
    ChatSessionSummaryResponse,
    CreateChatMessageRequest,
    CreateChatSessionRequest,
    UpdateActionCardRequest,
    UpdateChatMessageRequest,
    UpdateChatSessionRequest,
)


def _loads(raw: str, fallback: Any) -> Any:
    if not raw:
        return fallback
    try:
        return json.loads(raw)
    except ValueError:
        return fallback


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
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


def present_session_summary(row: ChatSessionModel) -> ChatSessionSummaryResponse:
    return ChatSessionSummaryResponse(
        id=row.id,
        title=row.title,
        pinned=row.pinned,
        last_message_at=row.last_message_at,
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


def present_session_detail(row: ChatSessionModel) -> ChatSessionDetailResponse:
    return ChatSessionDetailResponse(
        id=row.id,
        title=row.title,
        pinned=row.pinned,
        last_message_at=row.last_message_at,
        created_at=row.created_at,
        updated_at=row.updated_at,
        messages=[present_message(message) for message in row.messages],
    )


class ChatService:
    def __init__(self, session: AsyncSession) -> None:
        self.session = session

    async def list_sessions(
        self, page: int, page_size: int, query: str | None = None
    ) -> tuple[list[ChatSessionModel], int]:
        stmt = select(ChatSessionModel)
        count_stmt = select(func.count(ChatSessionModel.id))
        keyword = (query or "").strip()
        if keyword:
            pattern = f"%{keyword.lower()}%"
            cond = func.lower(ChatSessionModel.title).like(pattern)
            stmt = stmt.where(cond)
            count_stmt = count_stmt.where(cond)
        order_time = func.coalesce(ChatSessionModel.last_message_at, ChatSessionModel.created_at)
        stmt = (
            stmt.order_by(desc(ChatSessionModel.pinned), desc(order_time))
            .offset((page - 1) * page_size)
            .limit(page_size)
        )
        rows = list((await self.session.execute(stmt)).scalars().all())
        total = int((await self.session.execute(count_stmt)).scalar_one())
        return rows, total

    async def create_session(self, body: CreateChatSessionRequest) -> ChatSessionModel:
        row = ChatSessionModel(title=body.title.strip() or "新对话")
        self.session.add(row)
        await self.session.commit()
        await self.session.refresh(row)
        return row

    async def get_session(self, session_id: uuid.UUID) -> ChatSessionModel:
        stmt = (
            select(ChatSessionModel)
            .where(ChatSessionModel.id == session_id)
            .options(
                selectinload(ChatSessionModel.messages).selectinload(ChatMessageModel.action_cards)
            )
        )
        row = (await self.session.execute(stmt)).scalar_one_or_none()
        if row is None:
            raise NotFoundError("对话会话不存在", code="CHAT_SESSION_NOT_FOUND")
        return row

    async def update_session(
        self, session_id: uuid.UUID, body: UpdateChatSessionRequest
    ) -> ChatSessionModel:
        row = await self.session.get(ChatSessionModel, session_id)
        if row is None:
            raise NotFoundError("对话会话不存在", code="CHAT_SESSION_NOT_FOUND")
        if body.title is not None:
            row.title = body.title.strip() or "新对话"
        if body.pinned is not None:
            row.pinned = body.pinned
        row.updated_at = utcnow()
        await self.session.commit()
        await self.session.refresh(row)
        return row

    async def delete_session(self, session_id: uuid.UUID) -> None:
        row = await self.session.get(ChatSessionModel, session_id)
        if row is None:
            raise NotFoundError("对话会话不存在", code="CHAT_SESSION_NOT_FOUND")
        await self.session.delete(row)
        await self.session.commit()

    async def add_message(
        self, session_id: uuid.UUID, body: CreateChatMessageRequest
    ) -> ChatMessageModel:
        chat = await self.session.get(ChatSessionModel, session_id)
        if chat is None:
            raise NotFoundError("对话会话不存在", code="CHAT_SESSION_NOT_FOUND")
        max_seq = (
            await self.session.execute(
                select(func.coalesce(func.max(ChatMessageModel.seq), 0)).where(
                    ChatMessageModel.session_id == session_id
                )
            )
        ).scalar_one()
        now = utcnow()
        message = ChatMessageModel(
            session_id=session_id,
            seq=int(max_seq) + 1,
            role=body.role,
            content_md=body.content_md,
            mentions_json=json.dumps([item.model_dump() for item in body.mentions], ensure_ascii=False),
            steps_json=json.dumps([item.model_dump() for item in body.steps], ensure_ascii=False),
            status=body.status,
            error_message=body.error_message,
        )
        self.session.add(message)
        await self.session.flush()
        for card in body.action_cards:
            self.session.add(
                ChatActionCardModel(
                    session_id=session_id,
                    message_id=message.id,
                    intent=card.intent,
                    title=card.title,
                    status="pending",
                    payload_json=json.dumps(card.payload, ensure_ascii=False),
                    preview_json=json.dumps(card.preview, ensure_ascii=False),
                    result_json="{}",
                    error_message="",
                )
            )
        chat.last_message_at = now
        chat.updated_at = now
        await self.session.commit()
        return await self._load_message(message.id)

    async def update_message(
        self, session_id: uuid.UUID, message_id: uuid.UUID, body: UpdateChatMessageRequest
    ) -> ChatMessageModel:
        message = await self._load_message(message_id)
        if message.session_id != session_id:
            raise NotFoundError("对话消息不存在", code="CHAT_MESSAGE_NOT_FOUND")
        if body.content_md is not None:
            message.content_md = body.content_md
        if body.steps is not None:
            message.steps_json = json.dumps(
                [item.model_dump() for item in body.steps], ensure_ascii=False
            )
        if body.status is not None:
            message.status = body.status
        if body.error_message is not None:
            message.error_message = body.error_message
        if body.action_cards is not None:
            for card in body.action_cards:
                self.session.add(
                    ChatActionCardModel(
                        session_id=session_id,
                        message_id=message.id,
                        intent=card.intent,
                        title=card.title,
                        status="pending",
                        payload_json=json.dumps(card.payload, ensure_ascii=False),
                        preview_json=json.dumps(card.preview, ensure_ascii=False),
                        result_json="{}",
                        error_message="",
                    )
                )
        message.updated_at = utcnow()
        chat = await self.session.get(ChatSessionModel, session_id)
        if chat is not None:
            chat.last_message_at = message.updated_at
            chat.updated_at = message.updated_at
        await self.session.commit()
        return await self._load_message(message.id)

    async def get_action_card(self, card_id: uuid.UUID) -> ChatActionCardModel:
        card = await self.session.get(ChatActionCardModel, card_id)
        if card is None:
            raise NotFoundError("动作卡片不存在", code="ACTION_CARD_NOT_FOUND")
        return card

    async def update_action_card(
        self, card_id: uuid.UUID, body: UpdateActionCardRequest
    ) -> ChatActionCardModel:
        card = await self.get_action_card(card_id)
        if body.status is not None:
            card.status = body.status
        if body.title is not None:
            card.title = body.title.strip() or card.title
        if body.payload is not None:
            card.payload_json = json.dumps(body.payload, ensure_ascii=False)
        if body.preview is not None:
            card.preview_json = json.dumps(body.preview, ensure_ascii=False)
        if body.result is not None:
            card.result_json = json.dumps(body.result, ensure_ascii=False)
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
            .options(selectinload(ChatMessageModel.action_cards))
        )
        row = (await self.session.execute(stmt)).scalar_one_or_none()
        if row is None:
            raise NotFoundError("对话消息不存在", code="CHAT_MESSAGE_NOT_FOUND")
        return row
