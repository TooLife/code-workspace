from __future__ import annotations

import re

from app.core.exceptions import AppError

_VERSION = re.compile(r"^V?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$", re.IGNORECASE)
_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
DEFAULT_BASELINE = "V1.9.12"


def version_parts(value: str) -> tuple[int, int, int]:
    match = _VERSION.fullmatch(value.strip())
    if match is None:
        raise AppError("版本号格式应为 V1.9.12")
    major, minor, patch = (int(part) for part in match.groups())
    if patch > 99:
        raise AppError("版本号末段须在 0 到 99 之间")
    return major, minor, patch


def format_version(parts: tuple[int, int, int]) -> str:
    return f"V{parts[0]}.{parts[1]}.{parts[2]}"


def normalize_version(value: str) -> str:
    return format_version(version_parts(value))


def next_version(name: str) -> str:
    major, minor, patch = version_parts(name)
    if patch == 99:
        return f"V{major}.{minor + 1}.0"
    return f"V{major}.{minor}.{patch + 1}"


def is_version_name(value: str) -> bool:
    try:
        version_parts(value)
    except AppError:
        return False
    return True


def is_date_name(value: str) -> bool:
    if _DATE.fullmatch(value.strip()) is None:
        return False
    try:
        normalize_release_date(value.strip())
    except AppError:
        return False
    return True


def later_version(current: str, candidate: str) -> str:
    if version_parts(candidate) > version_parts(current):
        return normalize_version(candidate)
    return normalize_version(current)


def normalize_release_date(value: str | None) -> str | None:
    if value is None or value == "":
        return None
    if _DATE.fullmatch(value) is None:
        raise AppError("请选择有效的发布日期")
    year, month, day = (int(part) for part in value.split("-"))
    try:
        from datetime import date

        parsed = date(year, month, day)
    except ValueError as error:
        raise AppError("请选择有效的发布日期") from error
    if parsed.isoformat() != value:
        raise AppError("请选择有效的发布日期")
    return value
