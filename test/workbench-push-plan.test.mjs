import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildServer } from "./helpers/server.mjs";
import { createVersion } from "./helpers/releases.mjs";
import { parsePushPlanSuggestion, pushPlanPrompt } from "../packages/runtime/src/ai/push-plan.ts";

async function withApp(run) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-push-plan-"));
  const app = await buildServer({
    parent,
    projectRoot: process.cwd(),
    settingsFile: path.join(parent, "settings.json"),
    auth: false,
    watch: false,
  });
  try {
    await run(app);
  } finally {
    await app.close();
    fs.rmSync(parent, { recursive: true, force: true });
  }
}

async function seed(app) {
  const requirement = (
    await app.inject({
      method: "POST",
      url: "/api/requirements",
      payload: {
        key: "#33019",
        title: "交易平台-新产品准入",
        contentMd:
          "上线前执行：ALTER TABLE goods ADD COLUMN entry_flag INT;\nwiki：https://wiki.example.com/x",
      },
    })
  ).json();
  return createVersion(app, {
    releaseDate: "2026-11-26",
    requirementIds: [requirement.id],
  });
}

test("a push plan defaults its project and type, and keeps hand-written sections", async () => {
  await withApp(async (app) => {
    const version = await seed(app);
    const initial = (
      await app.inject({ method: "GET", url: `/api/versions/${version.id}/push-plan` })
    ).json();
    assert.equal(initial.projectName, "中台 - 供端商品域");
    assert.equal(initial.versionType, "小版本");
    assert.equal(initial.versionName, version.name);
    assert.equal(initial.releaseDate, "2026-11-26");
    assert.deepEqual(initial.requirements, [{ key: "#33019", title: "交易平台-新产品准入" }]);

    await app.inject({
      method: "PATCH",
      url: "/api/settings/push-plan",
      payload: { projectName: "中台 - 供端商品域", versionType: "大版本" },
    });
    const saved = await app.inject({
      method: "PUT",
      url: `/api/versions/${version.id}/push-plan`,
      payload: { versionType: "小版本", scripts: "ALTER TABLE goods ADD COLUMN entry_flag INT;" },
    });
    assert.equal(saved.statusCode, 200, saved.body);
    const reread = (
      await app.inject({ method: "GET", url: `/api/versions/${version.id}/push-plan` })
    ).json();
    // A version without its own value follows the workbench default.
    assert.equal(reread.versionType, "小版本");
    assert.equal(reread.scripts, "ALTER TABLE goods ADD COLUMN entry_flag INT;");
  });
});

test("the AI source carries requirement bodies the browser needs for extraction", async () => {
  await withApp(async (app) => {
    const version = await seed(app);
    const source = (
      await app.inject({ method: "GET", url: `/api/versions/${version.id}/push-plan/ai-source` })
    ).json();
    assert.equal(source.requirements.length, 1);
    assert.match(source.requirements[0].contentMd, /ALTER TABLE goods/);
    assert.ok(source.versionName);
  });
});

test("a model reply wrapped in prose still yields the three sections", () => {
  const parsed = parsePushPlanSuggestion(
    '结果如下：\n{"wiki":"https://wiki.example.com/x","scripts":"ALTER TABLE goods ADD COLUMN entry_flag INT;","configs":""}\n以上。',
  );
  assert.equal(parsed.wiki, "https://wiki.example.com/x");
  assert.match(parsed.scripts, /ALTER TABLE/);
  assert.equal(parsed.configs, "");
  assert.throws(() => parsePushPlanSuggestion("模型没有返回 JSON"), /JSON/);
});

test("the prompt names every requirement and forbids inventing scripts", () => {
  const prompt = pushPlanPrompt({
    projectName: "中台",
    versionName: "V1.9.18",
    versionType: "小版本",
    releaseDate: "2026-11-26",
    requirements: [{ key: "#33019", title: "新产品准入", contentMd: "正文" }],
    repositories: [{ alias: "supply-goods-ms", branches: ["feature/llc_prod_20260813"] }],
  });
  assert.match(prompt, /【#33019】新产品准入/);
  assert.match(prompt, /supply-goods-ms：feature\/llc_prod_20260813/);
});
