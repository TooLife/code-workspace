from __future__ import annotations

import pytest


@pytest.mark.asyncio
async def test_replace_release_requirements_can_unlink(client) -> None:
    keep = await client.post("/api/requirements", json={"key": "REL-1", "title": "留下"})
    drop = await client.post("/api/requirements", json={"key": "REL-2", "title": "解除"})
    other = await client.post("/api/requirements", json={"key": "REL-3", "title": "别人的"})
    release = await client.post("/api/releases", json={"release_date": "2026-12-08", "notes_md": ""})
    taken = await client.post("/api/releases", json={"release_date": "2026-12-09", "notes_md": ""})
    await client.post(
        f"/api/releases/{release.json()['id']}/requirements",
        json={"requirement_id": drop.json()["id"]},
    )
    await client.post(
        f"/api/releases/{taken.json()['id']}/requirements",
        json={"requirement_id": other.json()["id"]},
    )
    blocked = await client.put(
        f"/api/releases/{release.json()['id']}/requirements",
        json={"requirement_ids": [keep.json()["id"], other.json()["id"]]},
    )
    assert blocked.status_code == 409
    assert "已关联版本" in blocked.json()["message"]

    replaced = await client.put(
        f"/api/releases/{release.json()['id']}/requirements",
        json={"requirement_ids": [keep.json()["id"]]},
    )
    assert replaced.status_code == 200
    assert replaced.json()["requirement_ids"] == [keep.json()["id"]]

    cleared = await client.put(
        f"/api/releases/{release.json()['id']}/requirements",
        json={"requirement_ids": []},
    )
    assert cleared.status_code == 200
    assert cleared.json()["requirement_ids"] == []
