from __future__ import annotations

import struct
import zlib

import pytest

from app.core.config import get_settings


def _tiny_png() -> bytes:
    def chunk(tag: bytes, data: bytes) -> bytes:
        return (
            struct.pack(">I", len(data))
            + tag
            + data
            + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
        )

    ihdr = struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0)
    raw = zlib.compress(b"\x00\xff\x00\x00")
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", raw) + chunk(b"IEND", b"")


@pytest.mark.asyncio
async def test_member_registration_aliases_and_requirement_owner_filter(client):
    jason_headers = {"X-CWM-Member": "Jason", "X-CWM-Device-Id": "mac-jason"}
    alice_headers = {"X-CWM-Member": "alice", "X-CWM-Device-Id": "win-alice"}

    r1 = await client.post(
        "/api/requirements",
        json={"key": "#101", "title": "订单导出优化"},
        headers=jason_headers,
    )
    assert r1.status_code == 201
    assert r1.json()["owner"] == "jason"

    r2 = await client.post(
        "/api/requirements",
        json={"key": "#102", "title": "结算对账重构"},
        headers=alice_headers,
    )
    assert r2.status_code == 201
    assert r2.json()["owner"] == "alice"

    me_patch = await client.patch(
        "/api/members/me",
        json={"display_name": "Jason Tang", "aliases": ["杰森", "zhanglei"]},
        headers=jason_headers,
    )
    assert me_patch.status_code == 200
    assert me_patch.json()["display_name"] == "Jason Tang"
    assert me_patch.json()["aliases"] == ["杰森", "zhanglei"]

    by_alias = await client.get("/api/requirements", params={"owner": "杰森"}, headers=alice_headers)
    assert by_alias.status_code == 200
    items = by_alias.json()["items"]
    assert [item["key"] for item in items] == ["#101"]

    members_res = await client.get("/api/members", headers=alice_headers)
    assert members_res.status_code == 200
    by_slug = {item["slug"]: item for item in members_res.json()["items"]}
    assert by_slug["jason"]["active_requirement_count"] == 1
    assert by_slug["alice"]["active_requirement_count"] == 1

    # 协同转派负责人
    reassigned = await client.patch(
        f"/api/requirements/{r1.json()['id']}",
        json={"owner": "alice"},
        headers=alice_headers,
    )
    assert reassigned.status_code == 200
    assert reassigned.json()["owner"] == "alice"


@pytest.mark.asyncio
async def test_workspace_mount_receipts_are_isolated_by_device(client):
    jason_mac = {"X-CWM-Member": "jason", "X-CWM-Device-Id": "device-mac-1"}
    alice_win = {"X-CWM-Member": "alice", "X-CWM-Device-Id": "device-win-2"}

    ws_res = await client.post(
        "/api/workspaces",
        json={"slug": "order-refactor", "kind": "local", "repositories": []},
        headers=jason_mac,
    )
    assert ws_res.status_code == 201
    ws_id = ws_res.json()["id"]
    assert ws_res.json()["owner"] == "jason"

    mount_res = await client.post(
        f"/api/workspaces/{ws_id}/mount-receipts",
        json={"state": "ready", "directory": "/Users/jason/ws/order-refactor"},
        headers=jason_mac,
    )
    assert mount_res.status_code == 201
    assert mount_res.json()["device_id"] == "device-mac-1"
    assert mount_res.json()["member"] == "jason"

    mac_view = await client.get(f"/api/workspaces/{ws_id}", headers=jason_mac)
    assert mac_view.status_code == 200
    assert mac_view.json()["local_state"] == "ready"

    win_view = await client.get(f"/api/workspaces/{ws_id}", headers=alice_win)
    assert win_view.status_code == 200
    assert win_view.json()["local_state"] == "not_created"

    # Alice 在 Windows 真实挂载后，双端各自独立
    win_mount = await client.post(
        f"/api/workspaces/{ws_id}/mount-receipts",
        json={"state": "ready", "directory": "D:\\ws\\order-refactor"},
        headers=alice_win,
    )
    assert win_mount.status_code == 201
    assert (await client.get(f"/api/workspaces/{ws_id}", headers=alice_win)).json()[
        "local_state"
    ] == "ready"

    # Alice 移除后不影响 Jason
    await client.post(
        f"/api/workspaces/{ws_id}/mount-receipts",
        json={"state": "removed", "directory": ""},
        headers=alice_win,
    )
    assert (await client.get(f"/api/workspaces/{ws_id}", headers=alice_win)).json()[
        "local_state"
    ] == "removed"
    assert (await client.get(f"/api/workspaces/{ws_id}", headers=jason_mac)).json()[
        "local_state"
    ] == "ready"


@pytest.mark.asyncio
async def test_chat_sessions_and_attachments_are_private_per_member(client):
    jason = {"X-CWM-Member": "jason"}
    alice = {"X-CWM-Member": "alice"}

    session_res = await client.post("/api/chats", json={"title": "Jason 私人草稿"}, headers=jason)
    assert session_res.status_code == 201
    session_id = session_res.json()["id"]
    assert session_res.json()["owner"] == "jason"

    att_res = await client.post(
        "/api/chats/attachments?filename=secret.png",
        content=_tiny_png(),
        headers={**jason, "Content-Type": "image/png"},
    )
    assert att_res.status_code == 201
    att_id = att_res.json()["id"]

    msg_res = await client.post(
        f"/api/chats/{session_id}/messages",
        json={"role": "user", "content_md": "私密暗号 ALPHA-999", "attachment_ids": [att_id]},
        headers=jason,
    )
    assert msg_res.status_code == 201

    assert (await client.get("/api/chats", headers=jason)).json()["total"] == 1
    assert (await client.get("/api/chats", headers=alice)).json()["total"] == 0
    assert (await client.get(f"/api/chats/{session_id}", headers=alice)).status_code == 404
    assert (
        await client.get(
            "/api/chats/messages/search", params={"q": "ALPHA-999"}, headers=alice
        )
    ).json()["total"] == 0
    assert (await client.get(f"/api/chats/attachments/{att_id}", headers=alice)).status_code == 404
    assert (await client.delete(f"/api/chats/{session_id}", headers=alice)).status_code == 404


@pytest.mark.asyncio
async def test_claim_unowned_data_and_team_token_guard(client, monkeypatch):
    # 无成员头创建的单机历史数据
    req = await client.post("/api/requirements", json={"title": "历史单机需求"})
    assert req.status_code == 201
    assert req.json()["owner"] == ""
    chat = await client.post("/api/chats", json={"title": "历史对话"})
    assert chat.status_code == 201

    jason = {"X-CWM-Member": "jason"}
    claim = await client.post("/api/members/claim-unowned", headers=jason)
    assert claim.status_code == 200
    body = claim.json()
    assert body["member"] == "jason"
    assert body["requirements"] == 1
    assert body["chat_sessions"] == 1

    # 认领后 Jason 可见该历史对话，且需求归属 Jason
    assert (await client.get("/api/chats", headers=jason)).json()["total"] == 1
    assert (await client.get(f"/api/requirements/{req.json()['id']}", headers=jason)).json()[
        "owner"
    ] == "jason"

    # 配置团队口令后，/api/* 需校验 Bearer Token，/health 保持放行
    monkeypatch.setenv("CWM_TEAM_TOKEN", "lan-secret-123")
    get_settings.cache_clear()
    try:
        assert (await client.get("/health")).status_code == 200
        assert (await client.get("/api/members")).status_code == 401
        assert (
            await client.get(
                "/api/members", headers={"Authorization": "Bearer wrong-token"}
            )
        ).status_code == 401
        assert (
            await client.get(
                "/api/members", headers={"Authorization": "Bearer lan-secret-123"}
            )
        ).status_code == 200
    finally:
        monkeypatch.delenv("CWM_TEAM_TOKEN", raising=False)
        get_settings.cache_clear()


@pytest.mark.asyncio
async def test_collisions_expose_owner_and_review_records_reviewer(client):
    jason = {"X-CWM-Member": "jason"}
    alice = {"X-CWM-Member": "alice"}

    repo = (
        await client.post(
            "/api/repositories",
            json={"alias": "order-svc", "remote_url": "https://example.com/order-svc.git"},
            headers=jason,
        )
    ).json()
    req_j = (
        await client.post(
            "/api/requirements", json={"key": "#201", "title": "Jason 订单改动"}, headers=jason
        )
    ).json()
    req_a = (
        await client.post(
            "/api/requirements", json={"key": "#202", "title": "Alice 订单改动"}, headers=alice
        )
    ).json()

    await client.post(
        "/api/workspaces",
        json={
            "slug": "ws-j",
            "requirement_id": req_j["id"],
            "repositories": [
                {"repository_id": repo["id"], "branch": "feat/j", "mode": "worktree"}
            ],
        },
        headers=jason,
    )
    await client.post(
        "/api/workspaces",
        json={
            "slug": "ws-a",
            "requirement_id": req_a["id"],
            "repositories": [
                {"repository_id": repo["id"], "branch": "feat/a", "mode": "worktree"}
            ],
        },
        headers=alice,
    )

    collisions = (
        await client.get(
            "/api/requirements/collisions",
            params={"requirement_id": req_a["id"]},
            headers=alice,
        )
    ).json()
    assert len(collisions["items"]) == 1
    assert collisions["items"][0]["requirement_key"] == "#201"
    assert collisions["items"][0]["owner"] == "jason"

    release = (
        await client.post(
            "/api/releases",
            json={"release_date": "2026-12-30", "requirement_ids": [req_j["id"]]},
            headers=jason,
        )
    ).json()
    review = await client.post(
        "/api/reviews",
        json={"release_id": release["id"], "result": "PASS", "summary": "全部进入 staging"},
        headers=alice,
    )
    assert review.status_code == 201
    assert review.json()["reviewer"] == "alice"
