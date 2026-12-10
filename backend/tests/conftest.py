from __future__ import annotations

import os

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

os.environ["APP_ENV"] = "test"
os.environ["CWM_POSTGRES_DSN"] = "sqlite+aiosqlite:///file:cwmtest?mode=memory&cache=shared&uri=true"
os.environ["CWM_CONFIG_PATH"] = os.environ.get("CWM_CONFIG_PATH", "/nonexistent-cwm-config.yaml")

from app.core.config import get_settings
from app.infra.db.base import Base
from app.infra.db.session import get_engine, reset_engine
from app.main import create_app, import_models


@pytest.fixture
async def client():
    get_settings.cache_clear()
    reset_engine()
    import_models()
    engine = get_engine()
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.drop_all)
        await connection.run_sync(Base.metadata.create_all)
    app = create_app()
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as http:
        yield http
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.drop_all)
    await engine.dispose()
    reset_engine()
    get_settings.cache_clear()


@pytest.fixture
def session_maker() -> async_sessionmaker[AsyncSession]:
    return async_sessionmaker(get_engine(), expire_on_commit=False)
