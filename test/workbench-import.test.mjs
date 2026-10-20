import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildServer } from "./helpers/server.mjs";
import { createVersion } from "./helpers/releases.mjs";

test("bulk import normalizes IDs, skips duplicates, updates titles only and links versions atomically", async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-import-"));
  const app = await buildServer({
    parent,
    projectRoot: process.cwd(),
    settingsFile: path.join(parent, "settings.json"),
    auth: false,
    watch: false,
  });
  try {
    const existing = (
      await app.inject({
        method: "POST",
        url: "/api/requirements",
        payload: {
          key: "#33034",
          title: "Original",
          contentMd: "Keep content",
          acceptanceItems: [{ content: "Keep acceptance" }],
        },
      })
    ).json();
    const version = await createVersion(app, { releaseDate: "2026-10-20" });
    const payload = {
      rows: [
        { key: "\\#31584", title: "交易平台" },
        { key: "33450", title: "ERP不可售" },
        { key: "#33034", title: "Updated" },
        { key: "#33027", title: "库存优化" },
      ],
      versionId: version.id,
    };
    const send = (body) =>
      app.inject({ method: "POST", url: "/api/requirements/import", payload: body });
    const first = await send(payload);
    assert.equal(first.statusCode, 200, first.body);
    assert.deepEqual(first.json(), { created: 3, updated: 0, skipped: 1 });
    assert.deepEqual((await send(payload)).json(), { created: 0, updated: 0, skipped: 4 });
    assert.equal(
      (await app.inject({ method: "GET", url: "/api/versions/" + version.id })).json().requirements
        .length,
      4,
    );
    assert.equal(
      (await send({ rows: [{ key: "#33034", title: "Updated" }], updateExisting: true })).json()
        .updated,
      1,
    );
    const detail = (
      await app.inject({ method: "GET", url: "/api/requirements/" + existing.id })
    ).json();
    assert.equal(detail.title, "Updated");
    assert.equal(detail.contentMd, "Keep content");
    assert.equal(detail.acceptanceItems.length, 1);
    assert.equal(
      (
        await send({
          rows: [
            { key: "#999", title: "Valid" },
            { key: "invalid", title: "" },
          ],
        })
      ).statusCode,
      400,
    );
    const missingVersion = await send({
      rows: [{ key: "#998", title: "Must not persist" }],
      versionId: "missing-version",
    });
    assert.equal(missingVersion.statusCode, 404, missingVersion.body);
    assert.equal((await app.inject({ method: "GET", url: "/api/requirements" })).json().length, 4);
    assert.equal(
      (
        await send({
          rows: [
            { key: "999", title: "a" },
            { key: "#999", title: "b" },
          ],
        })
      ).statusCode,
      400,
    );
    const draftRows = [
      {
        key: "DRAFT-test-a",
        title: "小票查询详情：销售转移的小票数据在支付方式这一行末尾增加企业客户代码字段展示",
      },
      { key: "DRAFT-test-b", title: "新增压缩图片尺寸字段 图片尺寸 宽 高" },
    ];
    assert.equal((await send({ rows: draftRows, versionId: version.id })).json().created, 2);
    assert.equal((await send({ rows: draftRows })).json().skipped, 2);
    const drafts = (await app.inject({ method: "GET", url: "/api/requirements" })).json();
    const draft = drafts.find((r) => r.key === "DRAFT-test-a");
    assert.equal(
      (
        await app.inject({
          method: "PATCH",
          url: "/api/requirements/" + draft.id,
          payload: { key: "#99999" },
        })
      ).statusCode,
      200,
    );
    const after = (await app.inject({ method: "GET", url: "/api/versions/" + version.id })).json();
    assert.equal(after.requirements.find((r) => r.id === draft.id).key, "#99999");
  } finally {
    await app.close();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
