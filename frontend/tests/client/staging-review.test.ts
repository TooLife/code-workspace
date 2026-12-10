import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  recordStagingResult,
  reviewSnapshot,
} from "../../client/skills/builtin/staging-review/skill.ts";

test("旧版快照或缺失快照时不能开始 Staging 内容审查", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-staging-"));
  try {
    await assert.rejects(
      () =>
        reviewSnapshot({
          home,
          releaseId: "rel-1",
          runId: "run-1",
          settings: { baseUrl: "http://127.0.0.1:9", model: "test", apiKey: "key" },
        }),
      /ENOENT/,
    );
    const dir = path.join(home, "reviews", "rel-1", "run-legacy");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "snapshot.json"),
      JSON.stringify({ formatVersion: 4, results: [] }),
    );
    await assert.rejects(
      () =>
        reviewSnapshot({
          home,
          releaseId: "rel-1",
          runId: "run-legacy",
          settings: { baseUrl: "http://127.0.0.1:9", model: "test", apiKey: "key" },
        }),
      /旧审查口径/,
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Staging 内容审查把脚本变更写回快照", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-staging-"));
  try {
    const dir = path.join(home, "reviews", "rel-1", "run-1");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "snapshot.json"),
      JSON.stringify({ formatVersion: 5, results: [] }),
    );
    recordStagingResult(home, "rel-1", "run-1", {
      summary: "orders:\n- feature（staging 未包含）",
      scriptChanges: {
        status: "found",
        items: [
          {
            repository: "orders",
            branch: "feature",
            path: "db/order.sql",
            reason: "新增字段",
          },
        ],
      },
      model: "test",
      finishedAt: "2026-12-06T00:00:00.000Z",
      rounds: 2,
      status: "complete",
      trace: { steps: 2, tools: ["compare_staging"], durationMs: 10, model: "test" },
    });
    const snapshot = JSON.parse(fs.readFileSync(path.join(dir, "snapshot.json"), "utf8"));
    assert.equal(snapshot.scriptChanges.items[0].path, "db/order.sql");
    assert.equal(snapshot.semanticReview.summary.includes("staging 未包含"), true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
