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
