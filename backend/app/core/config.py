from __future__ import annotations

import os
import re
from functools import lru_cache
from pathlib import Path
from typing import Literal

import yaml
from dotenv import load_dotenv
from pydantic import BaseModel, ConfigDict, Field

_ENV_PATTERN = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}")
_REPO_ROOT = Path(__file__).resolve().parents[3]


class ServerConfig(BaseModel):
    app_env: Literal["development", "test", "production"] = "development"
    host: str = "0.0.0.0"
    port: int = 8000
    cors_origins: list[str] = Field(default_factory=lambda: ["http://127.0.0.1:5173"])


class StorageConfig(BaseModel):
    postgres_dsn: str = "postgresql+asyncpg://postgres:postgres@127.0.0.1:5433/cwm"


class SecurityConfig(BaseModel):
    secret_key: str = ""
    team_token: str = ""
    mcp_token: str = ""
    webhook_token: str = ""


class AppConfig(BaseModel):
    model_config = ConfigDict(extra="ignore")

    server: ServerConfig = Field(default_factory=ServerConfig)
    storage: StorageConfig = Field(default_factory=StorageConfig)
    security: SecurityConfig = Field(default_factory=SecurityConfig)


def _expand(value: object) -> object:
    if isinstance(value, str):

        def replace(match: re.Match[str]) -> str:
            name, default = match.group(1), match.group(2)
            found = os.environ.get(name)
            if found is None or found == "":
                return "" if default is None else default
            return found

        return _ENV_PATTERN.sub(replace, value)
    if isinstance(value, dict):
        return {key: _expand(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_expand(item) for item in value]
    return value


def load_config() -> AppConfig:
    load_dotenv(_REPO_ROOT / ".env", override=False)
    selected = os.environ.get("CWM_CONFIG_PATH")
    if selected:
        path = Path(selected)
    elif (_REPO_ROOT / "config.yaml").is_file():
        path = _REPO_ROOT / "config.yaml"
    else:
        path = _REPO_ROOT / "config.example.yaml"
    raw: object = {}
    if path.is_file():
        raw = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    if not isinstance(raw, dict):
        raw = {}
    config = AppConfig.model_validate(_expand(raw))
    override = os.environ.get("POSTGRES_DSN") or os.environ.get("CWM_POSTGRES_DSN")
    if override:
        config = config.model_copy(update={"storage": StorageConfig(postgres_dsn=override)})
    env = os.environ.get("APP_ENV")
    if env in {"development", "test", "production"}:
        config = config.model_copy(
            update={"server": config.server.model_copy(update={"app_env": env})}
        )
    secret_override = os.environ.get("CWM_SECRET_KEY")
    team_token_override = os.environ.get("CWM_TEAM_TOKEN")
    mcp_token_override = os.environ.get("CWM_MCP_TOKEN")
    webhook_token_override = os.environ.get("CWM_WEBHOOK_TOKEN")
    security_updates: dict[str, str] = {}
    if secret_override:
        security_updates["secret_key"] = secret_override
    if team_token_override is not None:
        security_updates["team_token"] = team_token_override.strip()
    if mcp_token_override is not None:
        security_updates["mcp_token"] = mcp_token_override.strip()
    if webhook_token_override is not None:
        security_updates["webhook_token"] = webhook_token_override.strip()
    if security_updates:
        config = config.model_copy(
            update={"security": config.security.model_copy(update=security_updates)}
        )
    return config


def validate_runtime_security(config: AppConfig) -> None:
    if config.server.app_env != "production":
        return
    if any(origin.strip() == "*" for origin in config.server.cors_origins):
        raise ValueError("生产环境禁止在 cors_origins 中配置通配符 *")
    if not config.security.secret_key.strip():
        raise ValueError("生产环境必须配置 security.secret_key（或环境变量 CWM_SECRET_KEY）")


@lru_cache
def get_settings() -> AppConfig:
    return load_config()
