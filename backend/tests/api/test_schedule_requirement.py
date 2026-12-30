from __future__ import annotations

import pytest


@pytest.mark.asyncio
async def test_schedule_creates_or_joins_the_dated_release(client) -> None:
    first = await client.post("/api/requirements", json={"key": "SCH-1", "title": "第一"})
    second = await client.post("/api/requirements", json={"key": "SCH-2", "title": "第二"})
    preview = await client.get(
        f"/api/requirements/{first.json()['id']}/schedule-preview",
        params={"release_date": "2026-12-08"},
    )
    assert preview.status_code == 200
    assert "新建版本" in preview.json()["summary"]
    assert preview.json()["name"].startswith("V")
    assert preview.json()["changes"] == []
    rejected = await client.post(
        f"/api/requirements/{first.json()['id']}/schedule",
        json={"release_date": "2026-12-08", "expected_release_id": None, "token": "stale"},
    )
    assert rejected.status_code == 409
    created = await client.post(
        f"/api/requirements/{first.json()['id']}/schedule",
        json={
            "release_date": "2026-12-08",
            "expected_release_id": None,
            "token": preview.json()["token"],
        },
    )
    assert created.status_code == 200
    assert created.json()["name"] == "V1.9.13"
    assert created.json()["requirement_ids"] == [first.json()["id"]]
    joined = await client.post(
        f"/api/requirements/{second.json()['id']}/schedule",
        json={"release_date": "2026-12-08", "expected_release_id": None},
    )
    assert joined.status_code == 200
    assert joined.json()["id"] == created.json()["id"]
    assert set(joined.json()["requirement_ids"]) == {first.json()["id"], second.json()["id"]}
    stale = await client.post(
        f"/api/requirements/{first.json()['id']}/schedule",
        json={"release_date": "2026-12-20", "expected_release_id": None},
    )
    assert stale.status_code == 409
    assert stale.json()["code"] == "REQUIREMENT_SCHEDULE_CHANGED"


@pytest.mark.asyncio
async def test_schedule_preview_returns_expected_release_id_and_omitted_field_keeps_token_guard(
    client,
) -> None:
    req_a = await client.post("/api/requirements", json={"key": "MOV-1", "title": "已排期需求"})
    req_a_id = req_a.json()["id"]

    # 1. 初次未排期预览：expected_release_id 为 None
    initial_preview = await client.get(
        f"/api/requirements/{req_a_id}/schedule-preview",
        params={"release_date": "2026-12-10"},
    )
    assert initial_preview.status_code == 200
    assert initial_preview.json()["expected_release_id"] is None
    rel_1 = await client.post(
        f"/api/requirements/{req_a_id}/schedule",
        json={
            "release_date": "2026-12-10",
            "expected_release_id": None,
            "token": initial_preview.json()["token"],
        },
    )
    assert rel_1.status_code == 200
    rel_1_id = rel_1.json()["id"]

    # 2. 已排期需求预览：expected_release_id 返回当前所属版本 ID
    move_preview = await client.get(
        f"/api/requirements/{req_a_id}/schedule-preview",
        params={"release_date": "2026-12-18"},
    )
    assert move_preview.status_code == 200
    assert move_preview.json()["expected_release_id"] == rel_1_id

    # 3. 过期 token 返回明确的 PLAN_TOKEN_MISMATCH 错误码
    bad_token = await client.post(
        f"/api/requirements/{req_a_id}/schedule",
        json={
            "release_date": "2026-12-18",
            "expected_release_id": rel_1_id,
            "token": "bad-token",
        },
    )
    assert bad_token.status_code == 409
    assert bad_token.json()["code"] == "PLAN_TOKEN_MISMATCH"

    # 4. 兼容旧版未携带 expected_release_id 的确认卡片：仅凭有效 token 即可正常迁移排期
    moved = await client.post(
        f"/api/requirements/{req_a_id}/schedule",
        json={
            "release_date": "2026-12-18",
            "token": move_preview.json()["token"],
        },
    )
    assert moved.status_code == 200
    assert moved.json()["requirement_ids"] == [req_a_id]
    assert moved.json()["release_date"] == "2026-12-18"
