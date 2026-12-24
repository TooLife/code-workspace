from __future__ import annotations

import pytest

from app.core.config import get_settings


async def _rpc(client, method: str, params: dict | None = None, *, req_id: int | None = 1, headers=None):
    payload: dict = {"jsonrpc": "2.0", "method": method}
    if req_id is not None:
        payload["id"] = req_id
    if params is not None:
        payload["params"] = params
    return await client.post("/mcp", json=payload, headers=headers or {})


@pytest.mark.asyncio
async def test_mcp_protocol_handshake_and_readonly_tools(client):
    init = await _rpc(
        client,
        "initialize",
        {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "test"}},
    )
    assert init.status_code == 200
    result = init.json()["result"]
    assert result["protocolVersion"] == "2025-03-26"
    assert result["serverInfo"]["name"] == "code-workspace-manager"

    notif = await _rpc(client, "notifications/initialized", req_id=None)
    assert notif.status_code == 202

    ping = await _rpc(client, "ping", req_id=2)
    assert ping.status_code == 200
    assert ping.json()["result"] == {}

    tools_res = await _rpc(client, "tools/list", {}, req_id=3)
    assert tools_res.status_code == 200
    tools = tools_res.json()["result"]["tools"]
    names = {t["name"] for t in tools}
    assert names == {
        "list_team_members",
        "query_requirements",
        "get_requirement_detail",
        "get_release_overview",
        "query_workspaces",
        "check_repo_collisions",
        "list_agent_handoffs",
        "list_deploy_watches",
    }
    for tool in tools:
        assert tool["annotations"]["readOnlyHint"] is True
        assert tool["annotations"]["destructiveHint"] is False

    assert (await client.delete("/mcp")).status_code == 204
    assert (await client.get("/mcp")).status_code == 405


@pytest.mark.asyncio
async def test_mcp_queries_jason_requirements_and_next_release(client):
    jason = {"X-CWM-Member": "jason"}
    alice = {"X-CWM-Member": "alice"}

    await client.patch(
        "/api/members/me",
        json={"display_name": "Jason", "aliases": ["杰森"]},
        headers=jason,
    )
    repo = (
        await client.post(
            "/api/repositories",
            json={"alias": "billing-api", "remote_url": "https://example.com/billing-api.git"},
            headers=jason,
        )
    ).json()
    req_j = (
        await client.post(
            "/api/requirements",
            json={"key": "#301", "title": "账单分页加速", "content_md": "优化慢 SQL"},
            headers=jason,
        )
    ).json()
    req_a = (
        await client.post(
            "/api/requirements",
            json={"key": "#302", "title": "退款短信模板"},
            headers=alice,
        )
    ).json()
    await client.post(
        "/api/workspaces",
        json={
            "slug": "ws-billing-j",
            "requirement_id": req_j["id"],
            "repositories": [
                {"repository_id": repo["id"], "branch": "feat/billing-page", "mode": "worktree"}
            ],
        },
        headers=jason,
    )
    await client.post(
        "/api/workspaces",
        json={
            "slug": "ws-billing-a",
            "requirement_id": req_a["id"],
            "repositories": [
                {"repository_id": repo["id"], "branch": "feat/refund-sms", "mode": "worktree"}
            ],
        },
        headers=alice,
    )
    await client.post(
        "/api/releases",
        json={"release_date": "2026-12-28", "requirement_ids": [req_j["id"], req_a["id"]]},
        headers=jason,
    )

    # 1. 通过中文别名查 Jason 需求
    q_res = await _rpc(
        client,
        "tools/call",
        {"name": "query_requirements", "arguments": {"owner": "杰森"}},
        req_id=10,
    )
    assert q_res.status_code == 200
    structured = q_res.json()["result"]["structuredContent"]
    assert structured["matched_owner"] == "jason"
    assert structured["total"] == 1
    assert structured["items"][0]["key"] == "#301"
    assert "billing-api:feat/billing-page" in q_res.json()["result"]["content"][0]["text"]

    # 2. 查询下个版本内容
    rel_res = await _rpc(
        client,
        "tools/call",
        {"name": "get_release_overview", "arguments": {"upcoming_only": True}},
        req_id=11,
    )
    assert rel_res.status_code == 200
    releases = rel_res.json()["result"]["structuredContent"]["releases"]
    assert len(releases) == 1
    assert releases[0]["release_date"] == "2026-12-28"
    assert releases[0]["total_requirement_count"] == 2
    assert {r["owner"] for r in releases[0]["requirements"]} == {"jason", "alice"}

    # 3. 详情 + 同仓碰撞
    detail_res = await _rpc(
        client,
        "tools/call",
        {"name": "get_requirement_detail", "arguments": {"key_or_id": "#301"}},
        req_id=12,
    )
    detail_data = detail_res.json()["result"]["structuredContent"]
    assert detail_data["owner"] == "jason"
    assert len(detail_data["collisions"]) == 1
    assert detail_data["collisions"][0]["owner"] == "alice"

    col_res = await _rpc(
        client,
        "tools/call",
        {"name": "check_repo_collisions", "arguments": {"repository_alias": "billing-api"}},
        req_id=13,
    )
    assert col_res.json()["result"]["structuredContent"]["total"] == 2

    # 4. 成员列表 & Workspace 查询
    members_res = await _rpc(
        client, "tools/call", {"name": "list_team_members", "arguments": {}}, req_id=14
    )
    assert members_res.json()["result"]["structuredContent"]["total"] == 2

    ws_res = await _rpc(
        client,
        "tools/call",
        {"name": "query_workspaces", "arguments": {"owner": "jason", "repository_alias": "billing-api"}},
        req_id=15,
    )
    assert ws_res.json()["result"]["structuredContent"]["total"] == 1


@pytest.mark.asyncio
async def test_mcp_token_guard(client, monkeypatch):
    monkeypatch.setenv("CWM_MCP_TOKEN", "readonly-mcp-key")
    get_settings.cache_clear()
    try:
        unauth = await _rpc(client, "ping", req_id=1)
        assert unauth.status_code == 401
        ok = await _rpc(
            client,
            "ping",
            req_id=2,
            headers={"Authorization": "Bearer readonly-mcp-key"},
        )
        assert ok.status_code == 200
    finally:
        monkeypatch.delenv("CWM_MCP_TOKEN", raising=False)
        get_settings.cache_clear()
