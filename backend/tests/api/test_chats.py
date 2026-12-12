from __future__ import annotations

import pytest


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
