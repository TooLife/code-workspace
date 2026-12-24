from __future__ import annotations

from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.router import api_router
from app.core.config import get_settings, validate_runtime_security
from app.core.exceptions import AppError
from app.core.logging import configure_logging, new_request_id, request_id
from app.infra.db.session import dispose_engine, get_db_session
from app.modules.mcp.router import router as mcp_router
from app.modules.pipelines.webhook_router import router as deploy_webhook_router


def import_models() -> None:
    from app.modules.chats import models as chat_models
    from app.modules.handoffs import models as handoff_models
    from app.modules.members import models as member_models
    from app.modules.notifications import models as notification_models
    from app.modules.pipelines import models as pipeline_models
    from app.modules.releases import models as release_models
    from app.modules.repositories import models as repository_models
    from app.modules.requirements import models as requirement_models
    from app.modules.reviews import models as review_models
    from app.modules.workspaces import models as workspace_models

    _ = (
        chat_models,
        handoff_models,
        member_models,
        notification_models,
        pipeline_models,
        release_models,
        repository_models,
        requirement_models,
        review_models,
        workspace_models,
    )


class RequestIdMiddleware:
    """Pure ASGI middleware so response bodies are not buffered."""

    def __init__(self, app) -> None:
        self.app = app

    async def __call__(self, scope, receive, send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        headers = {key.decode().lower(): value.decode() for key, value in scope.get("headers", [])}
        token = request_id.set(new_request_id(headers.get("x-request-id")))
        current = request_id.get()

        async def send_with_id(message) -> None:
            if message["type"] == "http.response.start":
                extra = [(b"x-request-id", current.encode())]
                message = {**message, "headers": list(message.get("headers", [])) + extra}
            await send(message)

        try:
            await self.app(scope, receive, send_with_id)
        finally:
            request_id.reset(token)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    yield
    await dispose_engine()


def create_app() -> FastAPI:
    configure_logging()
    import_models()
    settings = get_settings()
    validate_runtime_security(settings)
    app = FastAPI(title="Code Workspace", lifespan=lifespan)
    app.add_middleware(RequestIdMiddleware)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.server.cors_origins,
        allow_methods=["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
        allow_headers=[
            "Content-Type",
            "X-Request-ID",
            "X-CWM-Member",
            "X-CWM-Device-Id",
            "Authorization",
            "Mcp-Session-Id",
            "MCP-Protocol-Version",
        ],
    )

    @app.exception_handler(AppError)
    async def handle_app_error(_request: Request, exc: AppError) -> JSONResponse:
        return JSONResponse(
            status_code=exc.status_code, content={"code": exc.code, "message": exc.message}
        )

    @app.exception_handler(RequestValidationError)
    async def handle_validation(_request: Request, exc: RequestValidationError) -> JSONResponse:
        return JSONResponse(
            status_code=422,
            content={
                "code": "VALIDATION_ERROR",
                "message": "请求参数无效",
                "details": exc.errors(),
            },
        )

    @app.get("/health")
    async def health(session: AsyncSession = Depends(get_db_session)) -> dict[str, str]:
        await session.execute(text("SELECT 1"))
        return {"status": "ok"}

    app.include_router(api_router, prefix="/api")
    app.include_router(mcp_router)
    app.include_router(deploy_webhook_router)
    return app


app = create_app()
