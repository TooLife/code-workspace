from __future__ import annotations

import hashlib
import json
import uuid
from datetime import timedelta
from typing import Any

from sqlalchemy import delete, desc, exists, func, not_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import defer, selectinload

from app.core.exceptions import AppError, ConflictError, NotFoundError
from app.infra.db.base import utcnow
from app.modules.chats.image_utils import (
    MAX_ATTACHMENTS_PER_MESSAGE,
    inspect_image_bytes,
    sanitize_filename,
)
from app.modules.chats.lifecycle import (
    SessionLifecycleStatus,
    evaluate_session_lifecycle,
    load_entity_completion_map,
    resolve_entity_display_labels,
)
from app.modules.chats.links import (
    VALID_TOPIC_ENTITY_TYPES,
    ExtractedLink,
    compute_topic_fingerprint,
    extract_links_from_action_card,
    extract_links_from_mentions,
    relation_weight,
    upsert_session_links,
)
from app.modules.chats.models import (
    ChatActionCardModel,
    ChatAttachmentModel,
    ChatMessageModel,
    ChatSessionLinkModel,
    ChatSessionModel,
    ChatTopicDigestModel,
)
from app.modules.chats.schemas import (
    BackfillChatLinksResponse,
    ChatActionCardResponse,
    ChatAttachmentResponse,
    ChatMessageResponse,
    ChatMessageSearchHit,
    ChatSessionDetailResponse,
    ChatSessionLinkResponse,
    ChatSessionSummaryResponse,
    ChatTopicDetailResponse,
    ChatTopicListResponse,
    ChatTopicSourceSession,
    ChatTopicSummaryResponse,
    CreateChatMessageRequest,
    CreateChatSessionRequest,
    SaveChatTopicDigestRequest,
    UpdateActionCardRequest,
    UpdateChatAttachmentRequest,
    UpdateChatSessionRequest,
    UpsertChatSessionLinkRequest,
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


def present_session_link(row: ChatSessionLinkModel) -> ChatSessionLinkResponse:
    return ChatSessionLinkResponse(
        id=row.id,
        session_id=row.session_id,
        entity_type=row.entity_type,  # type: ignore[arg-type]
        entity_id=row.entity_id,
        entity_label=row.entity_label or row.entity_id,
        relation_kind=row.relation_kind,  # type: ignore[arg-type]
        source=row.source or "",
        updated_at=row.updated_at,
    )


def _sorted_link_responses(rows: list[ChatSessionLinkModel]) -> list[ChatSessionLinkResponse]:
    ordered = sorted(
        rows,
        key=lambda item: (relation_weight(item.relation_kind), item.updated_at.timestamp()),
        reverse=True,
    )
    return [present_session_link(item) for item in ordered]


def _digest_preview(digest_md: str, max_chars: int = 160) -> str:
    for raw_line in (digest_md or "").splitlines():
        line = raw_line.strip().lstrip("#*-•> ").strip()
        if not line:
            continue
        return line[:max_chars] + ("…" if len(line) > max_chars else "")
    return ""


def _resolve_digest_status(
    digest: ChatTopicDigestModel | None,
    current_fingerprint: str,
    session_count: int,
) -> str:
    if session_count == 0:
        return "missing"
    if digest is None or not (digest.digest_md or "").strip():
        return "missing"
    if digest.source_fingerprint != current_fingerprint:
        return "stale"
    return "fresh"


def present_session_summary(
    row: ChatSessionModel,
    lifecycle: SessionLifecycleStatus | None = None,
) -> ChatSessionSummaryResponse:
    return ChatSessionSummaryResponse(
        id=row.id,
        owner=row.owner or "",
        title=row.title,
        pinned=row.pinned,
        archived_at=row.archived_at,
        lifecycle_state=lifecycle.state if lifecycle else ("settled" if row.archived_at else "active"),  # type: ignore[arg-type]
        settled_reason=lifecycle.reason if lifecycle else ("manual_archived" if row.archived_at else ""),  # type: ignore[arg-type]
        last_message_at=row.last_message_at,
        summary_md=row.summary_md or "",
        summary_upto_seq=int(row.summary_upto_seq or 0),
        compacted_at=row.compacted_at,
        links=_sorted_link_responses(list(row.links or [])),
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


def present_session_detail(
    row: ChatSessionModel,
    lifecycle: SessionLifecycleStatus | None = None,
) -> ChatSessionDetailResponse:
    return ChatSessionDetailResponse(
        id=row.id,
        owner=row.owner or "",
        title=row.title,
        pinned=row.pinned,
        archived_at=row.archived_at,
        lifecycle_state=lifecycle.state if lifecycle else ("settled" if row.archived_at else "active"),  # type: ignore[arg-type]
        settled_reason=lifecycle.reason if lifecycle else ("manual_archived" if row.archived_at else ""),  # type: ignore[arg-type]
        last_message_at=row.last_message_at,
        summary_md=row.summary_md or "",
        summary_upto_seq=int(row.summary_upto_seq or 0),
        compacted_at=row.compacted_at,
        links=_sorted_link_responses(list(row.links or [])),
        created_at=row.created_at,
        updated_at=row.updated_at,
        messages=[present_message(message) for message in row.messages],
    )


class ChatService:
    def __init__(self, session: AsyncSession) -> None:
        self.session = session

    async def compute_lifecycles(
        self, chats: list[ChatSessionModel]
    ) -> dict[uuid.UUID, SessionLifecycleStatus]:
        all_links = [lnk for chat in chats for lnk in (chat.links or [])]
        completion = await load_entity_completion_map(self.session, all_links)
        now = utcnow()
        return {
            chat.id: evaluate_session_lifecycle(chat, list(chat.links or []), completion, now=now)
            for chat in chats
        }

    async def list_sessions(
        self,
        page: int,
        page_size: int,
        query: str | None = None,
        *,
        entity_type: str | None = None,
        entity_id: str | None = None,
        unlinked: bool = False,
        scope: str = "all",
        owner: str = "",
    ) -> tuple[list[ChatSessionSummaryResponse], int, int, int]:
        stmt = (
            select(ChatSessionModel)
            .where(ChatSessionModel.owner == owner)
            .options(selectinload(ChatSessionModel.links))
        )
        keyword = (query or "").strip()
        if keyword:
            pattern = f"%{_escape_like(keyword.lower())}%"
            stmt = stmt.where(func.lower(ChatSessionModel.title).like(pattern, escape="\\"))
        if unlinked:
            stmt = stmt.where(
                not_(exists(select(1).where(ChatSessionLinkModel.session_id == ChatSessionModel.id)))
            )
        elif entity_type:
            link_conds = [
                ChatSessionLinkModel.session_id == ChatSessionModel.id,
                ChatSessionLinkModel.entity_type == entity_type,
            ]
            if entity_id:
                link_conds.append(ChatSessionLinkModel.entity_id == entity_id)
            stmt = stmt.where(exists(select(1).where(*link_conds)))
        order_time = func.coalesce(ChatSessionModel.last_message_at, ChatSessionModel.created_at)
        stmt = stmt.order_by(
            desc(ChatSessionModel.pinned), desc(order_time), desc(ChatSessionModel.id)
        )
        all_rows = list((await self.session.execute(stmt)).scalars().all())
        lifecycles = await self.compute_lifecycles(all_rows)
        active_count = sum(1 for r in all_rows if lifecycles[r.id].state == "active")
        settled_count = len(all_rows) - active_count
        if scope == "active":
            filtered = [r for r in all_rows if lifecycles[r.id].state == "active"]
        elif scope == "settled":
            filtered = [r for r in all_rows if lifecycles[r.id].state == "settled"]
        else:
            filtered = all_rows
        total = len(filtered)
        start = (page - 1) * page_size
        page_rows = filtered[start : start + page_size]
        return (
            [present_session_summary(r, lifecycles[r.id]) for r in page_rows],
            total,
            active_count,
            settled_count,
        )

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
        return await self._load_session_summary(row.id, owner=owner)

    async def _load_session_summary(
        self, session_id: uuid.UUID, *, owner: str = ""
    ) -> ChatSessionModel:
        stmt = (
            select(ChatSessionModel)
            .where(ChatSessionModel.id == session_id, ChatSessionModel.owner == owner)
            .options(selectinload(ChatSessionModel.links))
        )
        row = (await self.session.execute(stmt)).scalar_one_or_none()
        if row is None:
            raise NotFoundError("对话会话不存在", code="CHAT_SESSION_NOT_FOUND")
        return row

    async def get_session(self, session_id: uuid.UUID, *, owner: str = "") -> ChatSessionModel:
        stmt = (
            select(ChatSessionModel)
            .where(ChatSessionModel.id == session_id, ChatSessionModel.owner == owner)
            .options(
                selectinload(ChatSessionModel.links),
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
        if body.archived is not None:
            row.archived_at = utcnow() if body.archived else None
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
        return await self._load_session_summary(row.id, owner=owner)

    async def delete_session(self, session_id: uuid.UUID, *, owner: str = "") -> None:
        exists_id = await self.session.scalar(
            select(ChatSessionModel.id).where(
                ChatSessionModel.id == session_id, ChatSessionModel.owner == owner
            )
        )
        if exists_id is None:
            raise NotFoundError("对话会话不存在", code="CHAT_SESSION_NOT_FOUND")
        await self.session.execute(
            delete(ChatSessionLinkModel).where(ChatSessionLinkModel.session_id == session_id)
        )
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
        mention_dicts = [item.model_dump() for item in body.mentions]
        extracted_links = extract_links_from_mentions(mention_dicts, source="auto_mention")
        if extracted_links:
            await upsert_session_links(
                self.session, owner=owner, session_id=session_id, links=extracted_links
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
        if card.status in ("succeeded", "partial_failed"):
            extracted = extract_links_from_action_card(
                card.intent,
                card.status,
                _loads(card.payload_json, {}),
                _loads(card.preview_json, {}),
                _loads(card.result_json, {}),
                source="auto_card",
            )
            if extracted:
                await upsert_session_links(
                    self.session, owner=owner, session_id=card.session_id, links=extracted
                )
        await self.session.commit()
        await self.session.refresh(card)
        return card

    async def upsert_manual_link(
        self, session_id: uuid.UUID, body: UpsertChatSessionLinkRequest, *, owner: str = ""
    ) -> ChatSessionLinkModel:
        chat = await self.session.scalar(
            select(ChatSessionModel.id).where(
                ChatSessionModel.id == session_id, ChatSessionModel.owner == owner
            )
        )
        if chat is None:
            raise NotFoundError("对话会话不存在", code="CHAT_SESSION_NOT_FOUND")
        clean_id = body.entity_id.strip()
        clean_label = (body.entity_label.strip() or clean_id)[:200]
        await upsert_session_links(
            self.session,
            owner=owner,
            session_id=session_id,
            links=[
                ExtractedLink(
                    entity_type=body.entity_type,
                    entity_id=clean_id,
                    entity_label=clean_label,
                    relation_kind="manual",
                    source="manual",
                )
            ],
        )
        await self.session.commit()
        row = (
            await self.session.execute(
                select(ChatSessionLinkModel).where(
                    ChatSessionLinkModel.session_id == session_id,
                    ChatSessionLinkModel.entity_type == body.entity_type,
                    ChatSessionLinkModel.entity_id == clean_id,
                )
            )
        ).scalar_one()
        return row

    async def delete_session_link(
        self, session_id: uuid.UUID, entity_type: str, entity_id: str, *, owner: str = ""
    ) -> None:
        chat = await self.session.scalar(
            select(ChatSessionModel.id).where(
                ChatSessionModel.id == session_id, ChatSessionModel.owner == owner
            )
        )
        if chat is None:
            raise NotFoundError("对话会话不存在", code="CHAT_SESSION_NOT_FOUND")
        await self.session.execute(
            delete(ChatSessionLinkModel).where(
                ChatSessionLinkModel.session_id == session_id,
                ChatSessionLinkModel.entity_type == entity_type,
                ChatSessionLinkModel.entity_id == entity_id,
            )
        )
        await self.session.commit()

    async def list_topics(
        self,
        *,
        entity_type: str | None = None,
        scope: str = "active",
        owner: str = "",
    ) -> ChatTopicListResponse:
        link_stmt = (
            select(ChatSessionLinkModel, ChatSessionModel)
            .join(ChatSessionModel, ChatSessionLinkModel.session_id == ChatSessionModel.id)
            .where(ChatSessionModel.owner == owner)
            .options(selectinload(ChatSessionModel.links))
        )
        if entity_type:
            link_stmt = link_stmt.where(ChatSessionLinkModel.entity_type == entity_type)
        link_rows = (await self.session.execute(link_stmt)).all()

        all_links = [link for link, _ in link_rows]
        completion = await load_entity_completion_map(self.session, all_links)
        now = utcnow()
        lifecycles: dict[uuid.UUID, SessionLifecycleStatus] = {}
        for _, chat in link_rows:
            if chat.id not in lifecycles:
                lifecycles[chat.id] = evaluate_session_lifecycle(
                    chat, list(chat.links or []), completion, now=now
                )

        groups: dict[tuple[str, str], dict[str, Any]] = {}
        for link, chat in link_rows:
            key = (link.entity_type, link.entity_id)
            bucket = groups.get(key)
            if bucket is None:
                bucket = {
                    "entity_type": link.entity_type,
                    "entity_id": link.entity_id,
                    "entity_label": link.entity_label or link.entity_id,
                    "sessions": {},
                    "label_updated_at": link.updated_at,
                }
                groups[key] = bucket
            elif (
                link.entity_label
                and link.entity_label != link.entity_id
                and link.updated_at >= bucket["label_updated_at"]
            ):
                bucket["entity_label"] = link.entity_label
                bucket["label_updated_at"] = link.updated_at
            bucket["sessions"][chat.id] = chat

        digest_stmt = select(ChatTopicDigestModel).where(ChatTopicDigestModel.owner == owner)
        if entity_type:
            digest_stmt = digest_stmt.where(ChatTopicDigestModel.entity_type == entity_type)
        digests = {
            (d.entity_type, d.entity_id): d
            for d in (await self.session.execute(digest_stmt)).scalars().all()
        }
        live_labels = await resolve_entity_display_labels(self.session, list(groups.keys()))

        all_items: list[ChatTopicSummaryResponse] = []
        for key, bucket in groups.items():
            display_label = live_labels.get(key) or bucket["entity_label"]
            chats: list[ChatSessionModel] = list(bucket["sessions"].values())
            chats.sort(
                key=lambda c: (c.pinned, (c.last_message_at or c.created_at).timestamp()),
                reverse=True,
            )
            active_chats = [c for c in chats if lifecycles[c.id].state == "active"]
            settled_chats = [c for c in chats if lifecycles[c.id].state == "settled"]
            entity_done = completion.is_completed(bucket["entity_type"], bucket["entity_id"])
            is_completed = bool(entity_done is True)
            topic_state = "active" if active_chats else "settled"

            fp_rows = [
                (
                    c.id,
                    (c.last_message_at or c.updated_at or c.created_at).isoformat(),
                    int(c.summary_upto_seq or 0),
                )
                for c in chats
            ]
            fingerprint = compute_topic_fingerprint(fp_rows)
            digest = digests.get(key)
            status = _resolve_digest_status(digest, fingerprint, len(chats))
            last_msg_at = max(
                (c.last_message_at for c in chats if c.last_message_at is not None),
                default=None,
            )
            display_chats = (
                active_chats
                if scope == "active"
                else settled_chats
                if scope == "settled"
                else chats
            )
            all_items.append(
                ChatTopicSummaryResponse(
                    entity_type=bucket["entity_type"],
                    entity_id=bucket["entity_id"],
                    entity_label=display_label,
                    session_count=len(chats),
                    active_session_count=len(active_chats),
                    settled_session_count=len(settled_chats),
                    lifecycle_state=topic_state,  # type: ignore[arg-type]
                    is_entity_completed=is_completed,
                    last_message_at=last_msg_at,
                    digest_status=status,  # type: ignore[arg-type]
                    digest_preview=_digest_preview(digest.digest_md if digest else ""),
                    source_fingerprint=fingerprint,
                    generated_by=digest.generated_by if digest else "",
                    generated_at=digest.generated_at if digest else None,
                    sessions=[present_session_summary(c, lifecycles[c.id]) for c in display_chats],
                )
            )

        active_topic_count = sum(1 for it in all_items if it.lifecycle_state == "active")
        settled_topic_count = len(all_items) - active_topic_count
        if scope == "active":
            items = [it for it in all_items if it.lifecycle_state == "active"]
        elif scope == "settled":
            items = [it for it in all_items if it.settled_session_count > 0]
        else:
            items = all_items

        items.sort(
            key=lambda it: (
                it.active_session_count if scope == "active" else it.session_count,
                it.last_message_at.timestamp() if it.last_message_at else 0.0,
            ),
            reverse=True,
        )

        unlinked_rows = list(
            (
                await self.session.execute(
                    select(ChatSessionModel)
                    .where(
                        ChatSessionModel.owner == owner,
                        not_(
                            exists(
                                select(1).where(
                                    ChatSessionLinkModel.session_id == ChatSessionModel.id
                                )
                            )
                        ),
                    )
                    .options(selectinload(ChatSessionModel.links))
                )
            )
            .scalars()
            .all()
        )
        unlinked_active = 0
        unlinked_settled = 0
        for chat in unlinked_rows:
            st = evaluate_session_lifecycle(chat, [], completion, now=now)
            if st.state == "active":
                unlinked_active += 1
            else:
                unlinked_settled += 1
        return ChatTopicListResponse(
            items=items,
            unlinked_count=len(unlinked_rows),
            unlinked_active_count=unlinked_active,
            unlinked_settled_count=unlinked_settled,
            total_topics=len(all_items),
            active_topic_count=active_topic_count,
            settled_topic_count=settled_topic_count,
        )

    async def get_topic_detail(
        self, entity_type: str, entity_id: str, *, owner: str = ""
    ) -> ChatTopicDetailResponse:
        if entity_type not in VALID_TOPIC_ENTITY_TYPES:
            raise AppError("不支持的主题实体类型", code="INVALID_TOPIC_TYPE", status_code=400)
        stmt = (
            select(ChatSessionLinkModel, ChatSessionModel)
            .join(ChatSessionModel, ChatSessionLinkModel.session_id == ChatSessionModel.id)
            .where(
                ChatSessionModel.owner == owner,
                ChatSessionLinkModel.entity_type == entity_type,
                ChatSessionLinkModel.entity_id == entity_id,
            )
            .options(
                selectinload(ChatSessionModel.links),
                selectinload(ChatSessionModel.messages).selectinload(ChatMessageModel.action_cards),
            )
        )
        rows = (await self.session.execute(stmt)).all()
        entity_label = entity_id
        relation_by_session: dict[uuid.UUID, str] = {}
        chats_by_id: dict[uuid.UUID, ChatSessionModel] = {}
        for link, chat in rows:
            if link.entity_label and link.entity_label != entity_id:
                entity_label = link.entity_label
            relation_by_session[chat.id] = link.relation_kind
            chats_by_id[chat.id] = chat

        chats = sorted(
            chats_by_id.values(),
            key=lambda c: (c.pinned, (c.last_message_at or c.created_at).timestamp()),
            reverse=True,
        )
        fp_rows = [
            (
                c.id,
                (c.last_message_at or c.updated_at or c.created_at).isoformat(),
                int(c.summary_upto_seq or 0),
            )
            for c in chats
        ]
        fingerprint = compute_topic_fingerprint(fp_rows)
        digest = (
            await self.session.execute(
                select(ChatTopicDigestModel).where(
                    ChatTopicDigestModel.owner == owner,
                    ChatTopicDigestModel.entity_type == entity_type,
                    ChatTopicDigestModel.entity_id == entity_id,
                )
            )
        ).scalar_one_or_none()
        if entity_label == entity_id and digest and digest.entity_label:
            entity_label = digest.entity_label
        live_labels = await resolve_entity_display_labels(
            self.session, [(entity_type, entity_id)]
        )
        entity_label = live_labels.get((entity_type, entity_id)) or entity_label

        source_sessions: list[ChatTopicSourceSession] = []
        for chat in chats:
            msgs = list(chat.messages or [])
            recent_msgs = [
                f"{m.role}: {(m.content_md or '').strip()[:360]}"
                for m in msgs[-6:]
                if (m.content_md or "").strip()
            ]
            action_summaries: list[str] = []
            for m in msgs:
                for card in m.action_cards or []:
                    if card.status in ("succeeded", "partial_failed"):
                        action_summaries.append(f"[{card.status}] {card.intent}: {card.title}")
            other_entities = [
                f"{lnk.entity_type}:{lnk.entity_label or lnk.entity_id}"
                for lnk in (chat.links or [])
                if not (lnk.entity_type == entity_type and lnk.entity_id == entity_id)
            ]
            source_sessions.append(
                ChatTopicSourceSession(
                    session_id=chat.id,
                    title=chat.title,
                    relation_kind=relation_by_session.get(chat.id, "mentioned"),  # type: ignore[arg-type]
                    last_message_at=chat.last_message_at,
                    summary_md=(chat.summary_md or "").strip()[:1600],
                    recent_messages=recent_msgs,
                    action_summaries=action_summaries[-12:],
                    other_entities=other_entities[:10],
                )
            )

        status = _resolve_digest_status(digest, fingerprint, len(chats))
        return ChatTopicDetailResponse(
            entity_type=entity_type,  # type: ignore[arg-type]
            entity_id=entity_id,
            entity_label=entity_label,
            session_count=len(chats),
            digest_status=status,  # type: ignore[arg-type]
            digest_md=digest.digest_md if digest else "",
            source_session_count=digest.source_session_count if digest else 0,
            source_fingerprint=fingerprint,
            generated_by=digest.generated_by if digest else "",
            generated_at=digest.generated_at if digest else None,
            sessions=[present_session_summary(c) for c in chats],
            source_sessions=source_sessions,
        )

    async def save_topic_digest(
        self,
        entity_type: str,
        entity_id: str,
        body: SaveChatTopicDigestRequest,
        *,
        owner: str = "",
    ) -> ChatTopicDigestModel:
        if entity_type not in VALID_TOPIC_ENTITY_TYPES:
            raise AppError("不支持的主题实体类型", code="INVALID_TOPIC_TYPE", status_code=400)
        now = utcnow()
        row = (
            await self.session.execute(
                select(ChatTopicDigestModel).where(
                    ChatTopicDigestModel.owner == owner,
                    ChatTopicDigestModel.entity_type == entity_type,
                    ChatTopicDigestModel.entity_id == entity_id,
                )
            )
        ).scalar_one_or_none()
        if row is None:
            row = ChatTopicDigestModel(
                owner=owner,
                entity_type=entity_type,
                entity_id=entity_id,
                entity_label=(body.entity_label.strip() or entity_id)[:200],
                digest_md=body.digest_md.strip(),
                source_session_count=body.source_session_count,
                source_fingerprint=body.source_fingerprint,
                generated_by=body.generated_by,
                generated_at=now,
                created_at=now,
                updated_at=now,
            )
            self.session.add(row)
        else:
            if body.entity_label.strip():
                row.entity_label = body.entity_label.strip()[:200]
            row.digest_md = body.digest_md.strip()
            row.source_session_count = body.source_session_count
            row.source_fingerprint = body.source_fingerprint
            row.generated_by = body.generated_by
            row.generated_at = now
            row.updated_at = now
        await self.session.commit()
        await self.session.refresh(row)
        return row

    async def backfill_session_links(self, *, owner: str = "") -> BackfillChatLinksResponse:
        """幂等扫描历史会话的 mentions_json 与生效动作卡片，补齐缺失的实体关联。"""
        stmt = (
            select(ChatSessionModel)
            .where(ChatSessionModel.owner == owner)
            .options(
                selectinload(ChatSessionModel.messages).selectinload(ChatMessageModel.action_cards)
            )
        )
        sessions = list((await self.session.execute(stmt)).scalars().all())
        total_changed = 0
        for chat in sessions:
            extracted: list[ExtractedLink] = []
            for msg in chat.messages or []:
                mentions = _loads(msg.mentions_json, [])
                extracted.extend(extract_links_from_mentions(mentions, source="backfill"))
                for card in msg.action_cards or []:
                    extracted.extend(
                        extract_links_from_action_card(
                            card.intent,
                            card.status,
                            _loads(card.payload_json, {}),
                            _loads(card.preview_json, {}),
                            _loads(card.result_json, {}),
                            source="backfill",
                        )
                    )
            if extracted:
                total_changed += await upsert_session_links(
                    self.session, owner=owner, session_id=chat.id, links=extracted
                )
        await self.session.commit()
        return BackfillChatLinksResponse(
            sessions_scanned=len(sessions),
            links_changed=total_changed,
        )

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
