from __future__ import annotations

import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from sqlalchemy import text

from app.api.router import api_router
from app.core.config import get_settings, validate_runtime_security
from app.core.exceptions import AppError
from app.core.logging import configure_logging, new_request_id, request_id
from app.infra.db.session import dispose_engine, get_db_session

log = logging.getLogger(__name__)


def import_models() -> None:
    from app.modules.chats import models as chat_models
    from app.modules.notifications import models as notification_models
    from app.modules.releases import models as release_models
    from app.modules.repositories import models as repository_models
    from app.modules.requirements import models as requirement_models
    from app.modules.reviews import models as review_models
    from app.modules.workspaces import models as workspace_models

    _ = (
        chat_models,
        notification_models,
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
    import_models()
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
        allow_headers=["Content-Type", "X-Request-ID"],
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
    async def health() -> dict[str, str]:
        session_gen = get_db_session()
        session = await session_gen.__anext__()
        try:
            await session.execute(text("SELECT 1"))
        finally:
            await session_gen.aclose()
        return {"status": "ok"}

    app.include_router(api_router, prefix="/api")
    return app


app = create_app()
