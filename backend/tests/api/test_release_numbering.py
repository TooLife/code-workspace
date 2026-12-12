from __future__ import annotations

import pytest


@pytest.mark.asyncio
async def test_dated_release_continues_from_baseline(client) -> None:
    numbering = await client.get("/api/settings/version-numbering")
    assert numbering.status_code == 200
    body = numbering.json()
    assert body["enabled"] is True
    assert body["baseline"] == "V1.9.12"
    assert body["start_version"] == "V1.9.13"
    assert body["latest"] == "V1.9.12"
    assert body["published_count"] == 0
    assert body["items"] == []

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
async def test_start_version_preview_and_edit_keeps_archived_frozen(client) -> None:
    first = await client.post("/api/releases", json={"release_date": "2026-12-08"})
    assert first.json()["name"] == "V1.9.13"
    second = await client.post("/api/releases", json={"release_date": "2026-12-22"})
    assert second.json()["name"] == "V1.9.14"
    third = await client.post("/api/releases", json={"release_date": "2026-12-31"})
    assert third.json()["name"] == "V1.9.15"

    archived = await client.post(f"/api/releases/{first.json()['id']}/archive")
    assert archived.status_code == 200

    preview = await client.get(
        "/api/settings/version-numbering/preview",
        params={"enabled": "true", "start_version": "V2.0.0"},
    )
    assert preview.status_code == 200
    preview_items = {item["release_date"]: item for item in preview.json()["items"]}
    assert preview_items["2026-12-08"]["frozen"] is True
    assert preview_items["2026-12-08"]["next_name"] == "V1.9.13"
    assert preview_items["2026-12-08"]["changed"] is False
    assert preview_items["2026-12-22"]["current_name"] == "V1.9.14"
    assert preview_items["2026-12-22"]["next_name"] == "V2.0.0"
    assert preview_items["2026-12-22"]["changed"] is True
    assert preview_items["2026-12-31"]["next_name"] == "V2.0.1"

    saved = await client.put(
        "/api/settings/version-numbering",
        json={"enabled": True, "start_version": "V2.0.0"},
    )
    assert saved.status_code == 200
    assert saved.json()["start_version"] == "V2.0.0"
    listed = await client.get("/api/releases?page_size=100&include_archived=true")
    names = {item["release_date"]: item["name"] for item in listed.json()["items"]}
    assert names == {
        "2026-12-08": "V1.9.13",
        "2026-12-22": "V2.0.0",
        "2026-12-31": "V2.0.1",
    }

    # Archiving V2.0.0 freezes it and keeps 2026-12-31 at V2.0.1.
    archived_second = await client.post(f"/api/releases/{second.json()['id']}/archive")
    assert archived_second.status_code == 200
    listed_after = await client.get("/api/releases?page_size=100&include_archived=true")
    names_after = {item["release_date"]: item["name"] for item in listed_after.json()["items"]}
    assert names_after["2026-12-22"] == "V2.0.0"
    assert names_after["2026-12-31"] == "V2.0.1"


@pytest.mark.asyncio
async def test_toggle_version_numbering_off_uses_release_date_and_restores_cleanly(client) -> None:
    first = await client.post("/api/releases", json={"release_date": "2026-12-08"})
    second = await client.post("/api/releases", json={"release_date": "2026-12-22"})
    await client.post(f"/api/releases/{first.json()['id']}/archive")

    off_preview = await client.get(
        "/api/settings/version-numbering/preview",
        params={"enabled": "false"},
    )
    assert off_preview.status_code == 200
    off_map = {item["release_date"]: item for item in off_preview.json()["items"]}
    assert off_map["2026-12-08"]["next_name"] == "2026-12-08"
    assert off_map["2026-12-22"]["next_name"] == "2026-12-22"

    disabled = await client.put("/api/settings/version-numbering", json={"enabled": False})
    assert disabled.status_code == 200
    assert disabled.json()["enabled"] is False

    # Unpublished release switches to date as name, new release also uses date as name.
    created_off = await client.post("/api/releases", json={"release_date": "2026-12-31"})
    assert created_off.status_code == 201
    assert created_off.json()["name"] == "2026-12-31"
    active = await client.get("/api/releases?page_size=100")
    active_names = {item["release_date"]: item["name"] for item in active.json()["items"]}
    assert active_names == {"2026-12-22": "2026-12-22", "2026-12-31": "2026-12-31"}

    # Push plan also uses release date when numbering is off.
    plan = await client.get(f"/api/releases/{second.json()['id']}/push-plan")
    assert plan.status_code == 200
    assert plan.json()["version_name"] == "2026-12-22"

    # Turning numbering back on restores archived V1.9.13 and numbers unpublished from start_version.
    enabled_again = await client.put(
        "/api/settings/version-numbering",
        json={"enabled": True, "start_version": "V1.9.99"},
    )
    assert enabled_again.status_code == 200
    all_releases = await client.get("/api/releases?page_size=100&include_archived=true")
    restored = {item["release_date"]: item["name"] for item in all_releases.json()["items"]}
    assert restored == {
        "2026-12-08": "V1.9.13",
        "2026-12-22": "V1.9.99",
        "2026-12-31": "V1.10.0",
    }
