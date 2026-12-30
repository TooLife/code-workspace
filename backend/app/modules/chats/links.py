from __future__ import annotations

import hashlib
import uuid
from dataclasses import dataclass
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.infra.db.base import utcnow
from app.modules.chats.models import ChatSessionLinkModel

VALID_TOPIC_ENTITY_TYPES = frozenset({"workspace", "requirement", "release", "repository"})

# 关联关系权重：同一 (session, entity_type, entity_id) 重复提取时只允许低权重向高权重升级。
_RELATION_WEIGHT: dict[str, int] = {
    "mentioned": 1,
    "artifact": 2,
    "manual": 3,
}

_EFFECTIVE_CARD_STATUSES = frozenset({"succeeded", "partial_failed"})


@dataclass(frozen=True)
class ExtractedLink:
    entity_type: str
    entity_id: str
    entity_label: str
    relation_kind: str
    source: str


def _str(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


def _as_dict(value: Any) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _extract_id_from_href(href: str, prefix: str) -> str:
    if not href.startswith(prefix):
        return ""
    return href[len(prefix) :].split("?")[0].split("#")[0].split("/")[0].strip()


def _format_requirement_label(key: str, title: str, fallback_id: str) -> str:
    if key and title and not title.startswith(key):
        return f"{key} {title}"
    return title or key or fallback_id


def extract_links_from_mentions(
    mentions: list[dict[str, Any]], *, source: str = "auto_mention"
) -> list[ExtractedLink]:
    results: list[ExtractedLink] = []
    for item in mentions:
        if not isinstance(item, dict):
            continue
        entity_type = _str(item.get("type"))
        if entity_type not in VALID_TOPIC_ENTITY_TYPES:
            continue
        entity_id = _str(item.get("id"))
        if not entity_id:
            continue
        label = _str(item.get("label")) or entity_id
        results.append(
            ExtractedLink(
                entity_type=entity_type,
                entity_id=entity_id[:120],
                entity_label=label[:200],
                relation_kind="mentioned",
                source=source,
            )
        )
    return results


def _expand_card_units(
    intent: str,
    status: str,
    payload: dict[str, Any],
    preview: dict[str, Any],
    result: dict[str, Any],
) -> list[tuple[str, str, dict[str, Any], dict[str, Any], dict[str, Any]]]:
    if intent == "task_plan" and isinstance(payload.get("tasks"), list):
        units: list[tuple[str, str, dict[str, Any], dict[str, Any], dict[str, Any]]] = []
        for task in payload["tasks"]:
            if not isinstance(task, dict):
                continue
            units.append(
                (
                    _str(task.get("intent")),
                    _str(task.get("status")),
                    _as_dict(task.get("payload")),
                    _as_dict(task.get("preview")),
                    _as_dict(task.get("result")),
                )
            )
        return units
    return [(intent, status, payload, preview, result)]


def _append_link(
    out: list[ExtractedLink],
    entity_type: str,
    entity_id: str,
    entity_label: str,
    source: str,
) -> None:
    clean_id = entity_id.strip()
    if not clean_id or entity_type not in VALID_TOPIC_ENTITY_TYPES:
        return
    clean_label = (entity_label.strip() or clean_id)[:200]
    out.append(
        ExtractedLink(
            entity_type=entity_type,
            entity_id=clean_id[:120],
            entity_label=clean_label,
            relation_kind="artifact",
            source=source,
        )
    )


def extract_links_from_action_card(
    intent: str,
    status: str,
    payload: dict[str, Any],
    preview: dict[str, Any],
    result: dict[str, Any],
    *,
    source: str = "auto_card",
) -> list[ExtractedLink]:
    """从动作卡片（含 task_plan 子任务）中提取生效的业务实体关联。"""
    links: list[ExtractedLink] = []
    for unit_intent, unit_status, u_payload, u_preview, u_result in _expand_card_units(
        intent, status, payload, preview, result
    ):
        if unit_status not in _EFFECTIVE_CARD_STATUSES:
            continue

        if unit_intent in ("create_requirement", "update_requirement"):
            req_id = (
                _str(u_result.get("id"))
                or _str(u_payload.get("requirement_id"))
                or _extract_id_from_href(_str(u_result.get("href")), "/requirements/")
            )
            req_key = (
                _str(u_result.get("key"))
                or _str(u_payload.get("key"))
                or _str(u_preview.get("requirement_key"))
            )
            req_title = (
                _str(u_result.get("title"))
                or _str(u_payload.get("title"))
                or _str(u_preview.get("requirement_title"))
            )
            _append_link(
                links,
                "requirement",
                req_id,
                _format_requirement_label(req_key, req_title, req_id),
                source,
            )
            continue

        if unit_intent == "schedule_requirement":
            completed_raw = u_result.get("completed_requirement_ids")
            completed_ids = (
                {_str(v) for v in completed_raw if _str(v)}
                if isinstance(completed_raw, list)
                else None
            )
            raw_reqs = (
                u_payload.get("requirements")
                if isinstance(u_payload.get("requirements"), list)
                else [
                    {
                        "requirement_id": u_payload.get("requirement_id"),
                        "requirement_key": u_payload.get("requirement_key")
                        or u_preview.get("requirement_key"),
                        "requirement_title": u_payload.get("requirement_title")
                        or u_preview.get("requirement_title"),
                    }
                ]
            )
            for item in raw_reqs:
                if not isinstance(item, dict):
                    continue
                req_id = _str(item.get("requirement_id"))
                if not req_id:
                    continue
                if unit_status == "partial_failed" and completed_ids and req_id not in completed_ids:
                    continue
                req_label = _format_requirement_label(
                    _str(item.get("requirement_key")),
                    _str(item.get("requirement_title")),
                    req_id,
                )
                _append_link(links, "requirement", req_id, req_label, source)

            release_id = _str(u_result.get("id")) or _extract_id_from_href(
                _str(u_result.get("href")), "/versions/"
            )
            release_name = (
                _str(u_result.get("name"))
                or _str(u_result.get("release_date"))
                or _str(u_payload.get("release_date"))
            )
            _append_link(links, "release", release_id, release_name or release_id, source)
            continue

        if unit_intent in ("create_workspace", "update_workspace"):
            ws_id = (
                _str(u_result.get("id"))
                or _str(u_payload.get("workspace_id"))
                or _extract_id_from_href(_str(u_result.get("href")), "/workspaces/")
            )
            slug = (
                _str(u_result.get("slug"))
                or _str(u_payload.get("slug"))
                or _str(u_preview.get("slug"))
            )
            _append_link(links, "workspace", ws_id, slug or ws_id, source)
            continue

        if unit_intent in ("dispatch_workers", "open_workspace_tool"):
            ws_id = (
                _str(u_result.get("workspace_id"))
                or _str(u_payload.get("workspace_id"))
                or _extract_id_from_href(_str(u_result.get("href")), "/workspaces/")
            )
            slug = (
                _str(u_result.get("workspace_slug"))
                or _str(u_payload.get("workspace_slug"))
                or _str(u_preview.get("workspace_slug"))
            )
            _append_link(links, "workspace", ws_id, slug or ws_id, source)
            continue

        if unit_intent in ("update_release", "save_push_plan", "send_notification"):
            release_id = (
                _str(u_result.get("id"))
                or _str(u_result.get("release_id"))
                or _str(u_payload.get("release_id"))
                or _extract_id_from_href(_str(u_result.get("href")), "/versions/")
            )
            release_name = (
                _str(u_result.get("name"))
                or _str(u_payload.get("release_name"))
                or _str(u_preview.get("release_name"))
                or _str(u_result.get("release_date"))
            )
            _append_link(links, "release", release_id, release_name or release_id, source)
            continue

        if unit_intent in ("create_repository", "update_repository", "save_repo_summary"):
            repo_id = (
                _str(u_result.get("id"))
                or _str(u_payload.get("repository_id"))
                or _extract_id_from_href(_str(u_result.get("href")), "/repositories/")
            )
            repo_name = (
                _str(u_result.get("name"))
                or _str(u_payload.get("name"))
                or _str(u_preview.get("repository_name"))
                or _str(u_result.get("full_name"))
            )
            _append_link(links, "repository", repo_id, repo_name or repo_id, source)
            continue

        if unit_intent == "system_control":
            action = _str(u_payload.get("action"))
            if action == "create_release":
                rel_id = _str(u_result.get("id")) or _extract_id_from_href(
                    _str(u_result.get("href")), "/versions/"
                )
                rel_name = _str(u_result.get("name")) or _str(u_payload.get("release_date"))
                _append_link(links, "release", rel_id, rel_name or rel_id, source)
            elif action == "restore_archive":
                entity_type = _str(u_payload.get("entity_type"))
                entity_id = _str(u_payload.get("entity_id")) or _str(u_result.get("id"))
                label = _str(u_result.get("label")) or _str(u_preview.get("target_label")) or entity_id
                _append_link(links, entity_type, entity_id, label, source)
            elif action in (
                "materialize_workspace",
                "sync_workspace",
                "register_workspace_branch",
            ):
                ws_id = _str(u_payload.get("workspace_id")) or _extract_id_from_href(
                    _str(u_result.get("href")), "/workspaces/"
                )
                slug = _str(u_result.get("slug")) or _str(u_preview.get("workspace_slug")) or ws_id
                _append_link(links, "workspace", ws_id, slug, source)
            elif action in ("manage_requirement_acceptance", "start_predev_analysis"):
                req_id = _str(u_payload.get("requirement_id")) or _extract_id_from_href(
                    _str(u_result.get("href")), "/requirements/"
                )
                label = (
                    _str(u_preview.get("requirement_label")) or _str(u_result.get("key")) or req_id
                )
                _append_link(links, "requirement", req_id, label, source)

    return links


def relation_weight(kind: str) -> int:
    return _RELATION_WEIGHT.get(kind, 0)


def compute_topic_fingerprint(rows: list[tuple[uuid.UUID, str, int]]) -> str:
    """基于关联会话列表 (session_id, updated_at_iso, summary_upto_seq) 计算确定性指纹。"""
    normalized = sorted(f"{sid}:{ts}:{seq}" for sid, ts, seq in rows)
    payload = "|".join(normalized).encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


async def upsert_session_links(
    db: AsyncSession,
    *,
    owner: str,
    session_id: uuid.UUID,
    links: list[ExtractedLink],
) -> int:
    """幂等写入会话-实体关联；同一键只允许低权重向高权重升级。返回新增或更新条数。"""
    if not links:
        return 0
    # 批内去重，保留权重最高且最后出现的 label
    dedup: dict[tuple[str, str], ExtractedLink] = {}
    for link in links:
        key = (link.entity_type, link.entity_id)
        prev = dedup.get(key)
        if prev is None or relation_weight(link.relation_kind) >= relation_weight(prev.relation_kind):
            dedup[key] = link

    existing_rows = list(
        (
            await db.execute(
                select(ChatSessionLinkModel).where(
                    ChatSessionLinkModel.session_id == session_id,
                )
            )
        )
        .scalars()
        .all()
    )
    existing_by_key = {(r.entity_type, r.entity_id): r for r in existing_rows}
    now = utcnow()
    changed = 0

    for key, link in dedup.items():
        current = existing_by_key.get(key)
        if current is None:
            db.add(
                ChatSessionLinkModel(
                    owner=owner,
                    session_id=session_id,
                    entity_type=link.entity_type,
                    entity_id=link.entity_id,
                    entity_label=link.entity_label,
                    relation_kind=link.relation_kind,
                    source=link.source,
                    created_at=now,
                    updated_at=now,
                )
            )
            changed += 1
            continue
        dirty = False
        if relation_weight(link.relation_kind) > relation_weight(current.relation_kind):
            current.relation_kind = link.relation_kind
            current.source = link.source
            dirty = True
        if link.entity_label and link.entity_label != link.entity_id and current.entity_label != link.entity_label:
            current.entity_label = link.entity_label
            dirty = True
        if dirty:
            current.updated_at = now
            changed += 1

    return changed
