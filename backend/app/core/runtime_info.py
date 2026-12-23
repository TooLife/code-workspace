from __future__ import annotations

import json
import os
import subprocess
import tomllib
from datetime import UTC, datetime
from functools import lru_cache
from pathlib import Path
from typing import Literal

from alembic.config import Config as AlembicConfig
from alembic.script import ScriptDirectory
from pydantic import BaseModel
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

_BACKEND_ROOT = Path(__file__).resolve().parents[2]
_REPO_ROOT = Path(__file__).resolve().parents[3]
_STARTED_AT = datetime.now(UTC).isoformat().replace("+00:00", "Z")

RuntimeMode = Literal["docker", "source"]
SchemaStatus = Literal["up_to_date", "pending_migration", "unknown"]


class SystemVersionResponse(BaseModel):
    version: str
    commit: str
    runtime_mode: RuntimeMode
    repo_root: str
    pid: int | None
    started_at: str
    alembic_current: str | None
    alembic_head: str | None
    schema_status: SchemaStatus


def detect_runtime_mode() -> RuntimeMode:
    override = (os.environ.get("CWM_RUNTIME_MODE") or "").strip().lower()
    if override == "docker":
        return "docker"
    if override == "source":
        return "source"
    if Path("/.dockerenv").exists():
        return "docker"
    return "source"


def read_app_version() -> str:
    pkg_json = _REPO_ROOT / "package.json"
    if pkg_json.is_file():
        try:
            data = json.loads(pkg_json.read_text(encoding="utf-8"))
            version = str(data.get("version") or "").strip()
            if version:
                return version
        except (OSError, ValueError):
            pass
    env_version = (os.environ.get("CWM_APP_VERSION") or "").strip()
    if env_version:
        return env_version
    pyproject = _BACKEND_ROOT / "pyproject.toml"
    if pyproject.is_file():
        try:
            parsed = tomllib.loads(pyproject.read_text(encoding="utf-8"))
            project = parsed.get("project")
            if isinstance(project, dict):
                version = str(project.get("version") or "").strip()
                if version:
                    return version
        except (OSError, ValueError):
            pass
    return "0.0.0"


@lru_cache(maxsize=1)
def _cached_source_commit() -> str:
    try:
        completed = subprocess.run(
            ["git", "-C", str(_REPO_ROOT), "rev-parse", "--short", "HEAD"],
            capture_output=True,
            text=True,
            timeout=2,
            check=False,
        )
        if completed.returncode == 0:
            return completed.stdout.strip()
    except (OSError, subprocess.SubprocessError):
        pass
    return ""


def read_git_commit(mode: RuntimeMode) -> str:
    env_commit = (os.environ.get("CWM_GIT_COMMIT") or "").strip()
    if env_commit:
        return env_commit
    if mode == "docker":
        return ""
    return _cached_source_commit()


@lru_cache(maxsize=1)
def read_alembic_head() -> str | None:
    alembic_dir = _BACKEND_ROOT / "alembic"
    if not alembic_dir.is_dir():
        return None
    try:
        cfg = AlembicConfig()
        cfg.set_main_option("script_location", str(alembic_dir))
        script = ScriptDirectory.from_config(cfg)
        heads = script.get_heads()
        if not heads:
            return None
        return ",".join(heads)
    except Exception:
        return None


async def read_alembic_current(session: AsyncSession) -> str | None:
    try:
        async with session.begin_nested():
            result = await session.execute(text("SELECT version_num FROM alembic_version"))
            rows = [str(row[0]).strip() for row in result.fetchall() if row and row[0]]
            if not rows:
                return None
            return ",".join(sorted(rows))
    except SQLAlchemyError:
        return None


async def collect_system_version(session: AsyncSession) -> SystemVersionResponse:
    mode = detect_runtime_mode()
    version = read_app_version()
    commit = read_git_commit(mode)
    alembic_head = read_alembic_head()
    alembic_current = await read_alembic_current(session)

    schema_status: SchemaStatus = "unknown"
    if alembic_head and alembic_current:
        current_set = {part.strip() for part in alembic_current.split(",") if part.strip()}
        head_set = {part.strip() for part in alembic_head.split(",") if part.strip()}
        schema_status = "up_to_date" if current_set == head_set else "pending_migration"

    return SystemVersionResponse(
        version=version,
        commit=commit,
        runtime_mode=mode,
        repo_root="" if mode == "docker" else str(_REPO_ROOT.resolve()),
        pid=None if mode == "docker" else os.getpid(),
        started_at=_STARTED_AT,
        alembic_current=alembic_current,
        alembic_head=alembic_head,
        schema_status=schema_status,
    )
