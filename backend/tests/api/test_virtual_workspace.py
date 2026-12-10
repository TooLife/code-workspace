from __future__ import annotations

import pytest


@pytest.mark.asyncio
async def test_virtual_workspace_is_only_a_definition(client) -> None:
    requirement = await client.post(
        "/api/requirements",
        json={"key": "VIR-1", "title": "虚拟", "content_md": ""},
    )
    repository = await client.post(
        "/api/repositories",
        json={"alias": "orders", "remote_url": "https://example.test/orders.git"},
    )
    created = await client.post(
        "/api/workspaces",
        json={
            "slug": "orders-virtual",
            "description": "只登记",
            "kind": "virtual",
            "requirement_id": requirement.json()["id"],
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
    assert created.status_code == 201
    body = created.json()
    assert body["kind"] == "virtual"
    assert body["requirement_id"] == requirement.json()["id"]
    assert body["local_state"] == "not_created"
    assert body["repositories"][0]["branch"] == "feature/orders"
