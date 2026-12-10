from __future__ import annotations

import pytest


@pytest.mark.asyncio
async def test_workspace_mount_keeps_its_own_subpath(client) -> None:
    repository = await client.post(
        "/api/repositories",
        json={
            "alias": "orders",
            "remote_url": "https://example.test/orders.git",
            "subpath": "services/orders",
        },
    )
    created = await client.post(
        "/api/workspaces",
        json={
            "slug": "orders-ws",
            "description": "",
            "kind": "local",
            "repositories": [
                {
                    "repository_id": repository.json()["id"],
                    "branch": "feature/orders",
                    "from_ref": "main",
                    "mode": "worktree",
                    "subpath": "apps/orders",
                }
            ],
        },
    )
    assert created.status_code == 201
    assert created.json()["repositories"][0]["subpath"] == "apps/orders"

    rejected = await client.patch(
        f"/api/workspaces/{created.json()['id']}",
        json={
            "repositories": [
                {
                    "repository_id": repository.json()["id"],
                    "branch": "feature/orders",
                    "from_ref": "main",
                    "mode": "worktree",
                    "subpath": "../secret",
                }
            ]
        },
    )
    assert rejected.status_code == 400
    assert rejected.json()["message"] == "子目录无效"
    kept = await client.get(f"/api/workspaces/{created.json()['id']}")
    assert kept.json()["repositories"][0]["subpath"] == "apps/orders"
