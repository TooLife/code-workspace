from __future__ import annotations

import pytest


@pytest.mark.asyncio
async def test_ai_summary_stays_off_until_enabled(client) -> None:
    created = await client.post(
        "/api/repositories",
        json={"alias": "orders", "remote_url": "https://example.test/orders.git"},
    )
    assert created.status_code == 201
    assert created.json()["ai_summary_enabled"] is False
    assert created.json()["review_enabled"] is True

    enabled = await client.patch(
        f"/api/repositories/{created.json()['id']}",
        json={"ai_summary_enabled": True},
    )
    assert enabled.status_code == 200
    assert enabled.json()["ai_summary_enabled"] is True
    saved = await client.patch(
        f"/api/repositories/{created.json()['id']}",
        json={
            "ai_summary_json": '{"domain":"订单","summary":"管理订单"}',
            "ai_summary_head": "abc",
            "ai_summary_error": "",
        },
    )
    assert saved.status_code == 200
    assert saved.json()["ai_summary_json"] == '{"domain":"订单","summary":"管理订单"}'
    assert saved.json()["ai_summary_head"] == "abc"
    assert saved.json()["ai_summary_updated_at"]
