from __future__ import annotations

import pytest

from app.core.config import get_settings


@pytest.mark.asyncio
async def test_member_im_handles_and_team_bot_native_mentions(client, monkeypatch) -> None:
    delivered: list[dict[str, object]] = []

    async def fake_deliver(
        platform: str,
        webhook: str,
        secret: str,
        content: str,
        *,
        mention_user_ids: list[str] | None = None,
        mention_mobiles: list[str] | None = None,
        mention_feishu_open_ids: list[tuple[str, str]] | None = None,
        mention_fallback_names: list[str] | None = None,
    ) -> dict[str, str]:
        delivered.append(
            {
                "platform": platform,
                "webhook": webhook,
                "secret": secret,
                "content": content,
                "mention_user_ids": list(mention_user_ids or []),
                "mention_mobiles": list(mention_mobiles or []),
                "mention_feishu_open_ids": list(mention_feishu_open_ids or []),
                "mention_fallback_names": list(mention_fallback_names or []),
            }
        )
        return {"state": "sent", "message": "平台已接收"}

    monkeypatch.setattr("app.modules.notifications.delivery.deliver", fake_deliver)

    # 1. Configure Jason & Alice profiles (Alice has WeCom + Feishu handles; Bob has none)
    res_alice = await client.patch(
        "/api/members/me",
        headers={"X-CWM-Member": "alice"},
        json={
            "display_name": "Alice",
            "aliases": ["爱丽丝"],
            "im_handles": {
                "wecom_userid": "alice_wc",
                "mobile": "13800138001",
                "feishu_open_id": "ou_alice_123",
            },
        },
    )
    assert res_alice.status_code == 200
    assert res_alice.json()["im_handles"]["wecom_userid"] == "alice_wc"

    res_bob = await client.patch(
        "/api/members/me",
        headers={"X-CWM-Member": "bob"},
        json={"display_name": "Bob", "aliases": []},
    )
    assert res_bob.status_code == 200

    # 2. Save WeCom "team" notification channel and send @Alice + @Bob reminder
    save_wecom = await client.put(
        "/api/notifications",
        json={
            "channels": [
                {
                    "platform": "wecom",
                    "purpose": "team",
                    "webhook": "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=team-demo",
                    "secret": "",
                }
            ]
        },
    )
    assert save_wecom.status_code == 200
    assert any(item["purpose"] == "team" for item in save_wecom.json())

    remind_wecom = await client.post(
        "/api/notifications/team/remind",
        headers={"X-CWM-Member": "jason"},
        json={
            "target_members": ["alice", "bob"],
            "title": "订单接口联调提醒",
            "content": "order-service 已更新至 test，请开始联调。",
        },
    )
    assert remind_wecom.status_code == 200
    body_wecom = remind_wecom.json()
    assert body_wecom["state"] == "sent"
    assert body_wecom["platform"] == "wecom"
    assert body_wecom["missing_im_handles"] == ["bob"]
    assert len(delivered) == 1
    assert delivered[0]["mention_user_ids"] == ["alice_wc"]
    assert delivered[0]["mention_fallback_names"] == ["Bob"]
    assert "订单接口联调提醒" in str(delivered[0]["content"])

    # 3. Switch "team" channel to Feishu and verify native <at> handle forwarding
    save_feishu = await client.put(
        "/api/notifications",
        json={
            "channels": [
                {
                    "platform": "feishu",
                    "purpose": "team",
                    "webhook": "https://open.feishu.cn/open-apis/bot/v2/hook/team-demo",
                    "secret": "",
                }
            ]
        },
    )
    assert save_feishu.status_code == 200

    remind_feishu = await client.post(
        "/api/notifications/team/remind",
        headers={"X-CWM-Member": "jason"},
        json={
            "target_members": ["alice"],
            "title": "飞书联调通知",
            "content": "请查看协作收件箱。",
            "confirm_repeat": True,
        },
    )
    assert remind_feishu.status_code == 200
    assert remind_feishu.json()["platform"] == "feishu"
    assert delivered[1]["mention_feishu_open_ids"] == [("ou_alice_123", "Alice")]


@pytest.mark.asyncio
async def test_handoff_deploy_watch_webhook_unlock_and_mcp_tools(client, monkeypatch) -> None:
    delivered: list[dict[str, object]] = []

    async def fake_deliver(
        platform: str,
        webhook: str,
        secret: str,
        content: str,
        *,
        mention_user_ids: list[str] | None = None,
        mention_mobiles: list[str] | None = None,
        mention_feishu_open_ids: list[tuple[str, str]] | None = None,
        mention_fallback_names: list[str] | None = None,
    ) -> dict[str, str]:
        delivered.append(
            {
                "platform": platform,
                "content": content,
                "mention_user_ids": list(mention_user_ids or []),
            }
        )
        return {"state": "sent", "message": "平台已接收"}

    monkeypatch.setattr("app.modules.notifications.delivery.deliver", fake_deliver)
    monkeypatch.setattr(get_settings().security, "webhook_token", "hook-secret-123")

    # Setup members + team bot + repository with pipeline_config
    await client.patch(
        "/api/members/me",
        headers={"X-CWM-Member": "jason"},
        json={"display_name": "Jason", "im_handles": {"wecom_userid": "jason_wc"}},
    )
    await client.patch(
        "/api/members/me",
        headers={"X-CWM-Member": "alice"},
        json={"display_name": "Alice", "im_handles": {"wecom_userid": "alice_wc"}},
    )
    await client.put(
        "/api/notifications",
        json={
            "channels": [
                {
                    "platform": "wecom",
                    "purpose": "team",
                    "webhook": "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=team-hook",
                    "secret": "",
                }
            ]
        },
    )
    repo_res = await client.post(
        "/api/repositories",
        json={
            "alias": "order-service",
            "remote_url": "https://git.example.com/team/order-service.git",
            "commit_compare_branch": "production",
            "pipeline_config": {
                "ci_project_key": "team/order-service",
                "argocd_app_test": "order-service-test",
                "wiki_url": "https://wiki.example.com/order-export",
            },
        },
    )
    assert repo_res.status_code == 201
    repo = repo_res.json()
    assert repo["pipeline_config"]["argocd_app_test"] == "order-service-test"

    # 1. Jason starts a deploy watch on order-service test
    watch_res = await client.post(
        "/api/pipelines/watches",
        headers={"X-CWM-Member": "jason"},
        json={
            "repository_id": repo["id"],
            "repo_alias": "order-service",
            "source_branch": "feat/export-v2",
            "target_branch": "test",
            "environment": "test",
            "commit_sha": "abc12345",
            "notify_members": ["jason"],
        },
    )
    assert watch_res.status_code == 201
    watch = watch_res.json()
    assert watch["overall_status"] == "watching"

    # 2. Jason creates a waiting_deploy handoff to Alice bound to this watch
    handoff_res = await client.post(
        "/api/handoffs",
        headers={"X-CWM-Member": "jason"},
        json={
            "to_member": "alice",
            "title": "订单导出 V2 接口交付",
            "summary_md": "新增 `POST /api/v2/orders/export` 接口，已合入 test 分支。",
            "deploy_watch_id": watch["id"],
            "wait_for_deploy": True,
            "notify_group": True,
            "payload": {
                "repositories": [
                    {
                        "alias": "order-service",
                        "branch": "feat/export-v2",
                        "target_branch": "test",
                        "commit_sha": "abc12345",
                        "api_contracts": ["POST /api/v2/orders/export"],
                    }
                ],
                "wiki_links": [
                    {"title": "导出接口文档", "url": "https://wiki.example.com/order-export"}
                ],
                "checklist": [{"text": "验证分页导出与空态", "done": False}],
                "downstream_prompt": "请接入 v2 导出接口并补齐前端状态流转。",
            },
        },
    )
    assert handoff_res.status_code == 201
    handoff = handoff_res.json()
    assert handoff["status"] == "waiting_deploy"
    # Waiting handoff should NOT prematurely spam the group bot before deploy succeeds
    assert len(delivered) == 0

    alice_summary_before = await client.get(
        "/api/handoffs/summary", headers={"X-CWM-Member": "alice"}
    )
    assert alice_summary_before.status_code == 200
    assert alice_summary_before.json()["inbox_waiting_deploy"] == 1
    assert alice_summary_before.json()["inbox_pending"] == 0

    # 3. Webhook auth check: missing/bad token -> 401
    bad_hook = await client.post(
        "/webhooks/deploy/gitlab",
        json={"project": {"path_with_namespace": "team/order-service"}},
    )
    assert bad_hook.status_code == 401

    # 4. Push GitLab CI succeeded webhook -> CI done, still watching ArgoCD
    ci_hook = await client.post(
        "/webhooks/deploy/gitlab",
        headers={"X-Gitlab-Token": "hook-secret-123"},
        json={
            "object_kind": "pipeline",
            "project": {"path_with_namespace": "team/order-service", "name": "order-service"},
            "object_attributes": {
                "ref": "test",
                "sha": "abc12345",
                "status": "success",
                "url": "https://ci.example.com/pipelines/99",
            },
        },
    )
    assert ci_hook.status_code == 200
    assert ci_hook.json()["matched_watch_id"] == watch["id"]
    assert ci_hook.json()["overall_status"] == "watching"
    assert ci_hook.json()["unlocked_handoff_ids"] == []

    # 5. Push ArgoCD synced+healthy webhook -> watch succeeds, @jason notified, AND handoff unlocks + @alice notified!
    argo_hook = await client.post(
        "/webhooks/deploy/argocd",
        headers={"Authorization": "Bearer hook-secret-123"},
        json={
            "app": "order-service-test",
            "repo_alias": "order-service",
            "environment": "test",
            "sync_status": "Synced",
            "health_status": "Healthy",
            "revision": "abc12345",
            "url": "https://argocd.example.com/applications/order-service-test",
        },
    )
    assert argo_hook.status_code == 200
    argo_body = argo_hook.json()
    assert argo_body["overall_status"] == "succeeded"
    assert argo_body["unlocked_handoff_ids"] == [handoff["id"]]
    # Two native @ notifications: deploy result to @jason + unlocked handoff to @alice
    assert len(delivered) == 2
    assert delivered[0]["mention_user_ids"] == ["jason_wc"]
    assert delivered[1]["mention_user_ids"] == ["alice_wc"]

    # 6. Alice sees pending handoff in inbox & transitions accept -> request_changes -> complete
    alice_inbox = await client.get(
        "/api/handoffs?box=inbox", headers={"X-CWM-Member": "alice"}
    )
    assert alice_inbox.status_code == 200
    assert alice_inbox.json()["total"] == 1
    assert alice_inbox.json()["items"][0]["status"] == "pending"
    assert alice_inbox.json()["items"][0]["deploy_watch"]["overall_status"] == "succeeded"

    accepted = await client.patch(
        f"/api/handoffs/{handoff['id']}/action",
        headers={"X-CWM-Member": "alice"},
        json={"action": "accept", "note": "已签收，开始前端联调"},
    )
    assert accepted.status_code == 200
    assert accepted.json()["status"] == "accepted"

    completed = await client.patch(
        f"/api/handoffs/{handoff['id']}/action",
        headers={"X-CWM-Member": "alice"},
        json={"action": "complete", "note": "联调验证通过"},
    )
    assert completed.status_code == 200
    assert completed.json()["status"] == "completed"

    # 7. Verify read-only /mcp tools expose handoffs & deploy watches
    mcp_handoffs = await client.post(
        "/mcp",
        json={
            "jsonrpc": "2.0",
            "id": 10,
            "method": "tools/call",
            "params": {"name": "list_agent_handoffs", "arguments": {"member": "alice"}},
        },
    )
    assert mcp_handoffs.status_code == 200
    structured_h = mcp_handoffs.json()["result"]["structuredContent"]
    assert structured_h["total"] == 1
    assert structured_h["items"][0]["title"] == "订单导出 V2 接口交付"

    mcp_watches = await client.post(
        "/mcp",
        json={
            "jsonrpc": "2.0",
            "id": 11,
            "method": "tools/call",
            "params": {"name": "list_deploy_watches", "arguments": {"repo_alias": "order-service"}},
        },
    )
    assert mcp_watches.status_code == 200
    structured_w = mcp_watches.json()["result"]["structuredContent"]
    assert structured_w["total"] == 1
    assert structured_w["items"][0]["overall_status"] == "succeeded"


@pytest.mark.asyncio
async def test_generic_webhook_and_deliver_now_action(client, monkeypatch) -> None:
    monkeypatch.setattr(get_settings().security, "webhook_token", "")
    watch = (
        await client.post(
            "/api/pipelines/watches",
            headers={"X-CWM-Member": "jason"},
            json={
                "repo_alias": "billing-web",
                "environment": "test",
                "target_branch": "test",
                "track_deploy": False,
            },
        )
    ).json()

    handoff = (
        await client.post(
            "/api/handoffs",
            headers={"X-CWM-Member": "jason"},
            json={
                "to_member": "alice",
                "title": "账单页面样式交付",
                "deploy_watch_id": watch["id"],
                "wait_for_deploy": True,
                "notify_group": False,
            },
        )
    ).json()
    assert handoff["status"] == "waiting_deploy"

    # Sender manually overrides wait via deliver_now
    unlocked = await client.patch(
        f"/api/handoffs/{handoff['id']}/action",
        headers={"X-CWM-Member": "jason"},
        json={"action": "deliver_now", "notify_group": False},
    )
    assert unlocked.status_code == 200
    assert unlocked.json()["status"] == "pending"

    # Generic webhook marks CI failed -> watch overall_status becomes failed
    failed_hook = await client.post(
        "/webhooks/deploy/generic",
        json={
            "repo_alias": "billing-web",
            "environment": "test",
            "stage": "ci",
            "status": "failed",
            "summary": "unit test failed on BillingTable.test.tsx",
        },
    )
    assert failed_hook.status_code == 200
    assert failed_hook.json()["overall_status"] == "failed"


@pytest.mark.asyncio
async def test_member_display_name_and_at_mentions_resolve_to_immutable_id(
    client, monkeypatch
) -> None:
    sent_payloads: list[dict] = []

    class FakeResponse:
        status_code = 200
        text = '{"errcode":0}'

        def json(self):
            return {"errcode": 0}

    class FakeAsyncClient:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def post(self, url, json=None, **kwargs):
            sent_payloads.append({"url": url, "json": json})
            return FakeResponse()

    monkeypatch.setattr("app.modules.notifications.delivery.httpx.AsyncClient", FakeAsyncClient)

    # 1. 创建成员 tangzhijie，自由修改显示名称为「唐志杰666」与别名「志杰」，配置企微 ID
    profile = await client.patch(
        "/api/members/me",
        headers={"X-CWM-Member": "tangzhijie"},
        json={
            "display_name": "唐志杰666",
            "aliases": ["志杰"],
            "im_handles": {"wecom_userid": "tzj_wc"},
        },
    )
    assert profile.status_code == 200
    assert profile.json()["slug"] == "tangzhijie"
    assert profile.json()["display_name"] == "唐志杰666"

    # 2. 创建需求与 Workspace 时即使传入 @显示名称 / @别名，底层一律落盘为不可变成员 ID tangzhijie
    req_res = await client.post(
        "/api/requirements",
        headers={"X-CWM-Member": "jason"},
        json={"title": "工作台卡片对齐", "owner": "@志杰"},
    )
    assert req_res.status_code == 201
    assert req_res.json()["owner"] == "tangzhijie"

    ws_res = await client.post(
        "/api/workspaces",
        headers={"X-CWM-Member": "jason"},
        json={"slug": "ws-tzj-ui", "owner": "@唐志杰666", "kind": "virtual"},
    )
    assert ws_res.status_code == 201
    assert ws_res.json()["owner"] == "tangzhijie"

    # 3. 公共群 @提醒传入 @显示名称 或仅在正文写 @别名，底层均转成成员 ID tangzhijie 并查企微 UserID 触发原生 @
    save_channel = await client.put(
        "/api/notifications",
        json={
            "channels": [
                {
                    "platform": "wecom",
                    "purpose": "team",
                    "webhook": "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=id-test",
                    "secret": "",
                }
            ]
        },
    )
    assert save_channel.status_code == 200
    remind_by_name = await client.post(
        "/api/notifications/team/remind",
        headers={"X-CWM-Member": "jason"},
        json={
            "target_members": ["@唐志杰666"],
            "title": "请联调",
            "content": "接口已就绪",
        },
    )
    assert remind_by_name.status_code == 200
    assert remind_by_name.json()["mentioned_members"] == ["tangzhijie"]
    assert sent_payloads[-1]["json"]["text"]["mentioned_list"] == ["tzj_wc"]

    remind_from_prose = await client.post(
        "/api/notifications/team/remind",
        headers={"X-CWM-Member": "jason"},
        json={
            "target_members": [],
            "title": "群内同步",
            "content": "@志杰 请看下这条需求",
        },
    )
    assert remind_from_prose.status_code == 200
    assert remind_from_prose.json()["mentioned_members"] == ["tangzhijie"]
    assert sent_payloads[-1]["json"]["text"]["mentioned_list"] == ["tzj_wc"]

    # 4. 再次修改显示名称为「杰哥」，已有需求/Workspace 全部保持在 tangzhijie 下，且 /mcp 按 @杰哥 查询精准命中
    rename_display = await client.patch(
        "/api/members/me",
        headers={"X-CWM-Member": "tangzhijie"},
        json={"display_name": "杰哥"},
    )
    assert rename_display.status_code == 200
    mcp_res = await client.post(
        "/mcp",
        json={
            "jsonrpc": "2.0",
            "id": 99,
            "method": "tools/call",
            "params": {"name": "query_requirements", "arguments": {"owner": "@杰哥"}},
        },
    )
    assert mcp_res.status_code == 200
    structured = mcp_res.json()["result"]["structuredContent"]
    assert structured["matched_owner"] == "tangzhijie"
    assert structured["total"] == 1
    assert structured["items"][0]["owner"] == "tangzhijie"
    assert structured["items"][0]["owner_display_name"] == "杰哥"
