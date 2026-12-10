import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildClient } from "../../client/server.ts";

test("版本页读取本机最近一次审查快照", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-audit-report-"));
  const older = path.join(home, "reviews", "rel-1", "run-old");
  const newer = path.join(home, "reviews", "rel-1", "run-new");
  fs.mkdirSync(older, { recursive: true });
  fs.mkdirSync(newer, { recursive: true });
  fs.writeFileSync(
    path.join(older, "snapshot.json"),
    JSON.stringify({
      results: [{ repositoryId: "old", alias: "old", status: "PASS", branches: [] }],
    }),
  );
  fs.writeFileSync(
    path.join(newer, "snapshot.json"),
    JSON.stringify({
      results: [
        {
          repositoryId: "repo-1",
          alias: "orders",
          status: "WARN",
          branches: [
            {
              name: "feature/a",
              expectedCommits: ["abcdef0123456789"],
              missingCommits: ["abcdef0123456789"],
              commitDetails: [{ sha: "abcdef0123456789", subject: "fix orders" }],
            },
          ],
          nonVersionEntries: [
            {
              name: "hotfix",
              sha: "ffff000011112222",
              reason: "不在版本分支内",
              commitDetails: [{ sha: "ffff000011112222", subject: "紧急修复" }],
            },
          ],
        },
      ],
      excludedRepositories: [{ alias: "billing", reason: "已关闭" }],
      uncoveredRequirements: [{ id: "req-1", key: "#1" }],
      scriptChanges: {
        status: "found",
        items: [
          {
            repository: "orders",
            branch: "feature/a",
            path: "db/order.sql",
            reason: "新增字段",
          },
        ],
      },
    }),
  );
  const past = new Date("2020-01-01");
  fs.utimesSync(path.join(older, "snapshot.json"), past, past);
  const client = await buildClient({
    apiOrigin: "http://127.0.0.1:9",
    home,
    staticDir: path.join(home, "missing-dist"),
  });
  const port = await client.listen({ host: "127.0.0.1", port: 0 });
  const origin = typeof port === "string" ? port : "http://127.0.0.1:" + port;
  try {
    const response = await fetch(origin + "/local/releases/rel-1/audit");
    const body = (await response.json()) as {
      results: Array<{ alias: string; branches: Array<{ label: string }>; outside: string[] }>;
      excluded: Array<{ alias: string }>;
      uncovered: Array<{ key: string }>;
      stale: boolean;
      scriptChanges: { items: Array<{ path: string; reason: string }> };
    };
    assert.equal(response.status, 200);
    assert.equal(body.results[0].alias, "orders");
    assert.equal(body.results[0].branches[0].label, "未包含（abcdef0：fix orders）");
    assert.equal(
      body.results[0].outside[0],
      "非版本内：hotfix / ffff000：紧急修复 · 不在版本分支内",
    );
    assert.equal(body.excluded[0].alias, "billing");
    assert.equal(body.uncovered[0].key, "#1");
    assert.equal(body.stale, false);
    assert.equal(body.scriptChanges.items[0].path, "db/order.sql");
    assert.equal(body.scriptChanges.items[0].reason, "新增字段");
  } finally {
    await client.close();
  }
});
