from __future__ import annotations

import pytest


@pytest.mark.asyncio
async def test_notification_test_sends_the_saved_channel(client, monkeypatch) -> None:
    seen: dict[str, str] = {}

    async def fake_deliver(
        platform: str, webhook: str, secret: str, content: str
    ) -> dict[str, str]:
        seen["platform"] = platform
        seen["content"] = content
        assert secret == ""
        assert webhook.startswith("https://qyapi.weixin.qq.com/")
        return {"state": "sent", "message": "平台已接收"}

    monkeypatch.setattr("app.modules.notifications.delivery.deliver", fake_deliver)
    missing = await client.post("/api/notifications/plan/test")
    assert missing.status_code == 400
    assert missing.json()["message"] == "请先保存 Webhook"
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
    sent = await client.post("/api/notifications/plan/test")
    assert sent.status_code == 200
    assert sent.json() == {"state": "sent", "message": "平台已接收"}
    assert seen["platform"] == "wecom"
    assert "版本计划通知测试，请忽略。" in seen["content"]
    review = await client.put(
        "/api/notifications",
        json={
            "channels": [
                {
                    "platform": "feishu",
                    "purpose": "review",
                    "webhook": "https://open.feishu.cn/open-apis/bot/v2/hook/demo",
                    "secret": "",
                }
            ]
        },
    )
    assert review.status_code == 200
    purposes = {item["purpose"] for item in review.json()}
    assert purposes == {"plan", "review"}
    kept = await client.put(
        "/api/notifications",
        json={
            "channels": [
                {
                    "platform": "wecom",
                    "purpose": "plan",
                    "webhook": "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test",
                    "secret": "kept-secret",
                }
            ]
        },
    )
    assert kept.status_code == 200
    again = await client.put(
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
    assert again.status_code == 200
    plan = next(item for item in again.json() if item["purpose"] == "plan")
    assert plan["secret_set"] is True
    cleared = await client.delete("/api/notifications/review")
    assert cleared.status_code == 200
    assert {item["purpose"] for item in cleared.json()} == {"plan"}
    rejected = await client.delete("/api/notifications/other")
    assert rejected.status_code == 400
    assert rejected.json()["message"] == "功能无效"
    invalid = await client.post("/api/notifications/other/test")
    assert invalid.status_code == 400
    assert invalid.json()["message"] == "功能无效"


@pytest.mark.asyncio
async def test_notification_webhook_ssrf_validation_and_non_json_delivery_unknown(
    client, monkeypatch
) -> None:
    from app.modules.notifications import delivery

    spoofed_urls = [
        ("wecom", "https://qyapi.weixin.qq.com.evil.com/cgi-bin/webhook/send?key=1"),
        ("wecom", "http://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=1"),
        ("wecom", "https://user:pass@qyapi.weixin.qq.com/cgi-bin/webhook/send?key=1"),
        ("feishu", "https://127.0.0.1/open-apis/bot/v2/hook/demo"),
        ("feishu", "https://open.feishu.cn/evil/path"),
    ]
    for platform, webhook in spoofed_urls:
        res = await client.put(
            "/api/notifications",
            json={
                "channels": [
                    {"platform": platform, "purpose": "plan", "webhook": webhook, "secret": ""}
                ]
            },
        )
        assert res.status_code == 400, f"expected 400 for {webhook}"
        assert res.json()["code"] == "WEBHOOK_INVALID"

    class _FakeResponse:
        def __init__(self, body: object, *, raises_json: bool = False) -> None:
            self.status_code = 200
            self._body = body
            self._raises_json = raises_json

        def json(self) -> object:
            if self._raises_json:
                raise ValueError("not json")
            return self._body

    def _make_client_cls(resp: _FakeResponse):
        class _FakeClient:
            def __init__(self, *args, **kwargs) -> None:
                pass

            async def __aenter__(self):
                return self

            async def __aexit__(self, *args) -> None:
                return None

            async def post(self, url: str, json: dict):
                return resp

        return _FakeClient

    for fake_resp in [_FakeResponse("<html>bad</html>", raises_json=True), _FakeResponse([1, 2])]:
        monkeypatch.setattr(
            "app.modules.notifications.delivery.httpx.AsyncClient", _make_client_cls(fake_resp)
        )
        result = await delivery.deliver(
            "wecom",
            "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test",
            "",
            "hello",
        )
        assert result["state"] == "unknown"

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
    tested = await client.post("/api/notifications/plan/test")
    assert tested.status_code == 200
    assert tested.json()["state"] == "unknown"
