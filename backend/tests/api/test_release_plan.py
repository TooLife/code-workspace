from __future__ import annotations

import pytest


@pytest.mark.asyncio
async def test_moving_a_release_onto_an_existing_date_merges_it(client) -> None:
    first_requirement = await client.post("/api/requirements", json={"key": "PLAN-1", "title": "甲"})
    second_requirement = await client.post("/api/requirements", json={"key": "PLAN-2", "title": "乙"})
    earlier = await client.post("/api/releases", json={"release_date": "2026-12-08", "notes_md": "早"})
    later = await client.post("/api/releases", json={"release_date": "2026-12-20", "notes_md": "晚"})
    await client.post(
        f"/api/releases/{earlier.json()['id']}/requirements",
        json={"requirement_id": first_requirement.json()["id"]},
    )
    await client.post(
        f"/api/releases/{later.json()['id']}/requirements",
        json={"requirement_id": second_requirement.json()["id"]},
    )
    preview = await client.get(
        f"/api/releases/{later.json()['id']}/plan-preview",
        params={"operation": "edit", "release_date": "2026-12-08"},
    )
    assert preview.status_code == 200
    assert "并入" in preview.json()["summary"]
    assert preview.json()["merged"] is True
    stale = await client.patch(
        f"/api/releases/{later.json()['id']}",
        json={"release_date": "2026-12-08", "notes_md": "并入说明", "token": "stale"},
    )
    assert stale.status_code == 409
    merged = await client.patch(
        f"/api/releases/{later.json()['id']}",
        json={
            "release_date": "2026-12-08",
            "notes_md": "并入说明",
            "token": preview.json()["token"],
        },
    )
    assert merged.status_code == 200
    assert merged.json()["id"] == earlier.json()["id"]
    assert set(merged.json()["requirement_ids"]) == {
        first_requirement.json()["id"],
        second_requirement.json()["id"],
    }
    assert "并入说明" in merged.json()["notes_md"]
    listed = await client.get("/api/releases?page_size=100")
    assert listed.json()["total"] == 1


@pytest.mark.asyncio
async def test_split_moves_selected_requirements_to_the_target_date(client) -> None:
    keep = await client.post("/api/requirements", json={"key": "SPLIT-1", "title": "留下"})
    move = await client.post("/api/requirements", json={"key": "SPLIT-2", "title": "移走"})
    source = await client.post("/api/releases", json={"release_date": "2026-12-08"})
    await client.post(
        f"/api/releases/{source.json()['id']}/requirements",
        json={"requirement_id": keep.json()["id"]},
    )
    await client.post(
        f"/api/releases/{source.json()['id']}/requirements",
        json={"requirement_id": move.json()["id"]},
    )
    moved = await client.post(
        f"/api/releases/{source.json()['id']}/split",
        json={"release_date": "2026-12-20", "requirement_ids": [move.json()["id"]]},
    )
    assert moved.status_code == 200
    assert moved.json()["name"] == "V1.9.14"
    assert moved.json()["requirement_ids"] == [move.json()["id"]]
    remaining = await client.get(f"/api/releases/{source.json()['id']}")
    assert remaining.json()["requirement_ids"] == [keep.json()["id"]]


@pytest.mark.asyncio
async def test_create_preview_can_attach_unscheduled_requirements(client) -> None:
    free = await client.post("/api/requirements", json={"key": "NEW-1", "title": "待排"})
    taken_requirement = await client.post("/api/requirements", json={"key": "NEW-2", "title": "已排"})
    existing = await client.post("/api/releases", json={"release_date": "2026-12-01"})
    await client.post(
        f"/api/releases/{existing.json()['id']}/requirements",
        json={"requirement_id": taken_requirement.json()["id"]},
    )
    blocked = await client.get(
        "/api/releases/create-preview",
        params={"release_date": "2026-12-08", "requirement_ids": [taken_requirement.json()["id"]]},
    )
    assert blocked.status_code == 409
    preview = await client.get(
        "/api/releases/create-preview",
        params={"release_date": "2026-12-08", "requirement_ids": [free.json()["id"]]},
    )
    assert preview.status_code == 200
    assert "2026-12-08" in preview.json()["summary"]
    assert "关联 1 个待排期需求" in preview.json()["summary"]
    assert preview.json()["changes"] == []
    created = await client.post(
        "/api/releases",
        json={
            "release_date": "2026-12-08",
            "notes_md": "说明",
            "requirement_ids": [free.json()["id"]],
            "token": preview.json()["token"],
        },
    )
    assert created.status_code == 201
    assert created.json()["requirement_ids"] == [free.json()["id"]]
    assert created.json()["name"].startswith("V")


@pytest.mark.asyncio
async def test_publish_preview_freezes_the_number_before_archive(client) -> None:
    earlier = await client.post("/api/releases", json={"release_date": "2026-12-08"})
    later = await client.post("/api/releases", json={"release_date": "2026-12-20"})
    skipped = await client.get(
        f"/api/releases/{later.json()['id']}/plan-preview",
        params={"operation": "publish"},
    )
    assert skipped.status_code == 409
    assert "请按排期顺序确认发布" in skipped.json()["message"]
    preview = await client.get(
        f"/api/releases/{earlier.json()['id']}/plan-preview",
        params={"operation": "publish"},
    )
    assert preview.status_code == 200
    assert "编号永久保留" in preview.json()["summary"]
    assert "其他版本编号不变" in preview.json()["summary"]
    assert preview.json()["changes"] == []
    archived = await client.post(f"/api/releases/{earlier.json()['id']}/archive")
    assert archived.status_code == 200
    assert archived.json()["published_at"] is not None
    assert archived.json()["name"] == earlier.json()["name"]
    remaining = await client.get(f"/api/releases/{later.json()['id']}")
    assert remaining.json()["name"] == later.json()["name"]


@pytest.mark.asyncio
async def test_archive_follows_release_date_order(client) -> None:
    earlier = await client.post("/api/releases", json={"release_date": "2026-12-08"})
    later = await client.post("/api/releases", json={"release_date": "2026-12-20"})
    skipped = await client.post(f"/api/releases/{later.json()['id']}/archive")
    assert skipped.status_code == 409
    archived = await client.post(f"/api/releases/{earlier.json()['id']}/archive")
    assert archived.status_code == 200
    assert archived.json()["archived_at"] is not None
