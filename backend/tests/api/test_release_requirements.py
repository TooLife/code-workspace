from __future__ import annotations

import pytest


@pytest.mark.asyncio
async def test_replace_release_requirements_can_unlink(client) -> None:
    keep = await client.post("/api/requirements", json={"key": "REL-1", "title": "留下"})
    drop = await client.post("/api/requirements", json={"key": "REL-2", "title": "解除"})
    other = await client.post("/api/requirements", json={"key": "REL-3", "title": "别人的"})
    release = await client.post("/api/releases", json={"release_date": "2026-12-08", "notes_md": ""})
    taken = await client.post("/api/releases", json={"release_date": "2026-12-09", "notes_md": ""})
    await client.post(
        f"/api/releases/{release.json()['id']}/requirements",
        json={"requirement_id": drop.json()["id"]},
    )
    await client.post(
        f"/api/releases/{taken.json()['id']}/requirements",
        json={"requirement_id": other.json()["id"]},
    )
    blocked = await client.put(
        f"/api/releases/{release.json()['id']}/requirements",
        json={"requirement_ids": [keep.json()["id"], other.json()["id"]]},
    )
    assert blocked.status_code == 409
    assert "已关联版本" in blocked.json()["message"]

    replaced = await client.put(
        f"/api/releases/{release.json()['id']}/requirements",
        json={"requirement_ids": [keep.json()["id"]]},
    )
    assert replaced.status_code == 200
    assert replaced.json()["requirement_ids"] == [keep.json()["id"]]

    cleared = await client.put(
        f"/api/releases/{release.json()['id']}/requirements",
        json={"requirement_ids": []},
    )
    assert cleared.status_code == 200
    assert cleared.json()["requirement_ids"] == []


@pytest.mark.asyncio
async def test_published_unarchived_release_allows_requirement_changes_and_rescheduling(
    client,
) -> None:
    req_a = await client.post("/api/requirements", json={"key": "PUB-1", "title": "需求甲"})
    req_b = await client.post("/api/requirements", json={"key": "PUB-2", "title": "需求乙"})
    req_c = await client.post("/api/requirements", json={"key": "PUB-3", "title": "需求丙"})
    earlier = await client.post("/api/releases", json={"release_date": "2026-12-08", "notes_md": ""})
    later = await client.post("/api/releases", json={"release_date": "2026-12-20", "notes_md": ""})
    earlier_id = earlier.json()["id"]
    later_id = later.json()["id"]
    earlier_name = earlier.json()["name"]

    # 归档再恢复 -> published_at 非空且 archived_at 为空（已发布、未归档）
    archived = await client.post(f"/api/releases/{earlier_id}/archive")
    assert archived.status_code == 200
    restored = await client.post(f"/api/releases/{earlier_id}/restore")
    assert restored.status_code == 200
    assert restored.json()["published_at"] is not None
    assert restored.json()["archived_at"] is None

    # 1. link_requirement & replace_requirements 允许在已发布未归档批次上变动需求
    linked = await client.post(
        f"/api/releases/{earlier_id}/requirements",
        json={"requirement_id": req_a.json()["id"]},
    )
    assert linked.status_code == 200
    assert linked.json()["requirement_ids"] == [req_a.json()["id"]]

    replaced = await client.put(
        f"/api/releases/{earlier_id}/requirements",
        json={"requirement_ids": [req_a.json()["id"], req_b.json()["id"]]},
    )
    assert replaced.status_code == 200
    assert set(replaced.json()["requirement_ids"]) == {req_a.json()["id"], req_b.json()["id"]}

    # 2. schedule-preview & schedule 支持从已发布批次移出，以及移入已发布批次
    preview_out = await client.get(
        f"/api/requirements/{req_a.json()['id']}/schedule-preview",
        params={"release_date": "2026-12-20"},
    )
    assert preview_out.status_code == 200
    moved_out = await client.post(
        f"/api/requirements/{req_a.json()['id']}/schedule",
        json={
            "release_date": "2026-12-20",
            "expected_release_id": earlier_id,
            "token": preview_out.json()["token"],
        },
    )
    assert moved_out.status_code == 200
    assert moved_out.json()["id"] == later_id

    preview_in = await client.get(
        f"/api/requirements/{req_c.json()['id']}/schedule-preview",
        params={"release_date": "2026-12-08"},
    )
    assert preview_in.status_code == 200
    assert earlier_name in preview_in.json()["summary"]
    moved_in = await client.post(
        f"/api/requirements/{req_c.json()['id']}/schedule",
        json={
            "release_date": "2026-12-08",
            "expected_release_id": None,
            "token": preview_in.json()["token"],
        },
    )
    assert moved_in.status_code == 200
    assert moved_in.json()["id"] == earlier_id
    assert moved_in.json()["name"] == earlier_name

    # 新建空日期仍不得早于最近已发布批次
    earlier_empty = await client.get(
        f"/api/requirements/{req_a.json()['id']}/schedule-preview",
        params={"release_date": "2026-12-01"},
    )
    assert earlier_empty.status_code == 409
    assert "早于最近已发布批次" in earlier_empty.json()["message"]

    # 3. plan-preview(split) & split_release 支持从已发布未归档批次拆分需求到其他批次
    split_preview = await client.get(
        f"/api/releases/{earlier_id}/plan-preview",
        params={
            "operation": "split",
            "release_date": "2026-12-20",
            "requirement_ids": [req_b.json()["id"]],
        },
    )
    assert split_preview.status_code == 200
    split_done = await client.post(
        f"/api/releases/{earlier_id}/split",
        json={
            "release_date": "2026-12-20",
            "requirement_ids": [req_b.json()["id"]],
            "token": split_preview.json()["token"],
        },
    )
    assert split_done.status_code == 200
    assert split_done.json()["id"] == later_id

    # 4. 已发布批次的日期/说明仍保持锁定；重新归档后需求变动重新被拦截
    still_locked = await client.patch(
        f"/api/releases/{earlier_id}",
        json={"release_date": "2026-12-15"},
    )
    assert still_locked.status_code == 409

    rearchived = await client.post(f"/api/releases/{earlier_id}/archive")
    assert rearchived.status_code == 200
    blocked_archived = await client.put(
        f"/api/releases/{earlier_id}/requirements",
        json={"requirement_ids": []},
    )
    assert blocked_archived.status_code == 409


@pytest.mark.asyncio
async def test_cancelled_requirement_preserved_on_replace_and_blocked_from_link_or_split(
    client,
) -> None:
    req_keep = await client.post("/api/requirements", json={"key": "#901", "title": "有效需求"})
    req_cancel = await client.post("/api/requirements", json={"key": "#902", "title": "将被取消"})
    req_new = await client.post("/api/requirements", json={"key": "#903", "title": "新增需求"})
    req_other_cancel = await client.post(
        "/api/requirements", json={"key": "#904", "title": "未排期取消"}
    )
    release = await client.post("/api/releases", json={"release_date": "2026-12-25", "notes_md": ""})
    release_id = release.json()["id"]

    await client.put(
        f"/api/releases/{release_id}/requirements",
        json={"requirement_ids": [req_keep.json()["id"], req_cancel.json()["id"]]},
    )
    assert (await client.post(f"/api/requirements/{req_cancel.json()['id']}/cancel")).status_code == 200
    assert (
        await client.post(f"/api/requirements/{req_other_cancel.json()['id']}/cancel")
    ).status_code == 200

    # 1. link_requirement 拒绝已取消需求
    blocked_link = await client.post(
        f"/api/releases/{release_id}/requirements",
        json={"requirement_id": req_other_cancel.json()["id"]},
    )
    assert blocked_link.status_code == 409
    assert blocked_link.json()["code"] == "REQUIREMENT_CANCELLED"

    # 2. split 预览和执行均拒绝已取消需求
    blocked_split_preview = await client.get(
        f"/api/releases/{release_id}/plan-preview",
        params={
            "operation": "split",
            "release_date": "2026-12-28",
            "requirement_ids": [req_cancel.json()["id"]],
        },
    )
    assert blocked_split_preview.status_code == 409
    assert blocked_split_preview.json()["code"] == "REQUIREMENT_CANCELLED"

    blocked_split = await client.post(
        f"/api/releases/{release_id}/split",
        json={"release_date": "2026-12-28", "requirement_ids": [req_cancel.json()["id"]]},
    )
    assert blocked_split.status_code == 409
    assert blocked_split.json()["code"] == "REQUIREMENT_CANCELLED"

    # 3. 活跃视图保存有效需求列表时，不误删已取消需求的归档关联，恢复后仍归属原版本
    replaced = await client.put(
        f"/api/releases/{release_id}/requirements",
        json={"requirement_ids": [req_keep.json()["id"], req_new.json()["id"]]},
    )
    assert replaced.status_code == 200
    assert req_keep.json()["id"] in replaced.json()["requirement_ids"]
    assert req_new.json()["id"] in replaced.json()["requirement_ids"]
    assert req_cancel.json()["id"] in replaced.json()["requirement_ids"]

    restored = await client.post(f"/api/requirements/{req_cancel.json()['id']}/restore")
    assert restored.status_code == 200
    detail = await client.get(f"/api/releases/{release_id}")
    assert req_cancel.json()["id"] in detail.json()["requirement_ids"]
