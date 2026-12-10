from __future__ import annotations

import pytest


@pytest.mark.asyncio
async def test_delete_repository_keeps_referenced_rows(client) -> None:
    repository = await client.post(
        "/api/repositories",
        json={"alias": "orders", "remote_url": "https://example.test/orders.git"},
    )
    repository_id = repository.json()["id"]
    removed = await client.delete(f"/api/repositories/{repository_id}")
    assert removed.status_code == 204
    assert (await client.get(f"/api/repositories/{repository_id}")).status_code == 404

    kept = await client.post(
        "/api/repositories",
        json={"alias": "billing", "remote_url": "https://example.test/billing.git"},
    )
    requirement = await client.post(
        "/api/requirements",
        json={
            "key": "DEL-1",
            "title": "映射",
            "repositories": [{"repository_id": kept.json()["id"], "branch": "main"}],
        },
    )
    blocked = await client.delete(f"/api/repositories/{kept.json()['id']}")
    assert blocked.status_code == 409
    assert blocked.json()["message"] == "仓库仍有需求或 Workspace 关联，请先解除关联"
    assert (await client.get(f"/api/repositories/{kept.json()['id']}")).status_code == 200

    await client.patch(f"/api/requirements/{requirement.json()['id']}", json={"repositories": []})
    workspace = await client.post(
        "/api/workspaces",
        json={
            "slug": "billing-ws",
            "description": "",
            "kind": "virtual",
            "repositories": [
                {
                    "repository_id": kept.json()["id"],
                    "branch": "main",
                    "from_ref": "",
                    "mode": "worktree",
                }
            ],
        },
    )
    assert workspace.status_code == 201
    still_blocked = await client.delete(f"/api/repositories/{kept.json()['id']}")
    assert still_blocked.status_code == 409
