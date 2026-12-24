from __future__ import annotations

from collections.abc import AsyncIterator

from sqlalchemy import event
from sqlalchemy.engine import URL, make_url
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool, StaticPool

from app.core.config import get_settings

_engine = None
_session_factory: async_sessionmaker[AsyncSession] | None = None

# 文件型 SQLite 并发锁等待阈值（毫秒）与驱动超时（秒），避免并发读写直接触发 database is locked
_SQLITE_BUSY_TIMEOUT_MS = 5000
_SQLITE_CONNECT_TIMEOUT_SECONDS = 30


def is_memory_sqlite_url(dsn: str) -> bool:
    """判断 DSN 是否为纯内存 SQLite（仅内存库需要 StaticPool 保持单连接不销毁）。"""
    url: URL = make_url(dsn)
    if url.get_backend_name() != "sqlite":
        return False
    database = (url.database or "").strip()
    if not database or database == ":memory:":
        return True
    mode = url.query.get("mode")
    if mode == "memory" or (isinstance(mode, tuple) and "memory" in mode):
        return True
    return "mode=memory" in database


def _configure_file_sqlite_pragmas(dbapi_connection, _connection_record) -> None:
    cursor = dbapi_connection.cursor()
    try:
        cursor.execute(f"PRAGMA busy_timeout={_SQLITE_BUSY_TIMEOUT_MS}")
        cursor.execute("PRAGMA journal_mode=WAL")
        cursor.execute("PRAGMA synchronous=NORMAL")
    finally:
        cursor.close()


def get_engine():
    global _engine, _session_factory
    if _engine is None:
        dsn = get_settings().storage.postgres_dsn
        url = make_url(dsn)
        is_sqlite = url.get_backend_name() == "sqlite"
        is_memory_sqlite = is_sqlite and is_memory_sqlite_url(dsn)
        kwargs: dict = {"pool_pre_ping": True}
        if is_memory_sqlite:
            kwargs = {"poolclass": StaticPool, "connect_args": {"check_same_thread": False}}
        elif is_sqlite:
            # 文件型 SQLite 禁止使用 StaticPool：单连接共享会让并发读会话退出时的 rollback
            # 静默回滚同一连接上正在 flush/commit 的写事务。NullPool 为每个 AsyncSession 隔离独立连接。
            kwargs = {
                "poolclass": NullPool,
                "connect_args": {
                    "check_same_thread": False,
                    "timeout": _SQLITE_CONNECT_TIMEOUT_SECONDS,
                },
            }
        _engine = create_async_engine(dsn, **kwargs)
        if is_sqlite and not is_memory_sqlite:
            event.listen(_engine.sync_engine, "connect", _configure_file_sqlite_pragmas)
        _session_factory = async_sessionmaker(_engine, expire_on_commit=False)
    return _engine


def session_factory() -> async_sessionmaker[AsyncSession]:
    get_engine()
    assert _session_factory is not None
    return _session_factory


async def get_db_session() -> AsyncIterator[AsyncSession]:
    factory = session_factory()
    async with factory() as session:
        yield session


async def dispose_engine() -> None:
    global _engine, _session_factory
    if _engine is not None:
        await _engine.dispose()
    _engine = None
    _session_factory = None


def reset_engine() -> None:
    """Tests replace the DSN and must not reuse a cached engine."""
    global _engine, _session_factory
    _engine = None
    _session_factory = None
