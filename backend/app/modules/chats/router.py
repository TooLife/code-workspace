from __future__ import annotations

import uuid

from fastapi import APIRouter, Depends, Query, Request, Response

from app.api.context import RequestContext, require_api_context
from app.api.deps import chat_service
from app.core.exceptions import LocalExecutionRequired
from app.modules.chats.image_utils import build_content_disposition
from app.modules.chats.schemas import (
    BackfillChatLinksResponse,
    ChatActionCardResponse,
    ChatAttachmentResponse,
    ChatLifecycleScope,
    ChatMessageResponse,
    ChatMessageSearchResponse,
    ChatSessionDetailResponse,
    ChatSessionLinkResponse,
    ChatSessionSummaryResponse,
    ChatTopicDetailResponse,
    ChatTopicListResponse,
    CreateChatMessageRequest,
    CreateChatSessionRequest,
    PaginatedChatSessionsResponse,
    SaveChatTopicDigestRequest,
    TopicEntityType,
    UpdateActionCardRequest,
    UpdateChatAttachmentRequest,
    UpdateChatSessionRequest,
    UpsertChatSessionLinkRequest,
)
from app.modules.chats.service import (
    ChatService,
    present_action_card,
    present_attachment,
    present_message,
    present_session_detail,
    present_session_link,
    present_session_summary,
)

router = APIRouter(prefix="/chats", tags=["chats"])


@router.get("", response_model=PaginatedChatSessionsResponse)
async def list_sessions(
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=30, ge=1, le=100),
    q: str | None = Query(default=None, max_length=200),
    entity_type: TopicEntityType | None = Query(default=None),
    entity_id: str | None = Query(default=None, max_length=120),
    unlinked: bool = Query(default=False),
    scope: ChatLifecycleScope = Query(default="all"),
    ctx: RequestContext = Depends(require_api_context),
    service: ChatService = Depends(chat_service),
) -> PaginatedChatSessionsResponse:
    items, total, active_count, settled_count = await service.list_sessions(
        page,
        page_size,
        query=q,
        entity_type=entity_type,
        entity_id=entity_id,
        unlinked=unlinked,
        scope=scope,
        owner=ctx.member,
    )
    return PaginatedChatSessionsResponse(
        items=items,
        total=total,
        active_count=active_count,
        settled_count=settled_count,
        page=page,
        page_size=page_size,
    )


@router.get("/topics", response_model=ChatTopicListResponse)
async def list_topics(
    entity_type: TopicEntityType | None = Query(default=None),
    scope: ChatLifecycleScope = Query(default="active"),
    ctx: RequestContext = Depends(require_api_context),
    service: ChatService = Depends(chat_service),
) -> ChatTopicListResponse:
    return await service.list_topics(entity_type=entity_type, scope=scope, owner=ctx.member)


@router.get("/topics/{entity_type}/{entity_id}", response_model=ChatTopicDetailResponse)
async def get_topic_detail(
    entity_type: TopicEntityType,
    entity_id: str,
    ctx: RequestContext = Depends(require_api_context),
    service: ChatService = Depends(chat_service),
) -> ChatTopicDetailResponse:
    return await service.get_topic_detail(entity_type, entity_id, owner=ctx.member)


@router.put("/topics/{entity_type}/{entity_id}/digest", response_model=ChatTopicDetailResponse)
async def save_topic_digest(
    entity_type: TopicEntityType,
    entity_id: str,
    body: SaveChatTopicDigestRequest,
    ctx: RequestContext = Depends(require_api_context),
    service: ChatService = Depends(chat_service),
) -> ChatTopicDetailResponse:
    await service.save_topic_digest(entity_type, entity_id, body, owner=ctx.member)
    return await service.get_topic_detail(entity_type, entity_id, owner=ctx.member)


@router.post("/links/backfill", response_model=BackfillChatLinksResponse)
async def backfill_session_links(
    ctx: RequestContext = Depends(require_api_context),
    service: ChatService = Depends(chat_service),
) -> BackfillChatLinksResponse:
    return await service.backfill_session_links(owner=ctx.member)


@router.post("", response_model=ChatSessionSummaryResponse, status_code=201)
async def create_session(
    body: CreateChatSessionRequest,
    ctx: RequestContext = Depends(require_api_context),
    service: ChatService = Depends(chat_service),
) -> ChatSessionSummaryResponse:
    row = await service.create_session(body, owner=ctx.member)
    return present_session_summary(row)


@router.get("/messages/search", response_model=ChatMessageSearchResponse)
async def search_messages(
    q: str = Query(min_length=1, max_length=200),
    session_id: uuid.UUID | None = Query(default=None),
    limit: int = Query(default=12, ge=1, le=50),
    ctx: RequestContext = Depends(require_api_context),
    service: ChatService = Depends(chat_service),
) -> ChatMessageSearchResponse:
    items, total = await service.search_messages(
        q, session_id=session_id, limit=limit, owner=ctx.member
    )
    return ChatMessageSearchResponse(query=q.strip(), items=items, total=total)


@router.post("/attachments", response_model=ChatAttachmentResponse, status_code=201)
async def upload_attachment(
    request: Request,
    filename: str | None = Query(default=None, max_length=255),
    session_id: uuid.UUID | None = Query(default=None),
    ctx: RequestContext = Depends(require_api_context),
    service: ChatService = Depends(chat_service),
) -> ChatAttachmentResponse:
    raw = await request.body()
    row = await service.create_attachment(
        raw, filename=filename, session_id=session_id, owner=ctx.member
    )
    return present_attachment(row)


@router.get("/attachments/{attachment_id}")
async def download_attachment(
    attachment_id: uuid.UUID,
    request: Request,
    ctx: RequestContext = Depends(require_api_context),
    service: ChatService = Depends(chat_service),
) -> Response:
    row = await service.get_attachment(attachment_id, owner=ctx.member)
    etag = f'"{row.sha256}"'
    headers = {
        "Cache-Control": "private, max-age=31536000, immutable",
        "ETag": etag,
        "X-Content-Type-Options": "nosniff",
        "Content-Disposition": build_content_disposition(row.filename),
    }
    if_none_match = (request.headers.get("if-none-match") or "").strip()
    if if_none_match == etag or if_none_match == f"W/{etag}":
        return Response(status_code=304, headers=headers)
    return Response(content=row.data, media_type=row.mime_type, headers=headers)


@router.patch("/attachments/{attachment_id}", response_model=ChatAttachmentResponse)
async def update_attachment_vision(
    attachment_id: uuid.UUID,
    body: UpdateChatAttachmentRequest,
    ctx: RequestContext = Depends(require_api_context),
    service: ChatService = Depends(chat_service),
) -> ChatAttachmentResponse:
    row = await service.update_attachment_vision(attachment_id, body, owner=ctx.member)
    return present_attachment(row)


@router.delete("/attachments/{attachment_id}", status_code=204)
async def delete_attachment(
    attachment_id: uuid.UUID,
    ctx: RequestContext = Depends(require_api_context),
    service: ChatService = Depends(chat_service),
) -> Response:
    await service.delete_unbound_attachment(attachment_id, owner=ctx.member)
    return Response(status_code=204)


@router.get("/actions/{card_id}", response_model=ChatActionCardResponse)
async def get_action_card(
    card_id: uuid.UUID,
    ctx: RequestContext = Depends(require_api_context),
    service: ChatService = Depends(chat_service),
) -> ChatActionCardResponse:
    return present_action_card(await service.get_action_card(card_id, owner=ctx.member))


@router.patch("/actions/{card_id}", response_model=ChatActionCardResponse)
async def update_action_card(
    card_id: uuid.UUID,
    body: UpdateActionCardRequest,
    ctx: RequestContext = Depends(require_api_context),
    service: ChatService = Depends(chat_service),
) -> ChatActionCardResponse:
    return present_action_card(await service.update_action_card(card_id, body, owner=ctx.member))


@router.get("/{session_id}", response_model=ChatSessionDetailResponse)
async def get_session(
    session_id: uuid.UUID,
    ctx: RequestContext = Depends(require_api_context),
    service: ChatService = Depends(chat_service),
) -> ChatSessionDetailResponse:
    return present_session_detail(await service.get_session(session_id, owner=ctx.member))


@router.patch("/{session_id}", response_model=ChatSessionSummaryResponse)
async def update_session(
    session_id: uuid.UUID,
    body: UpdateChatSessionRequest,
    ctx: RequestContext = Depends(require_api_context),
    service: ChatService = Depends(chat_service),
) -> ChatSessionSummaryResponse:
    return present_session_summary(await service.update_session(session_id, body, owner=ctx.member))


@router.delete("/{session_id}", status_code=204)
async def delete_session(
    session_id: uuid.UUID,
    ctx: RequestContext = Depends(require_api_context),
    service: ChatService = Depends(chat_service),
) -> Response:
    await service.delete_session(session_id, owner=ctx.member)
    return Response(status_code=204)


@router.post("/{session_id}/links", response_model=ChatSessionLinkResponse)
async def upsert_session_link(
    session_id: uuid.UUID,
    body: UpsertChatSessionLinkRequest,
    ctx: RequestContext = Depends(require_api_context),
    service: ChatService = Depends(chat_service),
) -> ChatSessionLinkResponse:
    row = await service.upsert_manual_link(session_id, body, owner=ctx.member)
    return present_session_link(row)


@router.delete("/{session_id}/links/{entity_type}/{entity_id}", status_code=204)
async def delete_session_link(
    session_id: uuid.UUID,
    entity_type: TopicEntityType,
    entity_id: str,
    ctx: RequestContext = Depends(require_api_context),
    service: ChatService = Depends(chat_service),
) -> Response:
    await service.delete_session_link(session_id, entity_type, entity_id, owner=ctx.member)
    return Response(status_code=204)


@router.post("/{session_id}/messages", response_model=ChatMessageResponse, status_code=201)
async def add_message(
    session_id: uuid.UUID,
    body: CreateChatMessageRequest,
    ctx: RequestContext = Depends(require_api_context),
    service: ChatService = Depends(chat_service),
) -> ChatMessageResponse:
    return present_message(await service.add_message(session_id, body, owner=ctx.member))


@router.post("/{session_id}/turns")
async def run_agent_turn(session_id: uuid.UUID) -> None:
    _ = session_id
    raise LocalExecutionRequired("AI 对话推理与本机执行由客户端完成")
