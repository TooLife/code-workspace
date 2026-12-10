from __future__ import annotations

import pytest


@pytest.mark.asyncio
async def test_review_notification_uses_the_latest_summary(client, monkeypatch) -> None:
    sent: list[str] = []

    async def fake_deliver(
        platform: str, webhook: str, secret: str, content: str
    ) -> dict[str, str]:
        assert platform == "feishu"
        sent.append(content)
        return {"state": "sent", "message": "平台已接收"}

    monkeypatch.setattr("app.modules.notifications.delivery.deliver", fake_deliver)
    release = await client.post("/api/releases", json={"name": "review-note", "notes_md": ""})
    release_id = release.json()["id"]
    await client.post(
        "/api/reviews",
        json={"release_id": release_id, "result": "WARN", "summary": "【版本审查】review-note"},
    )
    missing = await client.get(f"/api/releases/{release_id}/review/notification-preview")
    assert missing.status_code == 409
    saved = await client.put(
        "/api/notifications",
        json={
            "channels": [
                {
                    "platform": "feishu",
                    "purpose": "review",
                    "webhook": "https://open.feishu.cn/open-apis/bot/v2/hook/test",
                    "secret": "",
                }
            ]
        },
    )
    assert saved.status_code == 200
    preview = await client.get(f"/api/releases/{release_id}/review/notification-preview")
    assert preview.status_code == 200
    assert "【版本审查】review-note" in preview.json()["content"]
    sent_response = await client.post(
        f"/api/releases/{release_id}/review/notify",
        json={"token": preview.json()["token"], "confirm_repeat": False},
    )
    assert sent_response.status_code == 200
    assert sent == ["【版本审查】review-note"]
    repeated = await client.post(
        f"/api/releases/{release_id}/review/notify",
        json={"token": preview.json()["token"], "confirm_repeat": False},
    )
    assert repeated.status_code == 409
    history = await client.get(f"/api/releases/{release_id}/review/deliveries")
    assert history.status_code == 200
    assert history.json()[0]["state"] == "sent"
    assert "【版本审查】review-note" in history.json()[0]["content"]
