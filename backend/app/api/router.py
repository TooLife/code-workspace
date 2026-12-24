from __future__ import annotations

from fastapi import APIRouter, Depends

from app.api.context import require_api_context
from app.modules.archive.router import router as archive_router
from app.modules.chats.router import router as chats_router
from app.modules.handoffs.router import router as handoffs_router
from app.modules.members.router import router as members_router
from app.modules.notifications.router import router as notifications_router
from app.modules.pipelines.router import router as pipelines_router
from app.modules.releases.router import router as releases_router
from app.modules.repositories.router import group_router as repository_groups_router
from app.modules.repositories.router import router as repositories_router
from app.modules.requirements.router import router as requirements_router
from app.modules.reviews.router import router as reviews_router
from app.modules.settings.router import router as settings_router
from app.modules.workspaces.router import router as workspaces_router

api_router = APIRouter(dependencies=[Depends(require_api_context)])
api_router.include_router(members_router)
api_router.include_router(requirements_router)
api_router.include_router(repositories_router)
api_router.include_router(repository_groups_router)
api_router.include_router(workspaces_router)
api_router.include_router(releases_router)
api_router.include_router(reviews_router)
api_router.include_router(notifications_router)
api_router.include_router(archive_router)
api_router.include_router(chats_router)
api_router.include_router(handoffs_router)
api_router.include_router(pipelines_router)
api_router.include_router(settings_router)
