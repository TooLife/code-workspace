from __future__ import annotations

import pytest


@pytest.mark.asyncio
async def test_repository_lists_requirements_strictly_from_workspaces(client) -> None:
    repository = await client.post(
        "/api/repositories",
        json={"alias": "orders", "remote_url": "https://example.test/orders.git"},
    )
    other = await client.post(
        "/api/repositories",
        json={"alias": "billing", "remote_url": "https://example.test/billing.git"},
    )
    unlinked = await client.post(
        "/api/requirements",
        json={"key": "MAP-1", "title": "无工作区需求"},
    )
    assert "repositories" not in unlinked.json()

    covered = await client.post("/api/requirements", json={"key": "MAP-2", "title": "工作区需求"})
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
    other_req = await client.post("/api/requirements", json={"key": "MAP-4", "title": "另仓"})
    await client.post(
        "/api/workspaces",
        json={
            "slug": "other-ws",
            "description": "",
            "kind": "virtual",
            "requirement_id": other_req.json()["id"],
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
    listed = await client.get(f"/api/repositories/{repository.json()['id']}/requirements")
    assert listed.status_code == 200
    assert [item["key"] for item in listed.json()] == ["MAP-2"]
    assert listed.json()[0]["id"] == covered.json()["id"]
