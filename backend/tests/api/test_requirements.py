from __future__ import annotations

import pytest


@pytest.mark.asyncio
async def test_create_requirement_and_list(client) -> None:
    created = await client.post(
        "/api/requirements",
        json={"key": "PAY-1", "title": "支付改造", "content_md": "说明"},
    )
    assert created.status_code == 201
    body = created.json()
    assert body["key"] == "PAY-1"
    assert body["title"] == "支付改造"
    assert body["acceptance_items"] == []
    assert "user" not in body

    listed = await client.get("/api/requirements")
    assert listed.status_code == 200
    page = listed.json()
    assert page["total"] == 1
    assert page["page"] == 1
    assert page["items"][0]["id"] == body["id"]
    assert "repositories" not in body


@pytest.mark.asyncio
async def test_update_and_cancel_requirement(client) -> None:
    created = await client.post("/api/requirements", json={"key": "PAY-3", "title": "支付"})
    assert created.status_code == 201
    requirement_id = created.json()["id"]
    updated = await client.patch(f"/api/requirements/{requirement_id}", json={"title": "支付改造"})
    assert updated.status_code == 200
    assert updated.json()["title"] == "支付改造"
    blank = await client.patch(f"/api/requirements/{requirement_id}", json={"title": ""})
    assert blank.status_code == 422
    assert blank.json()["code"] == "VALIDATION_ERROR"
    cancelled = await client.post(f"/api/requirements/{requirement_id}/cancel")
    assert cancelled.status_code == 200
    assert cancelled.json()["cancelled_at"] is not None


@pytest.mark.asyncio
async def test_create_requirement_rejects_blank_title(client) -> None:
    response = await client.post("/api/requirements", json={"key": "PAY-2", "title": ""})
    assert response.status_code == 422
    payload = response.json()
    assert payload["code"] == "VALIDATION_ERROR"
    assert payload["message"] == "请求参数无效"


@pytest.mark.asyncio
async def test_repository_clone_stays_on_the_client(client) -> None:
    created = await client.post(
        "/api/repositories",
        json={"alias": "api", "remote_url": "https://example.com/api.git"},
    )
    assert created.status_code == 201
    repository_id = created.json()["id"]
    fetched = await client.get(f"/api/repositories/{repository_id}")
    assert fetched.status_code == 200
    assert fetched.json()["remote_url"] == "https://example.com/api.git"
    refused = await client.post(f"/api/repositories/{repository_id}/clone")
    assert refused.status_code == 409
    assert refused.json()["code"] == "LOCAL_EXECUTION_REQUIRED"


@pytest.mark.asyncio
async def test_review_record_and_invalid_result(client) -> None:
    release = await client.post("/api/releases", json={"name": "review-1", "notes_md": ""})
    assert release.status_code == 201
    created = await client.post(
        "/api/reviews",
        json={"release_id": release.json()["id"], "result": "pass", "summary": "通过"},
    )
    assert created.status_code == 201
    assert created.json()["summary"] == "通过"
    audited = await client.post(
        "/api/reviews",
        json={"release_id": release.json()["id"], "result": "PASS", "summary": "审查通过"},
    )
    assert audited.status_code == 201
    rejected = await client.post(
        "/api/reviews",
        json={"release_id": release.json()["id"], "result": "maybe", "summary": ""},
    )
    assert rejected.status_code == 422
    assert rejected.json()["code"] == "VALIDATION_ERROR"


@pytest.mark.asyncio
async def test_local_execution_is_refused(client) -> None:
    response = await client.post("/api/dialogs/select-directory", json={})
    assert response.status_code == 409
    assert response.json()["code"] == "LOCAL_EXECUTION_REQUIRED"


@pytest.mark.asyncio
async def test_health(client) -> None:
    response = await client.get("/health")
    assert response.status_code == 200
    assert response.json()["status"] == "ok"
    assert response.headers["x-request-id"]


@pytest.mark.asyncio
async def test_delete_requirement_clears_links_and_blocks_archived_release(client) -> None:
    repo = await client.post(
        "/api/repositories",
        json={"alias": "del-repo", "remote_url": "https://example.com/del.git"},
    )
    assert repo.status_code == 201
    repo_id = repo.json()["id"]

    req = await client.post(
        "/api/requirements",
        json={
            "key": "#90001",
            "title": "待删除测试需求",
            "repositories": [{"repository_id": repo_id, "branch": "feat/del"}],
        },
    )
    assert req.status_code == 201
    req_id = req.json()["id"]
    acc = await client.post(f"/api/requirements/{req_id}/acceptance-items", json={"content": "验收项1"})
    assert acc.status_code == 200

    ws = await client.post(
        "/api/workspaces",
        json={
            "slug": "ws-linked-to-del",
            "description": "关联待删需求",
            "kind": "virtual",
            "requirement_id": req_id,
            "repositories": [],
        },
    )
    assert ws.status_code == 201
    ws_id = ws.json()["id"]

    rel = await client.post(
        "/api/releases",
        json={"name": "V1.9.99", "release_date": "2026-12-30", "requirement_ids": [req_id]},
    )
    assert rel.status_code == 201
    rel_id = rel.json()["id"]

    deleted = await client.delete(f"/api/requirements/{req_id}")
    assert deleted.status_code == 204
    assert (await client.get(f"/api/requirements/{req_id}")).status_code == 404

    ws_after = await client.get(f"/api/workspaces/{ws_id}")
    assert ws_after.status_code == 200
    assert ws_after.json()["requirement_id"] is None

    rel_after = await client.get(f"/api/releases/{rel_id}")
    assert rel_after.status_code == 200
    assert req_id not in rel_after.json()["requirement_ids"]

    # 已取消的需求允许物理删除
    cancelled_req = await client.post(
        "/api/requirements", json={"key": "#90002", "title": "先取消后删除"}
    )
    cancelled_id = cancelled_req.json()["id"]
    assert (await client.post(f"/api/requirements/{cancelled_id}/cancel")).status_code == 200
    assert (await client.delete(f"/api/requirements/{cancelled_id}")).status_code == 204

    # 已归档版本内的需求必须被拒绝删除
    archived_req = await client.post(
        "/api/requirements", json={"key": "#90003", "title": "已归档版本需求"}
    )
    archived_req_id = archived_req.json()["id"]
    archived_rel = await client.post(
        "/api/releases",
        json={
            "name": "V1.9.100",
            "release_date": "2026-12-20",
            "requirement_ids": [archived_req_id],
        },
    )
    archived_rel_id = archived_rel.json()["id"]
    assert (await client.post(f"/api/releases/{archived_rel_id}/archive")).status_code == 200

    blocked = await client.delete(f"/api/requirements/{archived_req_id}")
    assert blocked.status_code == 409
    assert blocked.json()["code"] == "ARCHIVED_READ_ONLY"


@pytest.mark.asyncio
async def test_update_requirement_content_and_acceptance_items(client) -> None:
    created = await client.post(
        "/api/requirements",
        json={"key": "#91001", "title": "旧标题", "content_md": "旧正文"},
    )
    assert created.status_code == 201
    req_id = created.json()["id"]
    added = await client.post(
        f"/api/requirements/{req_id}/acceptance-items",
        json={"content": "初始验收项"},
    )
    assert added.status_code == 200

    updated = await client.patch(
        f"/api/requirements/{req_id}",
        json={
            "title": "新标题",
            "content_md": "## 新正文\n- 详情",
            "acceptance_items": ["初始验收项", "新增验收项二", "   "],
        },
    )
    assert updated.status_code == 200
    body = updated.json()
    assert body["title"] == "新标题"
    assert body["content_md"] == "## 新正文\n- 详情"
    assert [item["content"] for item in body["acceptance_items"]] == [
        "初始验收项",
        "新增验收项二",
    ]

    cleared = await client.patch(
        f"/api/requirements/{req_id}",
        json={"acceptance_items": []},
    )
    assert cleared.status_code == 200
    assert cleared.json()["acceptance_items"] == []


@pytest.mark.asyncio
async def test_save_and_clear_requirement_predev_analysis(client) -> None:
    created = await client.post(
        "/api/requirements",
        json={"key": "#92001", "title": "订单导出改造", "content_md": "新增异步导出"},
    )
    assert created.status_code == 201
    req_id = created.json()["id"]
    assert created.json()["predev_analysis_md"] == ""
    assert created.json()["predev_analysis_json"] == ""
    assert created.json()["predev_analysis_updated_at"] is None

    invalid = await client.put(
        f"/api/requirements/{req_id}/predev-analysis",
        json={"markdown": "# 报告", "analysis_json": "{not-json"},
    )
    assert invalid.status_code == 400

    saved = await client.put(
        f"/api/requirements/{req_id}/predev-analysis",
        json={
            "markdown": "## 1. 仓库范围\n- order-api",
            "analysis_json": '{"mode":"anchored","code_anchors":["order-api:src/order.ts:L10-L30"]}',
        },
    )
    assert saved.status_code == 200
    body = saved.json()
    assert body["predev_analysis_md"] == "## 1. 仓库范围\n- order-api"
    assert "order-api:src/order.ts:L10-L30" in body["predev_analysis_json"]
    assert body["predev_analysis_updated_at"] is not None

    cleared = await client.delete(f"/api/requirements/{req_id}/predev-analysis")
    assert cleared.status_code == 200
    assert cleared.json()["predev_analysis_md"] == ""
    assert cleared.json()["predev_analysis_json"] == ""
    assert cleared.json()["predev_analysis_updated_at"] is None

    assert (await client.post(f"/api/requirements/{req_id}/cancel")).status_code == 200
    blocked = await client.put(
        f"/api/requirements/{req_id}/predev-analysis",
        json={"markdown": "after cancel", "analysis_json": ""},
    )
    assert blocked.status_code == 409


@pytest.mark.asyncio
async def test_requirement_collisions_pushdown_and_anchor_overlap(client) -> None:
    repo_a = (
        await client.post(
            "/api/repositories",
            json={"alias": "erp-order", "remote_url": "https://example.com/erp-order.git"},
        )
    ).json()
    repo_b = (
        await client.post(
            "/api/repositories",
            json={"alias": "erp-web", "remote_url": "https://example.com/erp-web.git"},
        )
    ).json()

    req_self = (
        await client.post("/api/requirements", json={"key": "#93001", "title": "当前需求"})
    ).json()
    req_peer = (
        await client.post("/api/requirements", json={"key": "#93002", "title": "同仓活跃需求"})
    ).json()
    req_cancelled = (
        await client.post("/api/requirements", json={"key": "#93003", "title": "已取消需求"})
    ).json()
    req_archived = (
        await client.post("/api/requirements", json={"key": "#93004", "title": "已归档版本需求"})
    ).json()

    for slug, req_id, repos in [
        ("ws-self", req_self["id"], [repo_a["id"], repo_b["id"]]),
        ("ws-peer", req_peer["id"], [repo_a["id"]]),
        ("ws-cancelled", req_cancelled["id"], [repo_a["id"]]),
        ("ws-archived", req_archived["id"], [repo_a["id"]]),
    ]:
        ws_res = await client.post(
            "/api/workspaces",
            json={
                "slug": slug,
                "description": slug,
                "kind": "virtual",
                "requirement_id": req_id,
                "repositories": [
                    {"repository_id": rid, "branch": f"feat/{slug}", "mode": "worktree"}
                    for rid in repos
                ],
            },
        )
        assert ws_res.status_code == 201

    rel_open = (
        await client.post(
            "/api/releases",
            json={
                "name": "V2.0.1",
                "release_date": "2026-12-28",
                "requirement_ids": [req_peer["id"]],
            },
        )
    ).json()
    rel_archived = (
        await client.post(
            "/api/releases",
            json={
                "name": "V1.9.0",
                "release_date": "2026-12-01",
                "requirement_ids": [req_archived["id"]],
            },
        )
    ).json()
    assert (await client.post(f"/api/releases/{rel_archived['id']}/archive")).status_code == 200
    assert (await client.post(f"/api/requirements/{req_cancelled['id']}/cancel")).status_code == 200

    # 保存双方的 code_anchors 验证文件级重叠识别
    await client.put(
        f"/api/requirements/{req_self['id']}/predev-analysis",
        json={
            "markdown": "self",
            "analysis_json": '{"code_anchors":["erp-order:src/OrderService.java:L10-L40"]}',
        },
    )
    await client.put(
        f"/api/requirements/{req_peer['id']}/predev-analysis",
        json={
            "markdown": "peer",
            "analysis_json": '{"code_anchors":["erp-order:src/OrderService.java:L80-L120"]}',
        },
    )

    by_req = await client.get(f"/api/requirements/collisions?requirement_id={req_self['id']}")
    assert by_req.status_code == 200
    data = by_req.json()
    assert set(data["repository_aliases"]) == {"erp-order", "erp-web"}
    assert len(data["items"]) == 1
    hit = data["items"][0]
    assert hit["requirement_id"] == req_peer["id"]
    assert hit["shared_repository_aliases"] == ["erp-order"]
    latest_rel_open = (await client.get(f"/api/releases/{rel_open['id']}")).json()
    assert hit["release_id"] == rel_open["id"]
    assert hit["release_name"] == latest_rel_open["name"]
    assert hit["has_predev_analysis"] is True
    assert hit["overlapping_code_anchors"] == ["erp-order:src/OrderService.java"]

    # 录入前仅按 repository_ids 预览（应同时命中 req_self 与 req_peer）
    preview = await client.get(f"/api/requirements/collisions?repository_ids={repo_a['id']}")
    assert preview.status_code == 200
    keys = {item["requirement_key"] for item in preview.json()["items"]}
    assert keys == {"#93001", "#93002"}
