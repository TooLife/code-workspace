from __future__ import annotations

import pytest


@pytest.mark.asyncio
async def test_repository_groups_many_to_many_and_primary_flags(client) -> None:
    repo_price = await client.post(
        "/api/repositories",
        json={"alias": "ms-price", "remote_url": "https://example.test/ms-price.git"},
    )
    repo_pc = await client.post(
        "/api/repositories",
        json={"alias": "erpPrice_PC", "remote_url": "https://example.test/erpPrice_PC.git"},
    )
    repo_common = await client.post(
        "/api/repositories",
        json={"alias": "erp-common-web", "remote_url": "https://example.test/erp-common-web.git"},
    )
    assert repo_price.status_code == 201
    assert repo_pc.status_code == 201
    assert repo_common.status_code == 201

    price_id = repo_price.json()["id"]
    pc_id = repo_pc.json()["id"]
    common_id = repo_common.json()["id"]

    created = await client.post(
        "/api/repository-groups",
        json={
            "name": "ERP价格模块",
            "description": "价格计算与限价核心仓库模板",
            "members": [
                {"repository_id": price_id, "is_primary": True},
                {"repository_id": pc_id, "is_primary": True},
                {"repository_id": common_id, "is_primary": False},
            ],
        },
    )
    assert created.status_code == 201
    group = created.json()
    assert group["name"] == "ERP价格模块"
    assert group["primary_count"] == 2
    assert group["total_count"] == 3
    assert [m["alias"] for m in group["members"]] == ["ms-price", "erpPrice_PC", "erp-common-web"]
    assert [m["is_primary"] for m in group["members"]] == [True, True, False]

    # Duplicate group name is rejected.
    dup = await client.post("/api/repository-groups", json={"name": "ERP价格模块"})
    assert dup.status_code == 409
    assert dup.json()["code"] == "REPOSITORY_GROUP_NAME_TAKEN"

    # Same repository can belong to a second group (many-to-many).
    second = await client.post(
        "/api/repository-groups",
        json={
            "name": "ERP基础数据",
            "description": "基础数据与通用前端",
            "members": [{"repository_id": common_id, "is_primary": True}],
        },
    )
    assert second.status_code == 201

    # Repositories listing returns group memberships for each repository.
    repos = await client.get("/api/repositories?page_size=50")
    assert repos.status_code == 200
    by_alias = {item["alias"]: item for item in repos.json()["items"]}
    common_groups = {g["name"]: g["is_primary"] for g in by_alias["erp-common-web"]["groups"]}
    assert common_groups == {"ERP价格模块": False, "ERP基础数据": True}

    # Updating group members replaces cleanly.
    updated = await client.patch(
        f"/api/repository-groups/{group['id']}",
        json={
            "description": "价格核心模板（已更新）",
            "members": [
                {"repository_id": price_id, "is_primary": True},
                {"repository_id": pc_id, "is_primary": False},
            ],
        },
    )
    assert updated.status_code == 200
    assert updated.json()["primary_count"] == 1
    assert updated.json()["total_count"] == 2

    # Deleting a group does not delete underlying repositories.
    deleted = await client.delete(f"/api/repository-groups/{group['id']}")
    assert deleted.status_code == 204
    still_exists = await client.get(f"/api/repositories/{price_id}")
    assert still_exists.status_code == 200
    assert still_exists.json()["groups"] == []
