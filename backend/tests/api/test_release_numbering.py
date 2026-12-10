from __future__ import annotations

import pytest


@pytest.mark.asyncio
async def test_dated_release_continues_from_baseline(client) -> None:
    numbering = await client.get("/api/settings/version-numbering")
    assert numbering.status_code == 200
    assert numbering.json() == {"baseline": "V1.9.12", "latest": "V1.9.12", "published_count": 0}

    created = await client.post(
        "/api/releases",
        json={"notes_md": "说明", "release_date": "2026-12-08"},
    )
    assert created.status_code == 201
    assert created.json()["name"] == "V1.9.13"

    later = await client.post("/api/releases", json={"release_date": "2026-12-20"})
    assert later.status_code == 201
    assert later.json()["name"] == "V1.9.14"

    earlier = await client.post("/api/releases", json={"release_date": "2026-12-01"})
    assert earlier.status_code == 201
    listed = await client.get("/api/releases?page_size=100")
    names = {item["release_date"]: item["name"] for item in listed.json()["items"]}
    assert names == {
        "2026-12-01": "V1.9.13",
        "2026-12-08": "V1.9.14",
        "2026-12-20": "V1.9.15",
    }


@pytest.mark.asyncio
async def test_explicit_name_is_not_renumbered(client) -> None:
    named = await client.post("/api/releases", json={"name": "review-1", "notes_md": ""})
    assert named.status_code == 201
    created = await client.post("/api/releases", json={"release_date": "2026-12-08"})
    assert created.status_code == 201
    assert created.json()["name"] == "V1.9.13"
    listed = await client.get("/api/releases?page_size=100")
    assert any(item["name"] == "review-1" for item in listed.json()["items"])


@pytest.mark.asyncio
async def test_baseline_preview_shows_the_next_numbers(client) -> None:
    created = await client.post("/api/releases", json={"release_date": "2026-12-08"})
    assert created.json()["name"] == "V1.9.13"
    preview = await client.get(
        "/api/settings/version-numbering/preview",
        params={"baseline": "V1.9.20"},
    )
    assert preview.status_code == 200
    assert "基准改为 V1.9.20" in preview.json()["summary"]
    assert "V1.9.13 → V1.9.21" in preview.json()["summary"]
    unchanged = await client.get("/api/settings/version-numbering")
    assert unchanged.json()["baseline"] == "V1.9.12"


@pytest.mark.asyncio
async def test_baseline_locks_after_archive_and_rolls_past_99(client) -> None:
    saved = await client.put("/api/settings/version-numbering", json={"baseline": "V1.9.99"})
    assert saved.status_code == 200
    assert saved.json()["baseline"] == "V1.9.99"
    created = await client.post("/api/releases", json={"release_date": "2026-12-08"})
    assert created.json()["name"] == "V1.10.0"
    archived = await client.post(f"/api/releases/{created.json()['id']}/archive")
    assert archived.status_code == 200
    locked = await client.put("/api/settings/version-numbering", json={"baseline": "V2.0.0"})
    assert locked.status_code == 409
    current = await client.get("/api/settings/version-numbering")
    assert current.json()["latest"] == "V1.10.0"
    assert current.json()["published_count"] == 1
    rejected = await client.post("/api/releases", json={"release_date": "2026-12-01"})
    assert rejected.status_code == 409
