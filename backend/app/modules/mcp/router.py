from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, Request, Response
from fastapi.responses import JSONResponse
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.context import verify_mcp_token
from app.core.runtime_info import read_app_version
from app.infra.db.session import get_db_session
from app.modules.mcp.protocol import (
    MCP_PROTOCOL_VERSION,
    SUPPORTED_PROTOCOL_VERSIONS,
    jsonrpc_error,
    jsonrpc_result,
    tool_call_result,
)
from app.modules.mcp.tools import READONLY_MCP_TOOLS, execute_mcp_tool

router = APIRouter(tags=["mcp"])


async def _handle_jsonrpc_message(
    message: Any, session: AsyncSession
) -> dict[str, Any] | None:
    if not isinstance(message, dict) or message.get("jsonrpc") != "2.0":
        return jsonrpc_error(None, -32600, "无效的 JSON-RPC 2.0 请求")

    req_id = message.get("id")
    is_notification = "id" not in message
    method = message.get("method")
    if not isinstance(method, str) or not method:
        return None if is_notification else jsonrpc_error(req_id, -32600, "缺少 method 字段")

    params = message.get("params")
    params_dict = params if isinstance(params, dict) else {}

    if method.startswith("notifications/"):
        return None

    if method == "initialize":
        requested_version = str(params_dict.get("protocolVersion") or "").strip()
        negotiated = (
            requested_version
            if requested_version in SUPPORTED_PROTOCOL_VERSIONS
            else MCP_PROTOCOL_VERSION
        )
        return jsonrpc_result(
            req_id,
            {
                "protocolVersion": negotiated,
                "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": {
                    "name": "code-workspace-manager",
                    "version": read_app_version(),
                },
            },
        )

    if method == "ping":
        return jsonrpc_result(req_id, {})

    if method == "tools/list":
        return jsonrpc_result(
            req_id,
            {"tools": [spec.to_mcp_dict() for spec in READONLY_MCP_TOOLS]},
        )

    if method == "tools/call":
        tool_name = params_dict.get("name")
        if not isinstance(tool_name, str) or not tool_name.strip():
            return jsonrpc_error(req_id, -32602, "tools/call 缺少工具名称 name")
        arguments = params_dict.get("arguments")
        if arguments is not None and not isinstance(arguments, dict):
            return jsonrpc_error(req_id, -32602, "tools/call 参数 arguments 必须为对象")
        try:
            result = await execute_mcp_tool(session, tool_name.strip(), arguments)
        except KeyError:
            return jsonrpc_error(req_id, -32601, f"未知的只读 MCP 工具：{tool_name}")
        except Exception as exc:  # pragma: no cover - defensive runtime boundary
            return jsonrpc_result(
                req_id,
                tool_call_result(f"工具执行失败：{exc}", {"error": str(exc)}, is_error=True),
            )
        return jsonrpc_result(req_id, result)

    if is_notification:
        return None
    return jsonrpc_error(req_id, -32601, f"不支持的 MCP 方法：{method}")


@router.post("/mcp", dependencies=[Depends(verify_mcp_token)])
async def mcp_post(
    request: Request,
    session: AsyncSession = Depends(get_db_session),
) -> Response:
    try:
        payload = await request.json()
    except Exception:
        return JSONResponse(
            status_code=400,
            content=jsonrpc_error(None, -32700, "JSON 解析失败"),
        )

    if isinstance(payload, list):
        if not payload:
            return JSONResponse(
                status_code=400,
                content=jsonrpc_error(None, -32600, "批量请求不能为空"),
            )
        responses: list[dict[str, Any]] = []
        for entry in payload:
            res = await _handle_jsonrpc_message(entry, session)
            if res is not None:
                responses.append(res)
        if not responses:
            return Response(status_code=202)
        return JSONResponse(content=responses)

    res = await _handle_jsonrpc_message(payload, session)
    if res is None:
        return Response(status_code=202)
    return JSONResponse(content=res)


@router.delete("/mcp", dependencies=[Depends(verify_mcp_token)])
async def mcp_delete() -> Response:
    return Response(status_code=204)


@router.get("/mcp", dependencies=[Depends(verify_mcp_token)])
async def mcp_get() -> Response:
    return Response(status_code=405, headers={"Allow": "POST, DELETE"})
