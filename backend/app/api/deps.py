from __future__ import annotations

from fastapi import Depends
from sqlalchemy.ext.asyncio import AsyncSession

from app.infra.db.session import get_db_session
from app.modules.archive.service import ArchiveService
from app.modules.chats.service import ChatService
from app.modules.handoffs.service import HandoffService
from app.modules.members.service import MemberService
from app.modules.notifications.service import NotificationService
from app.modules.pipelines.service import PipelineService
from app.modules.releases.service import ReleaseService
from app.modules.repositories.group_service import RepositoryGroupService
from app.modules.repositories.service import RepositoryService
from app.modules.requirements.service import RequirementService
from app.modules.reviews.service import ReviewService
from app.modules.workspaces.service import WorkspaceService


def requirement_service(session: AsyncSession = Depends(get_db_session)) -> RequirementService:
    return RequirementService(session)


def release_service(session: AsyncSession = Depends(get_db_session)) -> ReleaseService:
    return ReleaseService(session)


def repository_service(session: AsyncSession = Depends(get_db_session)) -> RepositoryService:
    return RepositoryService(session)


def repository_group_service(
    session: AsyncSession = Depends(get_db_session),
) -> RepositoryGroupService:
    return RepositoryGroupService(session)


def workspace_service(session: AsyncSession = Depends(get_db_session)) -> WorkspaceService:
    return WorkspaceService(session)


def review_service(session: AsyncSession = Depends(get_db_session)) -> ReviewService:
    return ReviewService(session)


def notification_service(session: AsyncSession = Depends(get_db_session)) -> NotificationService:
    return NotificationService(session)


def archive_service(session: AsyncSession = Depends(get_db_session)) -> ArchiveService:
    return ArchiveService(session)


def chat_service(session: AsyncSession = Depends(get_db_session)) -> ChatService:
    return ChatService(session)


def member_service(session: AsyncSession = Depends(get_db_session)) -> MemberService:
    return MemberService(session)


def handoff_service(session: AsyncSession = Depends(get_db_session)) -> HandoffService:
    return HandoffService(session)


def pipeline_service(session: AsyncSession = Depends(get_db_session)) -> PipelineService:
    return PipelineService(session)
