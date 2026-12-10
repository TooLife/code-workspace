from __future__ import annotations

import pytest


@pytest.mark.asyncio
async def test_repository_lists_effective_requirements(client) -> None:
    repository = await client.post(
        "/api/repositories",
        json={"alias": "orders", "remote_url": "https://example.test/orders.git"},
    )
    other = await client.post(
        "/api/repositories",
        json={"alias": "billing", "remote_url": "https://example.test/billing.git"},
    )
    mapped = await client.post(
        "/api/requirements",
        json={
            "key": "MAP-1",
            "title": "映射",
            "repositories": [{"repository_id": repository.json()["id"], "branch": "main"}],
        },
    )
    covered = await client.post("/api/requirements", json={"key": "MAP-2", "title": "工作区"})
    await client.post(
        "/api/workspaces",
        json={
            "slug": "covered-ws",
            "description": "",
            "kind": "virtual",
            "requirement_id": covered.json()["id"],
            "repositories": [
                {
                    "repository_id": repository.json()["id"],
                    "branch": "feature/orders",
                    "from_ref": "",
                    "mode": "worktree",
                }
            ],
        },
    )
    replaced = await client.post("/api/requirements", json={"key": "MAP-4", "title": "另仓"})
    await client.post(
        "/api/workspaces",
        json={
            "slug": "other-ws",
            "description": "",
            "kind": "virtual",
            "requirement_id": replaced.json()["id"],
            "repositories": [
                {
                    "repository_id": other.json()["id"],
                    "branch": "main",
                    "from_ref": "",
                    "mode": "worktree",
                }
            ],
        },
    )
    await client.patch(
        f"/api/requirements/{replaced.json()['id']}",
        json={"repositories": [{"repository_id": repository.json()["id"], "branch": "stale"}]},
    )
    listed = await client.get(f"/api/repositories/{repository.json()['id']}/requirements")
    assert listed.status_code == 200
    assert [item["key"] for item in listed.json()] == ["MAP-1", "MAP-2"]
    assert listed.json()[0]["id"] == mapped.json()["id"]
