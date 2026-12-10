from __future__ import annotations

import pytest


@pytest.mark.asyncio
async def test_push_plan_notify_previews_then_records_delivery(client, monkeypatch) -> None:
    async def fake_deliver(
        platform: str, webhook: str, secret: str, content: str
    ) -> dict[str, str]:
        assert platform == "wecom"
        assert "版本信息" in content
        return {"state": "sent", "message": "平台已接收"}

    monkeypatch.setattr("app.modules.notifications.delivery.deliver", fake_deliver)
    saved = await client.put(
        "/api/notifications",
        json={
            "channels": [
                {
                    "platform": "wecom",
                    "purpose": "plan",
                    "webhook": "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test",
                    "secret": "",
                }
            ]
        },
    )
    assert saved.status_code == 200
    assert saved.json()[0]["purpose"] == "plan"
    release = await client.post("/api/releases", json={"name": "notify-1", "notes_md": ""})
    release_id = release.json()["id"]
    missing = await client.get(f"/api/releases/{release_id}/push-plan/notification-preview")
    assert missing.status_code == 200
    preview = missing.json()
    assert preview["platform"] == "wecom"
    assert "notify-1" in preview["content"]
    rejected = await client.post(
        f"/api/releases/{release_id}/push-plan/notify",
        json={"token": "stale", "content": "其他文本"},
    )
    assert rejected.status_code == 409
    sent = await client.post(
        f"/api/releases/{release_id}/push-plan/notify",
        json={"token": preview["token"], "content": preview["content"]},
    )
    assert sent.status_code == 200
    assert sent.json() == {"state": "sent", "message": "平台已接收"}
    again = await client.post(
        f"/api/releases/{release_id}/push-plan/notify",
        json={"token": preview["token"], "content": preview["content"]},
    )
    assert again.status_code == 409
    history = await client.get(f"/api/releases/{release_id}/push-plan/deliveries")
    assert history.status_code == 200
    assert history.json()[0]["state"] == "sent"
