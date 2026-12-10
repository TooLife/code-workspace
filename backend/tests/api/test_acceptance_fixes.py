from __future__ import annotations

import pytest
from sqlalchemy import select

from app.core.config import AppConfig, SecurityConfig, ServerConfig, validate_runtime_security
from app.core.crypto import decrypt_secret
from app.modules.notifications.models import NotificationChannelModel


@pytest.mark.asyncio
async def test_repository_remote_url_rejects_credentials_and_http(client):
    bad_urls = [
        "https://user:secret_token@github.com/org/repo.git",
        "https://token@github.com/org/repo.git",
        "http://insecure.example.com/org/repo.git",
        "file:///tmp/local-repo.git",
        "/tmp/local-repo.git",
        "https://github.com/org/repo.git?token=abc",
        "ssh://user:pass@git.example.com/org/repo.git",
    ]
    for index, url in enumerate(bad_urls):
        response = await client.post(
            "/api/repositories",
            json={"alias": f"bad-{index}", "remote_url": url},
        )
        assert response.status_code == 400, f"expected 400 for {url}, got {response.status_code}"
        assert response.json()["code"] == "INVALID_REMOTE_URL"

    https_ok = await client.post(
        "/api/repositories",
        json={"alias": "ok-https", "remote_url": "https://github.com/org/repo.git"},
    )
    assert https_ok.status_code == 201
    ssh_ok = await client.post(
        "/api/repositories",
        json={"alias": "ok-ssh", "remote_url": "git@github.com:org/repo.git"},
    )
    assert ssh_ok.status_code == 201
    ssh_scheme = await client.post(
        "/api/repositories",
        json={"alias": "ok-ssh-url", "remote_url": "ssh://git@git.example.com:2222/org/repo.git"},
    )
    assert ssh_scheme.status_code == 201

    bad_patch = await client.patch(
        f"/api/repositories/{https_ok.json()['id']}",
        json={"remote_url": "https://user:pass@github.com/org/repo.git"},
    )
    assert bad_patch.status_code == 400
    assert bad_patch.json()["code"] == "INVALID_REMOTE_URL"


@pytest.mark.asyncio
async def test_manual_ai_summary_clears_stale_error(client):
    created = await client.post(
        "/api/repositories",
        json={"alias": "summary-repo", "remote_url": "https://example.test/summary.git"},
    )
    repo_id = created.json()["id"]
    failed = await client.patch(
        f"/api/repositories/{repo_id}",
        json={"ai_summary_error": "fetch failed"},
    )
    assert failed.json()["ai_summary_error"] == "fetch failed"

    revised = await client.patch(
        f"/api/repositories/{repo_id}",
        json={"ai_summary_json": '{"domain":"商品域","userRevised":true}'},
    )
    assert revised.status_code == 200
    assert revised.json()["ai_summary_error"] == ""


@pytest.mark.asyncio
async def test_hash_prefixed_requirement_key_and_cancelled_exclusion(client):
    created = await client.post(
        "/api/requirements",
        json={"key": "#33019", "title": "交易平台-新产品准入", "content_md": "## 背景"},
    )
    assert created.status_code == 201
    req_id = created.json()["id"]
    assert created.json()["key"] == "#33019"

    ws = await client.post(
        "/api/workspaces",
        json={"slug": "ws-cancel-test", "kind": "virtual", "requirement_id": req_id},
    )
    assert ws.status_code == 201

    cancelled = await client.post(f"/api/requirements/{req_id}/cancel")
    assert cancelled.status_code == 200

    active_reqs = await client.get("/api/requirements?page_size=100")
    assert [row["id"] for row in active_reqs.json()["items"]] == []

    active_ws = await client.get("/api/workspaces?page_size=100")
    assert [row["id"] for row in active_ws.json()["items"]] == []

    archived_reqs = await client.get("/api/archive/requirements")
    assert [row["id"] for row in archived_reqs.json()["items"]] == [req_id]

    restored = await client.post(f"/api/requirements/{req_id}/restore")
    assert restored.status_code == 200
    active_after = await client.get("/api/requirements?page_size=100")
    assert [row["id"] for row in active_after.json()["items"]] == [req_id]


@pytest.mark.asyncio
async def test_virtual_workspace_delete_and_mount_promotion(client):
    virtual_ws = await client.post(
        "/api/workspaces",
        json={"slug": "ws-virtual-del", "kind": "virtual"},
    )
    assert virtual_ws.status_code == 201
    ws_id = virtual_ws.json()["id"]

    deleted = await client.delete(f"/api/workspaces/{ws_id}")
    assert deleted.status_code == 204
    assert (await client.get(f"/api/workspaces/{ws_id}")).status_code == 404

    promoted_ws = await client.post(
        "/api/workspaces",
        json={"slug": "ws-virtual-promote", "kind": "virtual"},
    )
    promoted_id = promoted_ws.json()["id"]
    receipt = await client.post(
        f"/api/workspaces/{promoted_id}/mount-receipts",
        json={"state": "ready", "directory": "/tmp/cw-ws-virtual-promote"},
    )
    assert receipt.status_code == 201
    detail = await client.get(f"/api/workspaces/{promoted_id}")
    assert detail.json()["kind"] == "local"
    assert detail.json()["local_state"] == "ready"


@pytest.mark.asyncio
async def test_notification_secret_encrypted_at_rest(client, session_maker):
    saved = await client.put(
        "/api/notifications",
        json={
            "channels": [
                {
                    "platform": "feishu",
                    "purpose": "review",
                    "webhook": "https://open.feishu.cn/open-apis/bot/v2/hook/test-key",
                    "secret": "my-super-secret",
                }
            ]
        },
    )
    assert saved.status_code == 200
    assert saved.json()[0]["secret_set"] is True

    async with session_maker() as session:
        row = await session.scalar(
            select(NotificationChannelModel).where(NotificationChannelModel.purpose == "review")
        )
        assert row is not None
        assert row.secret.startswith("enc:v1:")
        assert "my-super-secret" not in row.secret
        assert decrypt_secret(row.secret) == "my-super-secret"


def test_validate_runtime_security_guards_production():
    dev_ok = AppConfig(server=ServerConfig(app_env="development", cors_origins=["*"]))
    validate_runtime_security(dev_ok)

    prod_wildcard = AppConfig(
        server=ServerConfig(app_env="production", cors_origins=["*"]),
        security=SecurityConfig(secret_key="strong-key"),
    )
    with pytest.raises(ValueError, match="通配符"):
        validate_runtime_security(prod_wildcard)

    prod_no_secret = AppConfig(
        server=ServerConfig(app_env="production", cors_origins=["http://127.0.0.1:4317"]),
        security=SecurityConfig(secret_key=""),
    )
    with pytest.raises(ValueError, match="secret_key"):
        validate_runtime_security(prod_no_secret)

    prod_ok = AppConfig(
        server=ServerConfig(app_env="production", cors_origins=["http://127.0.0.1:4317"]),
        security=SecurityConfig(secret_key="strong-key"),
    )
    validate_runtime_security(prod_ok)
