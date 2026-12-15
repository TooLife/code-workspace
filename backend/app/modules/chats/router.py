from __future__ import annotations

import uuid

from fastapi import APIRouter, Depends, Query, Response

from app.api.deps import chat_service
from app.core.exceptions import LocalExecutionRequired
from app.modules.chats.schemas import (
    ChatActionCardResponse,
    ChatMessageResponse,
    ChatMessageSearchResponse,
    ChatSessionDetailResponse,
    ChatSessionSummaryResponse,
    CreateChatMessageRequest,
    CreateChatSessionRequest,
    PaginatedChatSessionsResponse,
    UpdateActionCardRequest,
    UpdateChatSessionRequest,
)
from app.modules.chats.service import (
    ChatService,
    present_action_card,
    present_message,
    present_session_detail,
    present_session_summary,
)

router = APIRouter(prefix="/chats", tags=["chats"])


@router.get("", response_model=PaginatedChatSessionsResponse)
async def list_sessions(
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=30, ge=1, le=100),
    q: str | None = Query(default=None, max_length=200),
    service: ChatService = Depends(chat_service),
) -> PaginatedChatSessionsResponse:
    rows, total = await service.list_sessions(page, page_size, query=q)
    return PaginatedChatSessionsResponse(
        items=[present_session_summary(row) for row in rows],
        total=total,
        page=page,
        page_size=page_size,
    )


@router.post("", response_model=ChatSessionSummaryResponse, status_code=201)
async def create_session(
    body: CreateChatSessionRequest,
    service: ChatService = Depends(chat_service),
) -> ChatSessionSummaryResponse:
    row = await service.create_session(body)
    return present_session_summary(row)


@router.get("/messages/search", response_model=ChatMessageSearchResponse)
async def search_messages(
    q: str = Query(min_length=1, max_length=200),
    session_id: uuid.UUID | None = Query(default=None),
    limit: int = Query(default=12, ge=1, le=50),
    service: ChatService = Depends(chat_service),
) -> ChatMessageSearchResponse:
    items, total = await service.search_messages(q, session_id=session_id, limit=limit)
    return ChatMessageSearchResponse(query=q.strip(), items=items, total=total)


@router.get("/actions/{card_id}", response_model=ChatActionCardResponse)
async def get_action_card(
    card_id: uuid.UUID,
    service: ChatService = Depends(chat_service),
) -> ChatActionCardResponse:
    return present_action_card(await service.get_action_card(card_id))


@router.patch("/actions/{card_id}", response_model=ChatActionCardResponse)
async def update_action_card(
    card_id: uuid.UUID,
    body: UpdateActionCardRequest,
    service: ChatService = Depends(chat_service),
) -> ChatActionCardResponse:
    return present_action_card(await service.update_action_card(card_id, body))


@router.get("/{session_id}", response_model=ChatSessionDetailResponse)
async def get_session(
    session_id: uuid.UUID,
    service: ChatService = Depends(chat_service),
) -> ChatSessionDetailResponse:
    return present_session_detail(await service.get_session(session_id))


@router.patch("/{session_id}", response_model=ChatSessionSummaryResponse)
async def update_session(
    session_id: uuid.UUID,
    body: UpdateChatSessionRequest,
    service: ChatService = Depends(chat_service),
) -> ChatSessionSummaryResponse:
    return present_session_summary(await service.update_session(session_id, body))


@router.delete("/{session_id}", status_code=204)
async def delete_session(
    session_id: uuid.UUID,
    service: ChatService = Depends(chat_service),
) -> Response:
    await service.delete_session(session_id)
    return Response(status_code=204)


@router.post("/{session_id}/messages", response_model=ChatMessageResponse, status_code=201)
async def add_message(
    session_id: uuid.UUID,
    body: CreateChatMessageRequest,
    service: ChatService = Depends(chat_service),
) -> ChatMessageResponse:
    return present_message(await service.add_message(session_id, body))


@router.post("/{session_id}/turns")
async def run_agent_turn(session_id: uuid.UUID) -> None:
    _ = session_id
    raise LocalExecutionRequired("AI 对话推理与本机执行由客户端完成")
