from __future__ import annotations

import re
import uuid
from dataclasses import dataclass, field

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.api.context import normalize_member_slug
from app.infra.db.base import utcnow
from app.modules.chats.models import (
    ChatActionCardModel,
    ChatAttachmentModel,
    ChatMessageModel,
    ChatSessionLinkModel,
    ChatSessionModel,
)
from app.modules.members.models import MemberModel
from app.modules.releases.models import PushPlanModel, ReleaseModel, ReleaseRequirementModel
from app.modules.repositories.models import (
    RepositoryGroupMemberModel,
    RepositoryGroupModel,
    RepositoryModel,
)
from app.modules.requirements.models import AcceptanceItemModel, RequirementModel
from app.modules.requirements.service import format_draft_key, is_temporary_key
from app.modules.reviews.models import ReviewModel
from app.modules.workspaces.models import WorkspaceModel, WorkspaceRepositoryModel

_SHORT_DRAFT_RE = re.compile(r"^D-(\d+)$")


@dataclass
class MergeReport:
    owner: str
    dry_run: bool
    repositories_created: int = 0
    repositories_reused: int = 0
    repository_groups_created: int = 0
    releases_created: int = 0
    releases_reused: int = 0
    requirements_created: int = 0
    requirements_skipped: int = 0
    renamed_draft_keys: dict[str, str] = field(default_factory=dict)
    workspaces_created: int = 0
    workspaces_skipped: int = 0
    chat_sessions_created: int = 0
    chat_sessions_skipped: int = 0
    chat_attachments_created: int = 0
    reviews_created: int = 0


def _normalize_remote_url(raw: str | None) -> str:
    if not raw:
        return ""
    return raw.strip().rstrip("/").removesuffix(".git").lower()


def _next_draft_counter(existing_keys: set[str]) -> int:
    highest = 0
    for key in existing_keys:
        match = _SHORT_DRAFT_RE.fullmatch(key)
        if match:
            highest = max(highest, int(match.group(1)))
    return highest + 1


async def merge_sessions(
    src: AsyncSession,
    dst: AsyncSession,
    owner: str,
    *,
    dry_run: bool = False,
) -> MergeReport:
    normalized_owner = normalize_member_slug(owner)
    if not normalized_owner:
        raise ValueError("必须指定归属成员标识（如 jason）")

    report = MergeReport(owner=normalized_owner, dry_run=dry_run)
    now = utcnow()

    if await dst.get(MemberModel, normalized_owner) is None:
        dst.add(
            MemberModel(
                slug=normalized_owner,
                display_name=normalized_owner,
                aliases_json="[]",
                last_seen_at=now,
            )
        )
        await dst.flush()

    dst_repos = list((await dst.scalars(select(RepositoryModel))).all())
    dst_by_url = {
        _normalize_remote_url(r.remote_url): r
        for r in dst_repos
        if _normalize_remote_url(r.remote_url)
    }
    dst_by_alias = {r.alias.lower(): r for r in dst_repos}
    repo_id_map: dict[uuid.UUID, uuid.UUID] = {}

    for repo in (await src.scalars(select(RepositoryModel))).all():
        norm_url = _normalize_remote_url(repo.remote_url)
        matched = dst_by_url.get(norm_url) if norm_url else dst_by_alias.get(repo.alias.lower())
        if matched is not None:
            repo_id_map[repo.id] = matched.id
            report.repositories_reused += 1
            continue
        alias = repo.alias
        if alias.lower() in dst_by_alias:
            suffix = f"-{normalized_owner}"
            candidate = f"{alias}{suffix}"
            idx = 2
            while candidate.lower() in dst_by_alias:
                candidate = f"{alias}{suffix}-{idx}"
                idx += 1
            alias = candidate
        new_id = repo.id if await dst.get(RepositoryModel, repo.id) is None else uuid.uuid4()
        created = RepositoryModel(
            id=new_id,
            alias=alias,
            remote_url=repo.remote_url,
            subpath=repo.subpath,
            commit_compare_branch=repo.commit_compare_branch,
            review_enabled=repo.review_enabled,
            ai_summary_enabled=repo.ai_summary_enabled,
            ai_summary_json=repo.ai_summary_json,
            ai_summary_head=repo.ai_summary_head,
            ai_summary_error=repo.ai_summary_error,
            ai_summary_updated_at=repo.ai_summary_updated_at,
            created_at=repo.created_at,
            updated_at=repo.updated_at,
        )
        dst.add(created)
        await dst.flush()
        repo_id_map[repo.id] = created.id
        if norm_url:
            dst_by_url[norm_url] = created
        dst_by_alias[alias.lower()] = created
        report.repositories_created += 1

    dst_groups = {
        g.name.lower(): g for g in (await dst.scalars(select(RepositoryGroupModel))).all()
    }
    group_id_map: dict[uuid.UUID, uuid.UUID] = {}
    for grp in (await src.scalars(select(RepositoryGroupModel))).all():
        existing_grp = dst_groups.get(grp.name.lower())
        if existing_grp is not None:
            group_id_map[grp.id] = existing_grp.id
        else:
            new_gid = grp.id if await dst.get(RepositoryGroupModel, grp.id) is None else uuid.uuid4()
            created_grp = RepositoryGroupModel(
                id=new_gid,
                name=grp.name,
                description=grp.description,
                sort_order=grp.sort_order,
                created_at=grp.created_at,
                updated_at=grp.updated_at,
            )
            dst.add(created_grp)
            await dst.flush()
            dst_groups[grp.name.lower()] = created_grp
            group_id_map[grp.id] = created_grp.id
            report.repository_groups_created += 1

    existing_group_members = set(
        (
            await dst.execute(
                select(
                    RepositoryGroupMemberModel.group_id,
                    RepositoryGroupMemberModel.repository_id,
                )
            )
        ).all()
    )
    for gm in (await src.scalars(select(RepositoryGroupMemberModel))).all():
        target_gid = group_id_map.get(gm.group_id)
        target_rid = repo_id_map.get(gm.repository_id)
        if not target_gid or not target_rid or (target_gid, target_rid) in existing_group_members:
            continue
        dst.add(
            RepositoryGroupMemberModel(
                group_id=target_gid,
                repository_id=target_rid,
                is_primary=gm.is_primary,
                sort_order=gm.sort_order,
            )
        )
        existing_group_members.add((target_gid, target_rid))

    dst_releases = list((await dst.scalars(select(ReleaseModel))).all())
    dst_rel_by_date = {r.release_date: r for r in dst_releases if r.release_date}
    dst_rel_by_name = {r.name.lower(): r for r in dst_releases}
    release_id_map: dict[uuid.UUID, uuid.UUID] = {}

    for rel in (await src.scalars(select(ReleaseModel))).all():
        matched_rel = (
            dst_rel_by_date.get(rel.release_date)
            if rel.release_date
            else dst_rel_by_name.get(rel.name.lower())
        )
        if matched_rel is None:
            matched_rel = dst_rel_by_name.get(rel.name.lower())
        if matched_rel is not None:
            release_id_map[rel.id] = matched_rel.id
            report.releases_reused += 1
            continue
        rel_name = rel.name
        if rel_name.lower() in dst_rel_by_name:
            rel_name = f"{rel_name}-{normalized_owner}"
        new_rel_id = rel.id if await dst.get(ReleaseModel, rel.id) is None else uuid.uuid4()
        created_rel = ReleaseModel(
            id=new_rel_id,
            name=rel_name,
            notes_md=rel.notes_md,
            release_date=rel.release_date,
            published_at=rel.published_at,
            archived_at=rel.archived_at,
            created_at=rel.created_at,
            updated_at=rel.updated_at,
        )
        dst.add(created_rel)
        await dst.flush()
        release_id_map[rel.id] = created_rel.id
        if created_rel.release_date:
            dst_rel_by_date[created_rel.release_date] = created_rel
        dst_rel_by_name[created_rel.name.lower()] = created_rel
        report.releases_created += 1

    for plan in (await src.scalars(select(PushPlanModel))).all():
        target_rel_id = release_id_map.get(plan.release_id)
        if not target_rel_id or await dst.get(PushPlanModel, target_rel_id) is not None:
            continue
        dst.add(
            PushPlanModel(
                release_id=target_rel_id,
                project_name=plan.project_name,
                version_type=plan.version_type,
                wiki=plan.wiki,
                scripts=plan.scripts,
                configs=plan.configs,
                updated_at=plan.updated_at,
            )
        )

    dst_reqs = list((await dst.scalars(select(RequirementModel))).all())
    dst_req_by_key = {r.key: r for r in dst_reqs}
    all_keys = set(dst_req_by_key.keys())
    draft_cursor = _next_draft_counter(all_keys)
    req_id_map: dict[uuid.UUID, uuid.UUID] = {}

    src_reqs = list((await src.scalars(select(RequirementModel))).all())
    src_acc_items = list((await src.scalars(select(AcceptanceItemModel))).all())
    acc_by_req: dict[uuid.UUID, list[AcceptanceItemModel]] = {}
    for acc in src_acc_items:
        acc_by_req.setdefault(acc.requirement_id, []).append(acc)

    for req in src_reqs:
        target_key = req.key
        if target_key in dst_req_by_key:
            if is_temporary_key(target_key):
                new_key = format_draft_key(draft_cursor)
                while new_key in all_keys:
                    draft_cursor += 1
                    new_key = format_draft_key(draft_cursor)
                draft_cursor += 1
                report.renamed_draft_keys[target_key] = new_key
                target_key = new_key
            else:
                req_id_map[req.id] = dst_req_by_key[target_key].id
                report.requirements_skipped += 1
                continue

        new_req_id = req.id if await dst.get(RequirementModel, req.id) is None else uuid.uuid4()
        created_req = RequirementModel(
            id=new_req_id,
            key=target_key,
            title=req.title,
            owner=req.owner or normalized_owner,
            content_md=req.content_md,
            predev_analysis_md=req.predev_analysis_md,
            predev_analysis_json=req.predev_analysis_json,
            predev_analysis_updated_at=req.predev_analysis_updated_at,
            cancelled_at=req.cancelled_at,
            created_at=req.created_at,
            updated_at=req.updated_at,
        )
        dst.add(created_req)
        await dst.flush()
        for acc in acc_by_req.get(req.id, []):
            dst.add(
                AcceptanceItemModel(
                    id=acc.id if await dst.get(AcceptanceItemModel, acc.id) is None else uuid.uuid4(),
                    requirement_id=created_req.id,
                    content=acc.content,
                    checked_at=acc.checked_at,
                    sort_order=acc.sort_order,
                )
            )
        req_id_map[req.id] = created_req.id
        dst_req_by_key[target_key] = created_req
        all_keys.add(target_key)
        report.requirements_created += 1

    linked_reqs = set((await dst.scalars(select(ReleaseRequirementModel.requirement_id))).all())
    for link in (await src.scalars(select(ReleaseRequirementModel))).all():
        target_rel_id = release_id_map.get(link.release_id)
        target_req_id = req_id_map.get(link.requirement_id)
        if not target_rel_id or not target_req_id or target_req_id in linked_reqs:
            continue
        dst.add(
            ReleaseRequirementModel(
                release_id=target_rel_id,
                requirement_id=target_req_id,
                sort_order=link.sort_order,
            )
        )
        linked_reqs.add(target_req_id)

    src_ws_repos = list((await src.scalars(select(WorkspaceRepositoryModel))).all())
    ws_repos_by_ws: dict[uuid.UUID, list[WorkspaceRepositoryModel]] = {}
    for wr in src_ws_repos:
        ws_repos_by_ws.setdefault(wr.workspace_id, []).append(wr)

    for ws in (await src.scalars(select(WorkspaceModel))).all():
        if await dst.get(WorkspaceModel, ws.id) is not None:
            report.workspaces_skipped += 1
            continue
        mapped_req_id = req_id_map.get(ws.requirement_id) if ws.requirement_id else None
        created_ws = WorkspaceModel(
            id=ws.id,
            slug=ws.slug,
            owner=ws.owner or normalized_owner,
            description=ws.description,
            kind=ws.kind,
            requirement_id=mapped_req_id,
            archived_at=ws.archived_at,
            created_at=ws.created_at,
            updated_at=ws.updated_at,
        )
        dst.add(created_ws)
        await dst.flush()
        for wr in ws_repos_by_ws.get(ws.id, []):
            target_rid = repo_id_map.get(wr.repository_id)
            if not target_rid:
                continue
            dst.add(
                WorkspaceRepositoryModel(
                    id=wr.id if await dst.get(WorkspaceRepositoryModel, wr.id) is None else uuid.uuid4(),
                    workspace_id=created_ws.id,
                    repository_id=target_rid,
                    branch=wr.branch,
                    from_ref=wr.from_ref,
                    mode=wr.mode,
                    subpath=wr.subpath,
                    sort_order=wr.sort_order,
                )
            )
        report.workspaces_created += 1

    for chat in (await src.scalars(select(ChatSessionModel))).all():
        if await dst.get(ChatSessionModel, chat.id) is not None:
            report.chat_sessions_skipped += 1
            continue
        dst.add(
            ChatSessionModel(
                id=chat.id,
                owner=chat.owner or normalized_owner,
                title=chat.title,
                pinned=chat.pinned,
                archived_at=chat.archived_at,
                last_message_at=chat.last_message_at,
                summary_md=chat.summary_md,
                summary_upto_seq=chat.summary_upto_seq,
                compacted_at=chat.compacted_at,
                created_at=chat.created_at,
                updated_at=chat.updated_at,
            )
        )
        report.chat_sessions_created += 1
    await dst.flush()

    for msg in (await src.scalars(select(ChatMessageModel))).all():
        if await dst.get(ChatMessageModel, msg.id) is not None:
            continue
        if await dst.get(ChatSessionModel, msg.session_id) is None:
            continue
        dst.add(
            ChatMessageModel(
                id=msg.id,
                session_id=msg.session_id,
                seq=msg.seq,
                role=msg.role,
                content_md=msg.content_md,
                mentions_json=msg.mentions_json,
                steps_json=msg.steps_json,
                status=msg.status,
                error_message=msg.error_message,
                created_at=msg.created_at,
                updated_at=msg.updated_at,
            )
        )
    await dst.flush()

    for card in (await src.scalars(select(ChatActionCardModel))).all():
        if await dst.get(ChatActionCardModel, card.id) is not None:
            continue
        if await dst.get(ChatMessageModel, card.message_id) is None:
            continue
        dst.add(
            ChatActionCardModel(
                id=card.id,
                session_id=card.session_id,
                message_id=card.message_id,
                intent=card.intent,
                title=card.title,
                status=card.status,
                payload_json=card.payload_json,
                preview_json=card.preview_json,
                result_json=card.result_json,
                error_message=card.error_message,
                created_at=card.created_at,
                updated_at=card.updated_at,
            )
        )

    for att in (await src.scalars(select(ChatAttachmentModel))).all():
        if await dst.get(ChatAttachmentModel, att.id) is not None:
            continue
        if att.session_id is not None and await dst.get(ChatSessionModel, att.session_id) is None:
            continue
        if att.message_id is not None and await dst.get(ChatMessageModel, att.message_id) is None:
            continue
        dst.add(
            ChatAttachmentModel(
                id=att.id,
                owner=att.owner or normalized_owner,
                session_id=att.session_id,
                message_id=att.message_id,
                filename=att.filename,
                mime_type=att.mime_type,
                size_bytes=att.size_bytes,
                width=att.width,
                height=att.height,
                sha256=att.sha256,
                vision_summary=att.vision_summary,
                vision_model=att.vision_model,
                vision_analyzed_at=att.vision_analyzed_at,
                data=att.data,
                created_at=att.created_at,
                updated_at=att.updated_at,
            )
        )
        report.chat_attachments_created += 1

    for link in (await src.scalars(select(ChatSessionLinkModel))).all():
        if await dst.get(ChatSessionModel, link.session_id) is None:
            continue
        existing_link = (
            await dst.execute(
                select(ChatSessionLinkModel.id).where(
                    ChatSessionLinkModel.session_id == link.session_id,
                    ChatSessionLinkModel.entity_type == link.entity_type,
                    ChatSessionLinkModel.entity_id == link.entity_id,
                )
            )
        ).scalar_one_or_none()
        if existing_link is not None:
            continue
        dst.add(
            ChatSessionLinkModel(
                id=link.id,
                owner=link.owner or normalized_owner,
                session_id=link.session_id,
                entity_type=link.entity_type,
                entity_id=link.entity_id,
                entity_label=link.entity_label,
                relation_kind=link.relation_kind,
                source=link.source,
                created_at=link.created_at,
                updated_at=link.updated_at,
            )
        )

    for review in (await src.scalars(select(ReviewModel))).all():
        if await dst.get(ReviewModel, review.id) is not None:
            continue
        target_rel_id = release_id_map.get(review.release_id)
        if not target_rel_id:
            continue
        dst.add(
            ReviewModel(
                id=review.id,
                release_id=target_rel_id,
                result=review.result,
                reviewer=review.reviewer or normalized_owner,
                summary=review.summary,
                created_at=review.created_at,
            )
        )
        report.reviews_created += 1

    if dry_run:
        await dst.rollback()
    else:
        await dst.commit()
    return report


async def merge_databases(
    source_dsn: str,
    target_dsn: str,
    owner: str,
    *,
    dry_run: bool = False,
) -> MergeReport:
    src_engine = create_async_engine(source_dsn)
    dst_engine = create_async_engine(target_dsn)
    try:
        src_maker = async_sessionmaker(src_engine, expire_on_commit=False)
        dst_maker = async_sessionmaker(dst_engine, expire_on_commit=False)
        async with src_maker() as src, dst_maker() as dst:
            return await merge_sessions(src, dst, owner, dry_run=dry_run)
    finally:
        await src_engine.dispose()
        await dst_engine.dispose()
