from __future__ import annotations

import re
import struct
from urllib.parse import quote

from app.core.exceptions import AppError

# 单张对话图片硬上限 5MB；单条消息最多关联 5 张图片
MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024
MAX_ATTACHMENTS_PER_MESSAGE = 5

ALLOWED_IMAGE_MIMES = frozenset({"image/png", "image/jpeg", "image/webp", "image/gif"})

_MIME_DEFAULT_EXT: dict[str, str] = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/webp": ".webp",
    "image/gif": ".gif",
}

_JPEG_SOF_MARKERS = frozenset(
    {
        0xC0,
        0xC1,
        0xC2,
        0xC3,
        0xC5,
        0xC6,
        0xC7,
        0xC9,
        0xCA,
        0xCB,
        0xCD,
        0xCE,
        0xCF,
    }
)


def _parse_png_dimensions(data: bytes) -> tuple[int, int]:
    if len(data) < 24 or data[12:16] != b"IHDR":
        return 0, 0
    width, height = struct.unpack(">II", data[16:24])
    return int(width), int(height)


def _parse_gif_dimensions(data: bytes) -> tuple[int, int]:
    if len(data) < 10:
        return 0, 0
    width, height = struct.unpack("<HH", data[6:10])
    return int(width), int(height)


def _parse_webp_dimensions(data: bytes) -> tuple[int, int]:
    if len(data) < 16:
        return 0, 0
    chunk = data[12:16]
    if chunk == b"VP8X" and len(data) >= 30:
        width = int.from_bytes(data[24:27], "little") + 1
        height = int.from_bytes(data[27:30], "little") + 1
        return width, height
    if chunk == b"VP8L" and len(data) >= 25 and data[20] == 0x2F:
        bits = struct.unpack("<I", data[21:25])[0]
        width = (bits & 0x3FFF) + 1
        height = ((bits >> 14) & 0x3FFF) + 1
        return int(width), int(height)
    if chunk == b"VP8 " and len(data) >= 30 and data[23:26] == b"\x9d\x01\x2a":
        raw_w, raw_h = struct.unpack("<HH", data[26:30])
        return int(raw_w & 0x3FFF), int(raw_h & 0x3FFF)
    return 0, 0


def _parse_jpeg_dimensions(data: bytes) -> tuple[int, int]:
    pos = 2
    total = len(data)
    while pos + 4 <= total:
        if data[pos] != 0xFF:
            pos += 1
            continue
        while pos < total and data[pos] == 0xFF:
            pos += 1
        if pos >= total:
            break
        marker = data[pos]
        pos += 1
        if marker in (0xD8, 0xD9, 0x01) or (0xD0 <= marker <= 0xD7):
            continue
        if pos + 2 > total:
            break
        segment_len = struct.unpack(">H", data[pos : pos + 2])[0]
        if segment_len < 2 or pos + segment_len > total:
            break
        if marker in _JPEG_SOF_MARKERS and segment_len >= 7:
            height, width = struct.unpack(">HH", data[pos + 3 : pos + 7])
            return int(width), int(height)
        pos += segment_len
    return 0, 0


def inspect_image_bytes(data: bytes) -> tuple[str, int, int]:
    """Verify image payload via Magic Bytes and return (mime_type, width, height)."""
    if not data:
        raise AppError("图片内容为空", code="EMPTY_ATTACHMENT", status_code=400)
    if len(data) > MAX_ATTACHMENT_BYTES:
        raise AppError(
            "单张图片不能超过 5MB，请压缩或裁剪后重试",
            code="ATTACHMENT_TOO_LARGE",
            status_code=413,
        )

    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        width, height = _parse_png_dimensions(data)
        return "image/png", width, height
    if data.startswith(b"\xff\xd8\xff"):
        width, height = _parse_jpeg_dimensions(data)
        return "image/jpeg", width, height
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        width, height = _parse_webp_dimensions(data)
        return "image/webp", width, height
    if data.startswith((b"GIF87a", b"GIF89a")):
        width, height = _parse_gif_dimensions(data)
        return "image/gif", width, height

    raise AppError(
        "仅支持 PNG、JPEG、WebP、GIF 格式的位图图片（不支持 SVG 或其他文件类型）",
        code="UNSUPPORTED_IMAGE_FORMAT",
        status_code=400,
    )


def sanitize_filename(raw_name: str | None, mime_type: str) -> str:
    ext = _MIME_DEFAULT_EXT.get(mime_type, ".png")
    if not raw_name:
        return f"pasted-image{ext}"
    # 只取路径末段并清除控制字符与危险引号
    base = raw_name.replace("\\", "/").rsplit("/", 1)[-1]
    cleaned = re.sub(r'[\x00-\x1f\x7f"<>|:*?]+', "", base).strip().strip(".")
    if not cleaned:
        return f"pasted-image{ext}"
    if "." not in cleaned:
        cleaned = f"{cleaned}{ext}"
    return cleaned[:200]


def build_content_disposition(filename: str) -> str:
    ascii_fallback = re.sub(r"[^A-Za-z0-9._-]+", "_", filename).strip("_") or "image"
    encoded = quote(filename, safe="")
    return f"inline; filename=\"{ascii_fallback}\"; filename*=UTF-8''{encoded}"
