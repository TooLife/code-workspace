import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildServer } from "./helpers/server.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("repository AI summary toggle and writeback persist on detail", async (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-ai-summary-"));
  let app;
  t.after(async () => {
    await app?.close();
    fs.rmSync(parent, { recursive: true, force: true });
  });
  app = await buildServer({ parent, projectRoot, auth: false, watch: false });

  const created = await app.inject({
    method: "POST",
    url: "/api/repositories",
    payload: {
      alias: "erp-demo",
      remoteUrl: "https://example.com/team/erp-demo.git",
      reviewEnabled: true,
      aiSummaryEnabled: true,
      commitCompareBranch: "production",
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  const repo = created.json();
  assert.equal(repo.aiSummaryEnabled, 1);
  assert.equal(repo.aiSummary, null);

  const listed = (await app.inject({ method: "GET", url: "/api/repositories" })).json();
  const listedRepo = listed.find((item) => item.id === repo.id);
  assert.ok(listedRepo);
  assert.equal(listedRepo.aiSummaryEnabled, 1);
  assert.equal(listedRepo.aiSummary, undefined);

  const summary = {
    entities: {
      language: "java",
      scanned: true,
      items: [{ name: "User", path: "src/User.java", package: "com.demo" }],
      truncated: false,
    },
    techStack: { items: ["Java", "Spring Boot"], evidence: ["pom.xml"] },
    summary: "演示仓库，以 User 为边界。",
    model: "test-model",
    finishedAt: new Date().toISOString(),
    rounds: 1,
    status: "complete",
    source: { kind: "cache", headSha: "abc1234" },
  };
  const written = await app.inject({
    method: "POST",
    url: "/api/repositories/" + repo.id + "/ai-summary",
    payload: {
      status: "complete",
      headSha: "abc1234",
      summary,
    },
  });
  assert.equal(written.statusCode, 200, written.body);

  const detail = (await app.inject({ method: "GET", url: "/api/repositories/" + repo.id })).json();
  assert.equal(detail.aiSummaryHead, "abc1234");
  assert.equal(detail.aiSummary.summary, "演示仓库，以 User 为边界。");
  assert.equal(detail.aiSummary.entities.items[0].name, "User");
  assert.deepEqual(detail.aiSummary.techStack.items, ["Java", "Spring Boot"]);

  const disabled = await app.inject({
    method: "PATCH",
    url: "/api/repositories/" + repo.id,
    payload: {
      alias: "erp-demo",
      remoteUrl: "https://example.com/team/erp-demo.git",
      reviewEnabled: true,
      aiSummaryEnabled: false,
      commitCompareBranch: "production",
    },
  });
  assert.equal(disabled.statusCode, 200, disabled.body);
  assert.equal(disabled.json().aiSummaryEnabled, 0);
});
