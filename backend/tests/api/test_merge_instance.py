from __future__ import annotations

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.infra.db.base import Base
from app.main import import_models
from app.modules.chats.models import ChatMessageModel, ChatSessionModel
from app.modules.members.merge import merge_databases
from app.modules.releases.models import ReleaseModel, ReleaseRequirementModel
from app.modules.repositories.models import RepositoryModel
from app.modules.requirements.models import RequirementModel
from app.modules.workspaces.models import WorkspaceModel, WorkspaceRepositoryModel


async def _init_db(dsn: str) -> async_sessionmaker:
    import_models()
    engine = create_async_engine(dsn)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    await engine.dispose()
    return async_sessionmaker(create_async_engine(dsn), expire_on_commit=False)


@pytest.mark.asyncio
async def test_merge_databases_deduplicates_repos_renames_drafts_and_is_idempotent(tmp_path):
    src_dsn = f"sqlite+aiosqlite:///{tmp_path / 'jason.db'}"
    dst_dsn = f"sqlite+aiosqlite:///{tmp_path / 'team.db'}"

    src_maker = await _init_db(src_dsn)
    dst_maker = await _init_db(dst_dsn)

    async with dst_maker() as dst:
        dst_repo = RepositoryModel(
            alias="order-svc", remote_url="https://git.local/org/order-svc.git"
        )
        dst_req = RequirementModel(key="D-001", title="Alice 草稿", owner="alice")
        dst_rel = ReleaseModel(name="V1.9.30", release_date="2026-12-30")
        dst.add_all([dst_repo, dst_req, dst_rel])
        await dst.commit()

    async with src_maker() as src:
        src_repo = RepositoryModel(
            alias="order-service", remote_url="https://git.local/org/order-svc"
        )
        src_req = RequirementModel(key="D-001", title="Jason 草稿", owner="")
        src_rel = ReleaseModel(name="V1.9.99", release_date="2026-12-30")
        src.add_all([src_repo, src_req, src_rel])
        await src.flush()
        src.add(ReleaseRequirementModel(release_id=src_rel.id, requirement_id=src_req.id))
        ws = WorkspaceModel(slug="ws-jason", requirement_id=src_req.id, owner="")
        src.add(ws)
        await src.flush()
        src.add(
            WorkspaceRepositoryModel(
                workspace_id=ws.id,
                repository_id=src_repo.id,
                branch="feat/jason",
                mode="worktree",
            )
        )
        chat = ChatSessionModel(title="Jason 会话", owner="")
        src.add(chat)
        await src.flush()
        src.add(ChatMessageModel(session_id=chat.id, seq=1, role="user", content_md="hello"))
        await src.commit()

    # 1. dry-run 不写入目标库
    dry = await merge_databases(src_dsn, dst_dsn, "jason", dry_run=True)
    assert dry.repositories_reused == 1
    assert dry.releases_reused == 1
    assert dry.renamed_draft_keys == {"D-001": "D-002"}
    assert dry.requirements_created == 1
    assert dry.workspaces_created == 1
    assert dry.chat_sessions_created == 1

    async with dst_maker() as dst:
        assert len((await dst.scalars(select(RequirementModel))).all()) == 1

    # 2. 真实合并
    real = await merge_databases(src_dsn, dst_dsn, "jason", dry_run=False)
    assert real.renamed_draft_keys == {"D-001": "D-002"}
    assert real.requirements_created == 1

    async with dst_maker() as dst:
        reqs = {r.key: r for r in (await dst.scalars(select(RequirementModel))).all()}
        assert set(reqs.keys()) == {"D-001", "D-002"}
        assert reqs["D-002"].owner == "jason"
        chats = list((await dst.scalars(select(ChatSessionModel))).all())
        assert len(chats) == 1 and chats[0].owner == "jason"
        workspaces = list((await dst.scalars(select(WorkspaceModel))).all())
        assert len(workspaces) == 1
        assert workspaces[0].owner == "jason"
        assert workspaces[0].requirement_id == reqs["D-002"].id

    # 3. 再次合并幂等不重复写入 Workspace/Chat
    second = await merge_databases(src_dsn, dst_dsn, "jason", dry_run=False)
    assert second.workspaces_skipped == 1
    assert second.chat_sessions_skipped == 1
