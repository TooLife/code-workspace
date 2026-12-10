from __future__ import annotations

import pytest


@pytest.mark.asyncio
async def test_import_creates_numbered_requirements_and_skips_duplicates(client) -> None:
    created = await client.post(
        "/api/requirements/import",
        json={
            "rows": [{"key": "31584", "title": "询报价"}, {"key": "DRAFT-demo", "title": "待补"}]
        },
    )
    assert created.status_code == 200
    assert created.json() == {"created": 2, "updated": 0, "skipped": 0}
    listed = await client.get("/api/requirements")
    keys = {item["key"] for item in listed.json()["items"]}
    assert "#31584" in keys
    assert "DRAFT-demo" in keys
    again = await client.post(
        "/api/requirements/import",
        json={
            "rows": [{"key": "#31584", "title": "新标题"}],
            "update_existing": False,
        },
    )
    assert again.json()["skipped"] == 1
    updated = await client.post(
        "/api/requirements/import",
        json={"rows": [{"key": "#31584", "title": "新标题"}], "update_existing": True},
    )
    assert updated.json()["updated"] == 1
    duplicate = await client.post(
        "/api/requirements/import",
        json={"rows": [{"key": "1", "title": "甲"}, {"key": "#1", "title": "乙"}]},
    )
    assert duplicate.status_code == 400
    numbered = await client.patch(
        f"/api/requirements/{next(item['id'] for item in listed.json()['items'] if item['key'] == 'DRAFT-demo')}",
        json={"key": "#31599"},
    )
    assert numbered.status_code == 200
    assert numbered.json()["key"] == "#31599"
    locked = await client.patch(
        f"/api/requirements/{numbered.json()['id']}",
        json={"key": "#31600"},
    )
    assert locked.status_code == 409


@pytest.mark.asyncio
async def test_import_refuses_a_requirement_owned_by_another_release(client) -> None:
    imported = await client.post(
        "/api/requirements/import",
        json={"rows": [{"key": "20", "title": "已有"}]},
    )
    assert imported.status_code == 200
    first = await client.post("/api/releases", json={"name": "import-a", "notes_md": ""})
    second = await client.post("/api/releases", json={"name": "import-b", "notes_md": ""})
    requirement_id = (await client.get("/api/requirements")).json()["items"][0]["id"]
    linked = await client.post(
        f"/api/releases/{first.json()['id']}/requirements",
        json={"requirement_id": requirement_id},
    )
    assert linked.status_code == 200
    conflict = await client.post(
        "/api/requirements/import",
        json={
            "rows": [{"key": "#20", "title": "已有"}],
            "release_id": second.json()["id"],
        },
    )
    assert conflict.status_code == 409
    assert "import-a" in conflict.json()["message"]


@pytest.mark.asyncio
async def test_short_draft_key_auto_generation_import_and_number_upgrade(client) -> None:
    initial = await client.get("/api/requirements/next-draft-key")
    assert initial.status_code == 200
    assert initial.json() == {"key": "D-001", "next_number": 1}

    first = await client.post("/api/requirements", json={"title": "自动短号一"})
    assert first.status_code == 201
    assert first.json()["key"] == "D-001"

    second = await client.post("/api/requirements", json={"key": "", "title": "自动短号二"})
    assert second.status_code == 201
    assert second.json()["key"] == "D-002"

    imported = await client.post(
        "/api/requirements/import",
        json={"rows": [{"key": "", "title": "导入无号"}, {"key": "d-4", "title": "指定短号"}]},
    )
    assert imported.status_code == 200
    assert imported.json() == {"created": 2, "updated": 0, "skipped": 0}

    listed = (await client.get("/api/requirements")).json()["items"]
    keys = {item["key"] for item in listed}
    assert {"D-001", "D-002", "D-003", "D-004"}.issubset(keys)

    following = await client.get("/api/requirements/next-draft-key")
    assert following.json() == {"key": "D-005", "next_number": 5}

    upgraded = await client.patch(
        f"/api/requirements/{first.json()['id']}",
        json={"key": "#36001"},
    )
    assert upgraded.status_code == 200
    assert upgraded.json()["key"] == "#36001"

    locked = await client.patch(
        f"/api/requirements/{first.json()['id']}",
        json={"key": "#36002"},
    )
    assert locked.status_code == 409
