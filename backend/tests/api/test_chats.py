from __future__ import annotations

import asyncio

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import text
from sqlalchemy.pool import NullPool

from app.core.config import get_settings
from app.infra.db.base import Base
from app.infra.db.session import dispose_engine, get_engine, is_memory_sqlite_url, reset_engine
from app.main import create_app, import_models


@pytest.mark.anyio
async def test_chat_session_lifecycle_and_action_card_persistence(client):
    created = await client.post("/api/chats", json={"title": "需求排期协作"})
    assert created.status_code == 201
    session = created.json()
    session_id = session["id"]
    assert session["title"] == "需求排期协作"

    user_msg = await client.post(
        f"/api/chats/{session_id}/messages",
        json={
            "role": "user",
            "content_md": "帮我创建需求 #41001 并排期到 2026-12-25",
            "mentions": [{"type": "repository", "id": "repo-1", "label": "supply-goods-ms"}],
        },
    )
    assert user_msg.status_code == 201
    assert user_msg.json()["seq"] == 1
    assert user_msg.json()["mentions"][0]["label"] == "supply-goods-ms"

    assistant_msg = await client.post(
        f"/api/chats/{session_id}/messages",
        json={
            "role": "assistant",
            "content_md": "已为你整理好创建需求提案，请确认参数后执行。",
            "steps": [
                {
                    "id": "step-1",
                    "kind": "tool",
                    "title": "查询仓库列表",
                    "subtitle": "Repository Catalog",
                    "duration_ms": 420,
                    "status": "completed",
                    "summary": "已核对 2 个已登记仓库",
                }
            ],
            "action_cards": [
                {
                    "intent": "create_requirement",
                    "title": "创建需求 #41001",
                    "payload": {"key": "#41001", "title": "订单限流改造"},
                    "preview": {"repository_count": 1},
                }
            ],
        },
    )
    assert assistant_msg.status_code == 201
    body = assistant_msg.json()
    assert body["seq"] == 2
    assert len(body["action_cards"]) == 1
    card_id = body["action_cards"][0]["id"]
    assert body["action_cards"][0]["status"] == "pending"

    updated_card = await client.patch(
        f"/api/chats/actions/{card_id}",
        json={
            "status": "succeeded",
            "result": {"id": "req-41001", "href": "/requirements/req-41001"},
        },
    )
    assert updated_card.status_code == 200
    assert updated_card.json()["status"] == "succeeded"
    assert updated_card.json()["result"]["href"] == "/requirements/req-41001"

    fetched = await client.get(f"/api/chats/{session_id}")
    assert fetched.status_code == 200
    detail = fetched.json()
    assert len(detail["messages"]) == 2
    assert detail["messages"][1]["action_cards"][0]["status"] == "succeeded"

    searched = await client.get("/api/chats", params={"q": "排期"})
    assert searched.status_code == 200
    assert searched.json()["total"] == 1
    assert searched.json()["items"][0]["id"] == session_id

    renamed = await client.patch(f"/api/chats/{session_id}", json={"title": "已完成排期", "pinned": True})
    assert renamed.status_code == 200
    assert renamed.json()["title"] == "已完成排期"
    assert renamed.json()["pinned"] is True

    deleted = await client.delete(f"/api/chats/{session_id}")
    assert deleted.status_code == 204
    missing = await client.get(f"/api/chats/{session_id}")
    assert missing.status_code == 404


@pytest.mark.anyio
async def test_chat_turn_execution_rejected_on_fastapi_backend(client):
    created = await client.post("/api/chats", json={"title": "边界测试"})
    session_id = created.json()["id"]
    res = await client.post(f"/api/chats/{session_id}/turns", json={"content": "hello"})
    assert res.status_code == 409
    assert res.json()["code"] == "LOCAL_EXECUTION_REQUIRED"


@pytest.mark.anyio
async def test_chat_action_cards_accept_delete_intents(client):
    created = await client.post("/api/chats", json={"title": "删除操作卡片"})
    session_id = created.json()["id"]
    msg = await client.post(
        f"/api/chats/{session_id}/messages",
        json={
            "role": "assistant",
            "content_md": "已整理删除确认卡片。",
            "action_cards": [
                {
                    "intent": "delete_requirement",
                    "title": "取消需求 #41001",
                    "payload": {"requirement_id": "req-1", "mode": "cancel"},
                    "preview": {"requirement_key": "#41001"},
                },
                {
                    "intent": "delete_workspace",
                    "title": "移除 Workspace 本机副本：ws-demo",
                    "payload": {
                        "workspace_id": "ws-1",
                        "slug": "ws-demo",
                        "remove_local": True,
                        "delete_definition": False,
                    },
                    "preview": {"mounted_here": True},
                },
            ],
        },
    )
    assert msg.status_code == 201
    intents = [card["intent"] for card in msg.json()["action_cards"]]
    assert intents == ["delete_requirement", "delete_workspace"]

    trace_msg = await client.post(
        f"/api/chats/{session_id}/messages",
        json={
            "role": "assistant",
            "content_md": "已通过 MCP 与工具完成核查。",
            "steps": [
                {
                    "id": "s-1",
                    "kind": "thinking",
                    "title": "意图分析与规划",
                    "subtitle": "glm-5.3-flash",
                    "duration_ms": 1200,
                    "status": "completed",
                    "summary": "先查版本排期再查库表",
                    "detail": "完整思考链路",
                },
                {
                    "id": "s-2",
                    "kind": "tool",
                    "title": "查询需求列表",
                    "subtitle": "Requirements",
                    "tool_name": "search_requirements",
                    "duration_ms": 42,
                    "status": "completed",
                    "summary": "命中 10 条需求",
                    "detail": '{"args":{"release_date":"2026-12-10"}}',
                },
                {
                    "id": "s-3",
                    "kind": "mcp",
                    "title": "查询库表结构",
                    "subtitle": "erp-mysql-test",
                    "server_name": "erp-mysql-test",
                    "tool_name": "get_schema_info",
                    "duration_ms": 210,
                    "status": "completed",
                    "summary": "读取 3 列定义",
                    "detail": '{"args":{"table":"bas_goods"},"result":{"columns":3}}',
                },
            ],
        },
    )
    assert trace_msg.status_code == 201
    kinds = [step["kind"] for step in trace_msg.json()["steps"]]
    assert kinds == ["thinking", "tool", "mcp"]
    assert trace_msg.json()["steps"][2]["server_name"] == "erp-mysql-test"
    assert trace_msg.json()["steps"][2]["tool_name"] == "get_schema_info"


@pytest.mark.anyio
async def test_chat_action_cards_accept_update_intents(client):
    created = await client.post("/api/chats", json={"title": "更新操作卡片"})
    session_id = created.json()["id"]
    msg = await client.post(
        f"/api/chats/{session_id}/messages",
        json={
            "role": "assistant",
            "content_md": "已整理更新确认卡片。",
            "action_cards": [
                {
                    "intent": "update_requirement",
                    "title": "更新需求 #41001",
                    "payload": {"requirement_id": "req-1", "title": "新标题"},
                    "preview": {"changes": [{"field": "title", "label": "需求标题"}]},
                },
                {
                    "intent": "update_workspace",
                    "title": "更新 Workspace：ws-demo",
                    "payload": {"workspace_id": "ws-1", "slug": "ws-demo", "sync_local": True},
                    "preview": {"mounted_here": True},
                },
                {
                    "intent": "update_release",
                    "title": "更新版本 V1.9.25",
                    "payload": {"release_id": "rel-1", "release_date": "2026-12-24"},
                    "preview": {"merged": False},
                },
                {
                    "intent": "update_repository",
                    "title": "更新仓库：orders-ms",
                    "payload": {"repository_id": "repo-1", "commit_compare_branch": "main"},
                    "preview": {"alias": "orders-ms"},
                },
            ],
        },
    )
    assert msg.status_code == 201
    intents = [card["intent"] for card in msg.json()["action_cards"]]
    assert intents == [
        "update_requirement",
        "update_workspace",
        "update_release",
        "update_repository",
    ]


@pytest.mark.anyio
async def test_chat_action_cards_accept_task_plan_intent(client):
    created = await client.post("/api/chats", json={"title": "多步任务计划"})
    session_id = created.json()["id"]
    msg = await client.post(
        f"/api/chats/{session_id}/messages",
        json={
            "role": "assistant",
            "content_md": "已为你编排多步任务执行计划。",
            "action_cards": [
                {
                    "intent": "task_plan",
                    "title": "创建需求 D-022 并生成本地 Workspace",
                    "payload": {
                        "summary": "1. 创建需求 D-022 → 2. 生成本地 Workspace 并挂载",
                        "tasks": [
                            {
                                "id": "t1",
                                "intent": "create_requirement",
                                "title": "创建需求 D-022",
                                "depends_on": [],
                                "status": "pending",
                                "payload": {"key": "D-022", "title": "零售限价策略调整"},
                                "preview": {},
                                "result": {},
                                "error_message": "",
                            },
                            {
                                "id": "t2",
                                "intent": "create_workspace",
                                "title": "生成本地 Workspace 并挂载：requirement-d-022",
                                "depends_on": ["t1"],
                                "status": "pending",
                                "payload": {
                                    "slug": "requirement-d-022",
                                    "kind": "local",
                                    "requirement_ref": "$task:t1",
                                },
                                "preview": {},
                                "result": {},
                                "error_message": "",
                            },
                        ],
                    },
                    "preview": {"task_count": 2, "has_local_step": True},
                }
            ],
        },
    )
    assert msg.status_code == 201
    card = msg.json()["action_cards"][0]
    assert card["intent"] == "task_plan"
    assert len(card["payload"]["tasks"]) == 2

    patched = await client.patch(
        f"/api/chats/actions/{card['id']}",
        json={
            "status": "succeeded",
            "result": {
                "completed_count": 2,
                "total_count": 2,
                "links": [
                    {"href": "/requirements/req-1", "label": "查看需求 D-022"},
                    {"href": "/workspaces/ws-1", "label": "查看 Workspace requirement-d-022"},
                ],
            },
        },
    )
    assert patched.status_code == 200
    assert patched.json()["status"] == "succeeded"
    assert patched.json()["result"]["completed_count"] == 2


async def test_chat_action_cards_support_workflow_intents(client):
    created = await client.post("/api/chats", json={"title": "L3 工作流闭环验证"})
    assert created.status_code == 201
    sid = created.json()["id"]

    msg = await client.post(
        f"/api/chats/{sid}/messages",
        json={
            "role": "assistant",
            "content_md": "已整理 4 张关键动作确认卡片。",
            "action_cards": [
                {
                    "intent": "open_workspace_tool",
                    "title": "用 Cursor Agent 打开 requirement-d-023",
                    "payload": {
                        "workspace_id": "ws-1",
                        "workspace_slug": "requirement-d-023",
                        "ide": "cursor-agent",
                    },
                    "preview": {"directory": "/tmp/ws/cw-requirement-d-023"},
                },
                {
                    "intent": "archive_release",
                    "title": "归档版本 V1.9.25",
                    "payload": {"release_id": "rel-1", "release_name": "V1.9.25"},
                    "preview": {"requirement_count": 3, "workspace_count": 2},
                },
                {
                    "intent": "send_notification",
                    "title": "发送 V1.9.25 版本审查通知",
                    "payload": {
                        "kind": "review",
                        "release_id": "rel-1",
                        "release_name": "V1.9.25",
                        "token": "tok-1",
                        "confirm_stale": False,
                        "confirm_repeat": False,
                    },
                    "preview": {"platform": "wecom", "stale": True, "already_sent": False},
                },
                {
                    "intent": "manage_repository_group",
                    "title": "创建仓库分组：ERP价格模块",
                    "payload": {
                        "action": "create",
                        "name": "ERP价格模块",
                        "members": [
                            {
                                "repository_id": "repo-1",
                                "alias": "ms-price",
                                "is_primary": True,
                            }
                        ],
                    },
                    "preview": {"member_aliases": ["ms-price"]},
                },
            ],
        },
    )
    assert msg.status_code == 201
    saved_cards = msg.json()["action_cards"]
    assert [card["intent"] for card in saved_cards] == [
        "open_workspace_tool",
        "archive_release",
        "send_notification",
        "manage_repository_group",
    ]

    detail = await client.get(f"/api/chats/{sid}")
    assert detail.status_code == 200
    reloaded_cards = detail.json()["messages"][0]["action_cards"]
    assert len(reloaded_cards) == 4
    assert reloaded_cards[2]["preview"]["stale"] is True
    assert reloaded_cards[3]["payload"]["name"] == "ERP价格模块"


@pytest.mark.anyio
async def test_chat_session_compaction_and_mcp_action_card(client):
    created = await client.post("/api/chats", json={"title": "压缩与 MCP"})
    assert created.status_code == 201
    sid = created.json()["id"]
    assert created.json()["summary_md"] == ""
    assert created.json()["summary_upto_seq"] == 0
    assert created.json()["compacted_at"] is None

    patched = await client.patch(
        f"/api/chats/{sid}",
        json={"summary_md": "### 核心实体与上下文\n- 需求 #39001", "summary_upto_seq": 12},
    )
    assert patched.status_code == 200
    body = patched.json()
    assert body["summary_md"] == "### 核心实体与上下文\n- 需求 #39001"
    assert body["summary_upto_seq"] == 12
    assert body["compacted_at"] is not None

    msg = await client.post(
        f"/api/chats/{sid}/messages",
        json={
            "role": "assistant",
            "content_md": "已整理 MCP 写操作确认卡片。",
            "action_cards": [
                {
                    "intent": "call_mcp_tool",
                    "title": "调用 MCP 工具 Jira / create_ticket",
                    "payload": {
                        "server_id": "jira",
                        "tool_name": "create_ticket",
                        "arguments": {"title": "补齐监控"},
                    },
                    "preview": {"server_name": "Jira", "tool_name": "create_ticket"},
                }
            ],
        },
    )
    assert msg.status_code == 201
    assert msg.json()["action_cards"][0]["intent"] == "call_mcp_tool"

    detail = await client.get(f"/api/chats/{sid}")
    assert detail.status_code == 200
    assert detail.json()["summary_upto_seq"] == 12
    assert detail.json()["messages"][0]["action_cards"][0]["intent"] == "call_mcp_tool"


@pytest.mark.anyio
async def test_chat_message_search_sql_pushdown(client):
    s1 = (await client.post("/api/chats", json={"title": "订单状态机设计"})).json()["id"]
    s2 = (await client.post("/api/chats", json={"title": "库存扣减排查"})).json()["id"]

    await client.post(
        f"/api/chats/{s1}/messages",
        json={
            "role": "assistant",
            "content_md": "订单状态机最终决定采用 PAID -> SHIPPED -> COMPLETED 不可逆迁移。",
        },
    )
    await client.post(
        f"/api/chats/{s2}/messages",
        json={"role": "user", "content_md": "请排查 Redis 库存扣减超卖问题"},
    )

    res = await client.get("/api/chats/messages/search", params={"q": "订单状态机"})
    assert res.status_code == 200
    payload = res.json()
    assert payload["total"] == 1
    assert len(payload["items"]) == 1
    assert payload["items"][0]["session_id"] == s1
    assert payload["items"][0]["session_title"] == "订单状态机设计"
    assert "PAID -> SHIPPED" in payload["items"][0]["snippet"]

    scoped = await client.get(
        "/api/chats/messages/search", params={"q": "订单状态机", "session_id": s2}
    )
    assert scoped.status_code == 200
    assert scoped.json()["total"] == 0
    assert scoped.json()["items"] == []


@pytest.mark.anyio
async def test_chat_search_escapes_like_wildcards_terminal_card_guard_and_bulk_delete(client):
    s1 = await client.post("/api/chats", json={"title": "100%_覆盖率核对"})
    s2 = await client.post("/api/chats", json={"title": "100xx覆盖率核对"})
    assert s1.status_code == 201
    assert s2.status_code == 201
    sid1 = s1.json()["id"]

    searched = await client.get("/api/chats", params={"q": "100%_"})
    assert searched.status_code == 200
    titles = [item["title"] for item in searched.json()["items"]]
    assert titles == ["100%_覆盖率核对"]

    msg = await client.post(
        f"/api/chats/{sid1}/messages",
        json={
            "role": "assistant",
            "content_md": "两张待确认卡片。",
            "action_cards": [
                {
                    "intent": "create_requirement",
                    "title": "卡片一",
                    "payload": {"key": "D-901", "title": "示例一"},
                    "preview": {},
                },
                {
                    "intent": "create_requirement",
                    "title": "卡片二",
                    "payload": {"key": "D-902", "title": "示例二"},
                    "preview": {},
                },
            ],
        },
    )
    assert msg.status_code == 201
    card1, card2 = msg.json()["action_cards"]

    done1 = await client.patch(f"/api/chats/actions/{card1['id']}", json={"status": "succeeded"})
    assert done1.status_code == 200
    reopen1 = await client.patch(f"/api/chats/actions/{card1['id']}", json={"status": "pending"})
    assert reopen1.status_code == 409
    assert reopen1.json()["code"] == "ACTION_CARD_FINAL"

    cancel2 = await client.patch(f"/api/chats/actions/{card2['id']}", json={"status": "cancelled"})
    assert cancel2.status_code == 200
    reopen2 = await client.patch(f"/api/chats/actions/{card2['id']}", json={"status": "executing"})
    assert reopen2.status_code == 409
    assert reopen2.json()["code"] == "ACTION_CARD_FINAL"

    deleted = await client.delete(f"/api/chats/{sid1}")
    assert deleted.status_code == 204
    assert (await client.get(f"/api/chats/{sid1}")).status_code == 404
    assert (await client.get(f"/api/chats/actions/{card1['id']}")).status_code == 404


@pytest.mark.anyio
async def test_chat_action_cards_accept_upsert_mcp_server_intent(client):
    created = await client.post("/api/chats", json={"title": "配置本机 MCP"})
    session_id = created.json()["id"]
    msg = await client.post(
        f"/api/chats/{session_id}/messages",
        json={
            "role": "assistant",
            "content_md": "已生成 MCP 配置确认卡片。",
            "action_cards": [
                {
                    "intent": "upsert_mcp_server",
                    "title": "添加本机 MCP Server：erp-mysql-test",
                    "payload": {
                        "id": "erp-mysql-test",
                        "name": "erp-mysql-test",
                        "transport": "stdio",
                        "command": "uvx",
                        "args": ["--from", "mysql-mcp-server", "mysql_mcp_server"],
                    },
                    "preview": {
                        "id": "erp-mysql-test",
                        "transport": "stdio",
                        "masked_env": {"MYSQL_PASSWORD": "••••••••"},
                    },
                }
            ],
        },
    )
    assert msg.status_code == 201
    cards = msg.json()["action_cards"]
    assert len(cards) == 1
    assert cards[0]["intent"] == "upsert_mcp_server"


def _make_minimal_png(width: int = 320, height: int = 200) -> bytes:
    import struct
    import zlib

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)

    def chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IEND", b"")


def _make_minimal_gif(width: int = 64, height: int = 48) -> bytes:
    import struct

    return b"GIF89a" + struct.pack("<HH", width, height) + b"\x00\x00\x00;"


@pytest.mark.anyio
async def test_chat_attachment_lifecycle_vision_summary_and_security(client, session_maker):
    from datetime import timedelta

    from sqlalchemy import update

    from app.infra.db.base import utcnow
    from app.modules.chats.models import ChatAttachmentModel

    png_bytes = _make_minimal_png(1440, 900)
    # 1. 新对话未创建 session 前先上传草稿图
    uploaded = await client.post(
        "/api/chats/attachments?filename=报错截图.png",
        content=png_bytes,
        headers={"Content-Type": "image/png"},
    )
    assert uploaded.status_code == 201
    att = uploaded.json()
    assert att["mime_type"] == "image/png"
    assert att["width"] == 1440
    assert att["height"] == 900
    assert att["size_bytes"] == len(png_bytes)
    assert att["filename"] == "报错截图.png"
    assert att["vision_summary"] == ""
    assert att["url"] == f"/api/chats/attachments/{att['id']}"

    # 2. 原图下载、安全头与 ETag 304
    downloaded = await client.get(att["url"])
    assert downloaded.status_code == 200
    assert downloaded.content == png_bytes
    assert downloaded.headers["content-type"] == "image/png"
    assert downloaded.headers["x-content-type-options"] == "nosniff"
    assert "immutable" in downloaded.headers["cache-control"]
    etag = downloaded.headers["etag"]
    not_modified = await client.get(att["url"], headers={"If-None-Match": etag})
    assert not_modified.status_code == 304

    # 3. 拒绝伪装 SVG 与超限 5MB
    svg_rejected = await client.post(
        "/api/chats/attachments?filename=evil.png",
        content=b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
        headers={"Content-Type": "image/png"},
    )
    assert svg_rejected.status_code == 400
    assert svg_rejected.json()["code"] == "UNSUPPORTED_IMAGE_FORMAT"

    too_big = await client.post(
        "/api/chats/attachments?filename=huge.png",
        content=b"\x89PNG\r\n\x1a\n" + b"\x00" * (5 * 1024 * 1024 + 1),
        headers={"Content-Type": "image/png"},
    )
    assert too_big.status_code == 413
    assert too_big.json()["code"] == "ATTACHMENT_TOO_LARGE"

    # 4. 创建会话并以纯图片（无文字）绑定消息
    session_id = (await client.post("/api/chats", json={"title": "图片排查"})).json()["id"]
    msg = await client.post(
        f"/api/chats/{session_id}/messages",
        json={"role": "user", "content_md": "", "attachment_ids": [att["id"]]},
    )
    assert msg.status_code == 201
    msg_data = msg.json()
    assert msg_data["content_md"] == ""
    assert len(msg_data["attachments"]) == 1
    assert msg_data["attachments"][0]["id"] == att["id"]
    assert "data" not in msg_data["attachments"][0]

    # 5. 已绑定历史图不可重复绑定也不可单独删除
    dup_bind = await client.post(
        f"/api/chats/{session_id}/messages",
        json={"role": "user", "content_md": "重复绑定", "attachment_ids": [att["id"]]},
    )
    assert dup_bind.status_code == 409
    assert dup_bind.json()["code"] == "CHAT_ATTACHMENT_ALREADY_BOUND"

    del_bound = await client.delete(f"/api/chats/attachments/{att['id']}")
    assert del_bound.status_code == 409
    assert del_bound.json()["code"] == "CHAT_ATTACHMENT_BOUND"

    # 6. 写回 vision_summary 并在会话详情中返回
    patched = await client.patch(
        f"/api/chats/attachments/{att['id']}",
        json={
            "vision_summary": "Java NullPointerException 堆栈位于 OrderPriceService.java:142",
            "vision_model": "qwen-vl-max",
        },
    )
    assert patched.status_code == 200
    assert patched.json()["vision_summary"].startswith("Java NullPointerException")
    assert patched.json()["vision_model"] == "qwen-vl-max"
    assert patched.json()["vision_analyzed_at"] is not None

    detail = (await client.get(f"/api/chats/{session_id}")).json()
    assert detail["messages"][0]["attachments"][0]["vision_summary"].startswith(
        "Java NullPointerException"
    )

    # 7. 未绑定草稿图支持主动删除，且 >24h 孤儿在下次上传时惰性清理
    draft_gif = await client.post(
        "/api/chats/attachments?filename=temp.gif",
        content=_make_minimal_gif(64, 48),
        headers={"Content-Type": "image/gif"},
    )
    assert draft_gif.status_code == 201
    draft_id = draft_gif.json()["id"]
    assert draft_gif.json()["width"] == 64
    assert draft_gif.json()["height"] == 48
    assert (await client.delete(f"/api/chats/attachments/{draft_id}")).status_code == 204
    assert (await client.get(f"/api/chats/attachments/{draft_id}")).status_code == 404

    orphan = (
        await client.post(
            "/api/chats/attachments?filename=stale.png",
            content=_make_minimal_png(10, 10),
            headers={"Content-Type": "image/png"},
        )
    ).json()
    import uuid as uuid_mod

    async with session_maker() as db:
        await db.execute(
            update(ChatAttachmentModel)
            .where(ChatAttachmentModel.id == uuid_mod.UUID(orphan["id"]))
            .values(created_at=utcnow() - timedelta(hours=30))
        )
        await db.commit()

    trigger_gc = await client.post(
        "/api/chats/attachments?filename=fresh.png",
        content=_make_minimal_png(20, 20),
        headers={"Content-Type": "image/png"},
    )
    assert trigger_gc.status_code == 201
    assert (await client.get(f"/api/chats/attachments/{orphan['id']}")).status_code == 404

    # 8. 删除会话级联清理已绑定附件
    assert (await client.delete(f"/api/chats/{session_id}")).status_code == 204
    assert (await client.get(f"/api/chats/attachments/{att['id']}")).status_code == 404


@pytest.mark.anyio
async def test_chat_mentions_member_and_configure_user_action_card(client):
    created = await client.post("/api/chats", json={"title": "团队协同与配置"})
    assert created.status_code == 201
    session_id = created.json()["id"]

    user_msg = await client.post(
        f"/api/chats/{session_id}/messages",
        json={
            "role": "user",
            "content_md": "看看 @Alice 这周有哪些需求",
            "mentions": [{"type": "member", "id": "alice", "label": "Alice"}],
        },
    )
    assert user_msg.status_code == 201
    assert user_msg.json()["mentions"] == [{"type": "member", "id": "alice", "label": "Alice"}]

    assistant_msg = await client.post(
        f"/api/chats/{session_id}/messages",
        json={
            "role": "assistant",
            "content_md": "已探测本机环境，请核对下方配置卡片。",
            "action_cards": [
                {
                    "intent": "configure_user",
                    "title": "配置本机成员与团队共享",
                    "payload": {
                        "api_origin": "http://192.168.1.10:8000",
                        "member": "jason",
                        "display_name": "Jason",
                        "aliases": ["杰森"],
                    },
                    "preview": {"is_onboarding": False},
                }
            ],
        },
    )
    assert assistant_msg.status_code == 201
    card = assistant_msg.json()["action_cards"][0]
    assert card["intent"] == "configure_user"
    assert card["status"] == "pending"

    updated = await client.patch(
        f"/api/chats/actions/{card['id']}",
        json={
            "status": "succeeded",
            "result": {"member": "jason", "effective_api_origin": "http://192.168.1.10:8000"},
        },
    )
    assert updated.status_code == 200
    assert updated.json()["status"] == "succeeded"
    assert updated.json()["result"]["member"] == "jason"


@pytest.mark.anyio
async def test_chat_action_cards_accept_system_control_intent(client):
    created = await client.post("/api/chats", json={"title": "全系统对话控制卡片"})
    assert created.status_code == 201
    session_id = created.json()["id"]

    msg = await client.post(
        f"/api/chats/{session_id}/messages",
        json={
            "role": "assistant",
            "content_md": "已为你关闭团队协作模式，如需恢复可一键撤销。",
            "action_cards": [
                {
                    "intent": "system_control",
                    "title": "团队协作模式已关闭",
                    "payload": {
                        "operation": "set_team_mode",
                        "params": {"enabled": True},
                    },
                    "preview": {
                        "operation": "set_team_mode",
                        "quick_receipt": True,
                        "applied": True,
                    },
                }
            ],
        },
    )
    assert msg.status_code == 201
    card = msg.json()["action_cards"][0]
    assert card["intent"] == "system_control"
    assert card["status"] == "pending"

    updated = await client.patch(
        f"/api/chats/actions/{card['id']}",
        json={
            "status": "succeeded",
            "result": {
                "operation": "set_team_mode",
                "enabled": True,
                "client_effects": [{"type": "team_mode_changed", "enabled": True}],
            },
        },
    )
    assert updated.status_code == 200
    assert updated.json()["status"] == "succeeded"
    assert updated.json()["result"]["enabled"] is True


@pytest.mark.asyncio
async def test_file_sqlite_concurrent_reads_do_not_rollback_add_message(tmp_path, monkeypatch):
    """文件型 SQLite 下，并发 GET 与 POST /messages 不应共享连接导致写事务被回滚并触发 404 对话消息不存在。"""
    db_file = tmp_path / "concurrent_chat.db"
    monkeypatch.setenv("CWM_POSTGRES_DSN", f"sqlite+aiosqlite:///{db_file}")
    get_settings.cache_clear()
    await dispose_engine()
    reset_engine()
    try:
        import_models()
        engine = get_engine()
        assert isinstance(engine.sync_engine.pool, NullPool)
        async with engine.begin() as conn:
            journal_mode = (await conn.execute(text("PRAGMA journal_mode"))).scalar_one()
            assert str(journal_mode).lower() == "wal"
            await conn.run_sync(Base.metadata.create_all)
        app = create_app()
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as http:
            created = await http.post("/api/chats", json={"title": "hello"})
            assert created.status_code == 201
            session_id = created.json()["id"]

            rounds = 20
            for idx in range(rounds):
                results = await asyncio.gather(
                    http.get(f"/api/chats/{session_id}"),
                    http.get(f"/api/chats/{session_id}"),
                    http.post(
                        f"/api/chats/{session_id}/messages",
                        json={
                            "role": "user",
                            "content_md": f"检查workspace内容 #{idx}",
                            "mentions": [
                                {
                                    "type": "workspace",
                                    "id": "ws-demo",
                                    "label": "订单批量导出性能优化",
                                }
                            ],
                        },
                    ),
                    http.get(f"/api/chats/{session_id}"),
                    http.get("/api/workspaces"),
                )
                post_res = results[2]
                assert post_res.status_code == 201, (
                    f"round {idx} failed: status={post_res.status_code}, body={post_res.text}"
                )

            detail = await http.get(f"/api/chats/{session_id}")
            assert detail.status_code == 200
            assert len(detail.json()["messages"]) == rounds
    finally:
        await dispose_engine()
        reset_engine()
        get_settings.cache_clear()


def test_is_memory_sqlite_url_distinguishes_memory_and_file_urls():
    assert is_memory_sqlite_url("sqlite+aiosqlite://") is True
    assert is_memory_sqlite_url("sqlite+aiosqlite:///:memory:") is True
    assert (
        is_memory_sqlite_url("sqlite+aiosqlite:///file:cwmtest?mode=memory&cache=shared&uri=true")
        is True
    )
    assert is_memory_sqlite_url("sqlite+aiosqlite:////tmp/cwm-v2-demo/team.db") is False
    assert is_memory_sqlite_url("sqlite+aiosqlite:///./local.db") is False
    assert is_memory_sqlite_url("sqlite+aiosqlite:///C:/Users/demo/cwm.db") is False
    assert is_memory_sqlite_url("postgresql+asyncpg://postgres:postgres@127.0.0.1:5433/cwm") is False


@pytest.mark.anyio
async def test_chat_action_cards_accept_dispatch_workers_intent(client):
    created = await client.post("/api/chats", json={"title": "多子 Agent 编排测试"})
    assert created.status_code == 201
    session_id = created.json()["id"]

    msg = await client.post(
        f"/api/chats/{session_id}/messages",
        json={
            "role": "assistant",
            "content_md": "已为你规划多仓子 Agent 编排批次，请确认后启动。",
            "action_cards": [
                {
                    "intent": "dispatch_workers",
                    "title": "启动多子 Agent 编排：订单导出改造",
                    "payload": {
                        "workspace_id": "ws-1",
                        "workspace_slug": "requirement-41001",
                        "title": "订单导出改造",
                        "goal": "分别完成后端接口与前端页面联调",
                        "auto_review_enabled": False,
                        "max_retries": 1,
                        "workers": [
                            {
                                "task_key": "backend",
                                "role": "后端开发",
                                "title": "补齐导出接口",
                                "repository_id": "repo-api",
                                "repository_alias": "trade-api",
                                "tool": "claudecode-cli",
                                "permission_mode": "edit",
                                "prompt": "实现导出接口并补单测",
                                "depends_on": [],
                            },
                            {
                                "task_key": "frontend",
                                "role": "前端开发",
                                "title": "接入导出按钮",
                                "repository_id": "repo-web",
                                "repository_alias": "trade-web",
                                "tool": "cursor-cli",
                                "permission_mode": "edit",
                                "prompt": "对接导出接口并补单测",
                                "depends_on": ["backend"],
                            },
                        ],
                    },
                    "preview": {"workspace_slug": "requirement-41001", "worker_count": 2},
                }
            ],
        },
    )
    assert msg.status_code == 201
    cards = msg.json()["action_cards"]
    assert len(cards) == 1
    assert cards[0]["intent"] == "dispatch_workers"
    assert cards[0]["status"] == "pending"
    assert len(cards[0]["payload"]["workers"]) == 2

    patched = await client.patch(
        f"/api/chats/actions/{cards[0]['id']}",
        json={
            "status": "succeeded",
            "result": {
                "batch_id": "batch-demo-1",
                "workspace_id": "ws-1",
                "href": "/workspaces/ws-1?tab=agents",
                "label": "查看编排进度",
            },
        },
    )
    assert patched.status_code == 200
    assert patched.json()["status"] == "succeeded"
    assert patched.json()["result"]["batch_id"] == "batch-demo-1"


@pytest.mark.anyio
async def test_chat_steps_accept_sub_agent_kind_and_metadata(client):
    created = await client.post("/api/chats", json={"title": "Sub-Agent 独立层级测试"})
    session_id = created.json()["id"]
    msg = await client.post(
        f"/api/chats/{session_id}/messages",
        json={
            "role": "assistant",
            "content_md": "已汇总 Sub-Agent 输出。",
            "steps": [
                {
                    "id": "sub-1",
                    "kind": "sub_agent",
                    "title": "Sub-Agent · 仓库画像",
                    "subtitle": "repo-summary",
                    "tool_name": "repo-summary",
                    "duration_ms": 1420,
                    "status": "completed",
                    "summary": "已完成 3 次工具调用",
                    "detail": "",
                    "sub_agent": {
                        "source": "skill",
                        "sub_agent_id": "job-1",
                        "run_id": "run-xyz",
                        "engine": "repo-summary",
                        "target": "supply-goods-ms",
                        "stats": {"tool_calls": 3, "rounds": 2},
                        "artifact_preview": "核心技术栈 Java 17 + Spring Boot",
                    },
                }
            ],
        },
    )
    assert msg.status_code == 201
    steps = msg.json()["steps"]
    assert len(steps) == 1
    assert steps[0]["kind"] == "sub_agent"
    assert steps[0]["sub_agent"]["source"] == "skill"
    assert steps[0]["sub_agent"]["run_id"] == "run-xyz"
    assert steps[0]["sub_agent"]["stats"]["tool_calls"] == 3



