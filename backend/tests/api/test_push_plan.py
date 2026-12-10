from __future__ import annotations

import pytest


@pytest.mark.asyncio
async def test_push_plan_defaults_and_saved_draft(client) -> None:
    settings = await client.get("/api/settings/push-plan")
    assert settings.status_code == 200
    assert settings.json() == {"project_name": "中台 - 供端商品域", "version_type": "小版本"}
    renamed = await client.patch("/api/settings/push-plan", json={"project_name": "供端商品"})
    assert renamed.status_code == 200
    assert renamed.json()["project_name"] == "供端商品"
    assert renamed.json()["version_type"] == "小版本"

    requirement = await client.post(
        "/api/requirements",
        json={"key": "PAY-9", "title": "支付", "content_md": "wiki https://example.test/doc"},
    )
    release = await client.post("/api/releases", json={"name": "plan-1", "notes_md": ""})
    linked = await client.post(
        f"/api/releases/{release.json()['id']}/requirements",
        json={"requirement_id": requirement.json()["id"]},
    )
    assert linked.status_code == 200

    draft = await client.get(f"/api/releases/{release.json()['id']}/push-plan")
    assert draft.status_code == 200
    body = draft.json()
    assert body["project_name"] == "供端商品"
    assert body["requirements"] == [{"key": "PAY-9", "title": "支付"}]
    assert "content_md" not in body["requirements"][0]

    saved = await client.put(
        f"/api/releases/{release.json()['id']}/push-plan",
        json={"wiki": "https://example.test/doc", "scripts": "select 1"},
    )
    assert saved.status_code == 200
    assert saved.json()["wiki"] == "https://example.test/doc"
    assert saved.json()["scripts"] == "select 1"
    assert saved.json()["project_name"] == "供端商品"

    source = await client.get(f"/api/releases/{release.json()['id']}/push-plan/ai-source")
    assert source.status_code == 200
    assert source.json()["requirements"][0]["content_md"] == "wiki https://example.test/doc"
    missing = await client.get("/api/releases/00000000-0000-0000-0000-000000000000/push-plan")
    assert missing.status_code == 404
