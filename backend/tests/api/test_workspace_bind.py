from __future__ import annotations

import pytest


@pytest.mark.asyncio
async def test_bind_workspace_to_requirement(client) -> None:
    requirement = await client.post(
        "/api/requirements",
        json={"key": "BIND-1", "title": "绑定", "content_md": ""},
    )
    workspace = await client.post(
        "/api/workspaces",
        json={"slug": "bind-me", "description": "", "kind": "local", "repositories": []},
    )
    assert workspace.status_code == 201
    bound = await client.patch(
        f"/api/workspaces/{workspace.json()['id']}",
        json={"requirement_id": requirement.json()["id"]},
    )
    assert bound.status_code == 200
    assert bound.json()["requirement_id"] == requirement.json()["id"]
    missing = await client.patch(
        f"/api/workspaces/{workspace.json()['id']}",
        json={"requirement_id": "00000000-0000-0000-0000-000000000000"},
    )
    assert missing.status_code == 404
