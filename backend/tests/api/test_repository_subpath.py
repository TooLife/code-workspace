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
