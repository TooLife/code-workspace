from __future__ import annotations

import json
import os
from pathlib import Path

from sqlalchemy import text


async def test_system_version_reports_source_mode_and_package_version(client):
    root_pkg = Path(__file__).resolve().parents[3] / "package.json"
    expected_version = json.loads(root_pkg.read_text(encoding="utf-8"))["version"]

    health = await client.get("/health")
    assert health.status_code == 200
    assert health.json() == {"status": "ok"}

    response = await client.get("/api/system/version")
    assert response.status_code == 200
    body = response.json()
    assert body["version"] == expected_version
    assert body["runtime_mode"] == "source"
    assert body["pid"] == os.getpid()
    assert body["repo_root"]
    assert body["started_at"]
    assert body["alembic_head"]
    assert body["schema_status"] == "unknown"


async def test_system_version_reports_alembic_schema_status(client, session_maker):
    initial = (await client.get("/api/system/version")).json()
    head = initial["alembic_head"]
    assert head

    async with session_maker() as session:
        await session.execute(
            text("CREATE TABLE alembic_version (version_num VARCHAR(32) NOT NULL)")
        )
        await session.execute(
            text("INSERT INTO alembic_version (version_num) VALUES (:rev)"),
            {"rev": head},
        )
        await session.commit()

    up_to_date = (await client.get("/api/system/version")).json()
    assert up_to_date["alembic_current"] == head
    assert up_to_date["schema_status"] == "up_to_date"

    async with session_maker() as session:
        await session.execute(text("UPDATE alembic_version SET version_num = '0001'"))
        await session.commit()

    pending = (await client.get("/api/system/version")).json()
    assert pending["alembic_current"] == "0001"
    assert pending["schema_status"] == "pending_migration"


async def test_system_version_hides_host_details_in_docker_mode(client, monkeypatch):
    monkeypatch.setenv("CWM_RUNTIME_MODE", "docker")
    monkeypatch.setenv("CWM_GIT_COMMIT", "abc1234")

    response = await client.get("/api/system/version")
    assert response.status_code == 200
    body = response.json()
    assert body["runtime_mode"] == "docker"
    assert body["repo_root"] == ""
    assert body["pid"] is None
    assert body["commit"] == "abc1234"


async def test_chat_action_card_supports_system_upgrade_intent_and_patch(client):
    session_res = await client.post("/api/chats", json={"title": "系统升级测试"})
    assert session_res.status_code == 201
    session_id = session_res.json()["id"]

    msg_res = await client.post(
        f"/api/chats/{session_id}/messages",
        json={
            "role": "assistant",
            "content_md": "检测到新版本 v0.2.0",
            "action_cards": [
                {
                    "intent": "system_upgrade",
                    "title": "系统升级：v0.1.93 → v0.2.0",
                    "payload": {"target_tag": "v0.2.0", "sync_backend": True},
                    "preview": {"from_version": "0.1.93", "target_tag": "v0.2.0"},
                }
            ],
        },
    )
    assert msg_res.status_code == 201
    card_id = msg_res.json()["action_cards"][0]["id"]

    patch_res = await client.patch(
        f"/api/chats/actions/{card_id}",
        json={
            "status": "succeeded",
            "result": {
                "from_version": "0.1.93",
                "to_version": "0.2.0",
                "applied_migrations": ["0016"],
            },
            "error_message": "",
        },
    )
    assert patch_res.status_code == 200
    updated = patch_res.json()
    assert updated["intent"] == "system_upgrade"
    assert updated["status"] == "succeeded"
    assert updated["result"]["to_version"] == "0.2.0"
