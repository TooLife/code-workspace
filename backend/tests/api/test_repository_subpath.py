from __future__ import annotations

import pytest


@pytest.mark.asyncio
async def test_repository_subpath_stays_inside_the_checkout(client) -> None:
    created = await client.post(
        "/api/repositories",
        json={
            "alias": "orders",
            "remote_url": "https://example.test/orders.git",
            "subpath": "services/orders",
        },
    )
    assert created.status_code == 201
    assert created.json()["subpath"] == "services/orders"

    escaped = await client.patch(
        f"/api/repositories/{created.json()['id']}",
        json={"subpath": "../secret"},
    )
    assert escaped.status_code == 400
    assert escaped.json()["message"] == "子目录必须是仓库内相对路径"
    assert (await client.get(f"/api/repositories/{created.json()['id']}")).json()["subpath"] == (
        "services/orders"
    )

    absolute = await client.post(
        "/api/repositories",
        json={"alias": "billing", "remote_url": "https://example.test/billing.git", "subpath": "/tmp"},
    )
    assert absolute.status_code == 400


@pytest.mark.asyncio
async def test_update_repository_alias_keeps_links_and_enforces_uniqueness(client) -> None:
    repo_a = await client.post(
        "/api/repositories",
        json={"alias": "orders-old", "remote_url": "https://example.test/orders.git"},
    )
    repo_b = await client.post(
        "/api/repositories",
        json={"alias": "billing", "remote_url": "https://example.test/billing.git"},
    )
    assert repo_a.status_code == 201
    assert repo_b.status_code == 201
    repo_a_id = repo_a.json()["id"]

    ws = await client.post(
        "/api/workspaces",
        json={
            "slug": "orders-ws",
            "description": "demo",
            "kind": "local",
            "repositories": [
                {"repository_id": repo_a_id, "branch": "feat/demo", "mode": "worktree"}
            ],
        },
    )
    assert ws.status_code == 201

    duplicate = await client.patch(f"/api/repositories/{repo_a_id}", json={"alias": "billing"})
    assert duplicate.status_code == 409
    assert duplicate.json()["code"] == "REPOSITORY_ALIAS_TAKEN"

    renamed = await client.patch(f"/api/repositories/{repo_a_id}", json={"alias": "orders-new"})
    assert renamed.status_code == 200
    assert renamed.json()["alias"] == "orders-new"

    ws_after = await client.get(f"/api/workspaces/{ws.json()['id']}")
    assert ws_after.status_code == 200
    assert ws_after.json()["repositories"][0]["repository_id"] == repo_a_id
