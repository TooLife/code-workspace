from __future__ import annotations

import pytest


@pytest.mark.asyncio
async def test_archived_release_and_workspace_can_be_restored(client) -> None:
    release = await client.post(
        "/api/releases", json={"name": "archive-me", "notes_md": "", "release_date": "2026-12-08"}
    )
    archived = await client.post(f"/api/releases/{release.json()['id']}/archive")
    assert archived.json()["archived_at"] is not None
    restored = await client.post(f"/api/releases/{release.json()['id']}/restore")
    assert restored.status_code == 200
    assert restored.json()["archived_at"] is None
    assert restored.json()["published_at"] is not None
    locked = await client.patch(
        f"/api/releases/{release.json()['id']}",
        json={"notes_md": "改说明"},
    )
    assert locked.status_code == 409
    assert locked.json()["message"] == "请选择未发布、未归档的批次"
    again = await client.post(f"/api/releases/{release.json()['id']}/archive")
    assert again.status_code == 200
    assert again.json()["archived_at"] is not None

    workspace = await client.post(
        "/api/workspaces",
        json={"slug": "archive-ws", "description": "", "kind": "virtual", "repositories": []},
    )
    hidden = await client.post(f"/api/workspaces/{workspace.json()['id']}/archive")
    assert hidden.json()["archived_at"] is not None
    shown = await client.post(f"/api/workspaces/{workspace.json()['id']}/restore")
    assert shown.status_code == 200
    assert shown.json()["archived_at"] is None

    requirement = await client.post(
        "/api/requirements", json={"key": "ARC-1", "title": "随版本", "content_md": ""}
    )
    linked = await client.post(
        "/api/workspaces",
        json={
            "slug": "linked-ws",
            "description": "",
            "kind": "virtual",
            "requirement_id": requirement.json()["id"],
            "repositories": [],
        },
    )
    rejected = await client.post(f"/api/workspaces/{linked.json()['id']}/archive")
    assert rejected.status_code == 409


@pytest.mark.asyncio
async def test_archived_release_and_workspace_reject_later_writes(client) -> None:
    requirement = await client.post(
        "/api/requirements", json={"key": "ARC-LOCK", "title": "锁定", "content_md": ""}
    )
    release = await client.post(
        "/api/releases",
        json={"name": "lock-rel", "notes_md": "", "release_date": "2026-12-08"},
    )
    linked = await client.put(
        f"/api/releases/{release.json()['id']}/requirements",
        json={"requirement_ids": [requirement.json()["id"]]},
    )
    assert linked.status_code == 200
    archived = await client.post(f"/api/releases/{release.json()['id']}/archive")
    assert archived.status_code == 200
    rejected = await client.patch(
        f"/api/requirements/{requirement.json()['id']}",
        json={"title": "改标题"},
    )
    assert rejected.status_code == 409
    assert rejected.json()["code"] == "ARCHIVED_READ_ONLY"
    assert rejected.json()["message"] == "内容已归档，请先在归档中心恢复相关版本"

    workspace = await client.post(
        "/api/workspaces",
        json={"slug": "locked-ws", "description": "", "kind": "virtual", "repositories": []},
    )
    hidden = await client.post(f"/api/workspaces/{workspace.json()['id']}/archive")
    assert hidden.status_code == 200
    blocked = await client.patch(
        f"/api/workspaces/{workspace.json()['id']}",
        json={"description": "改说明"},
    )
    assert blocked.status_code == 409
    assert blocked.json()["message"] == "内容已归档，请先在归档中心恢复该 Workspace"


@pytest.mark.asyncio
async def test_archive_preview_counts_requirements_and_workspaces(client) -> None:
    requirement = await client.post(
        "/api/requirements", json={"key": "ARC-PREVIEW", "title": "预览", "content_md": ""}
    )
    workspace = await client.post(
        "/api/workspaces",
        json={
            "slug": "preview-ws",
            "description": "",
            "kind": "virtual",
            "requirement_id": requirement.json()["id"],
            "repositories": [],
        },
    )
    assert workspace.status_code == 201
    release = await client.post(
        "/api/releases",
        json={"name": "preview-rel", "notes_md": "", "release_date": "2026-12-08"},
    )
    linked = await client.put(
        f"/api/releases/{release.json()['id']}/requirements",
        json={"requirement_ids": [requirement.json()["id"]]},
    )
    assert linked.status_code == 200
    preview = await client.get(f"/api/releases/{release.json()['id']}/archive-preview")
    assert preview.status_code == 200
    body = preview.json()
    assert body["requirement_count"] == 1
    assert body["workspace_count"] == 1
    assert body["requirements"][0]["key"] == "ARC-PREVIEW"
    assert body["requirements"][0]["workspace_slug"] == "preview-ws"
    missing = await client.get("/api/releases/00000000-0000-0000-0000-000000000000/archive-preview")
    assert missing.status_code == 404
    archived = await client.post(f"/api/releases/{release.json()['id']}/archive")
    assert archived.status_code == 200
    hidden_requirements = await client.get("/api/requirements")
    assert all(item["key"] != "ARC-PREVIEW" for item in hidden_requirements.json()["items"])
    hidden_workspaces = await client.get("/api/workspaces")
    assert all(item["slug"] != "preview-ws" for item in hidden_workspaces.json()["items"])
    included = await client.get("/api/workspaces?include_archived=true")
    assert any(item["slug"] == "preview-ws" for item in included.json()["items"])
    open_releases = await client.get("/api/releases")
    assert all(item["id"] != release.json()["id"] for item in open_releases.json()["items"])
    every_release = await client.get("/api/releases?include_archived=true")
    assert any(item["id"] == release.json()["id"] for item in every_release.json()["items"])
