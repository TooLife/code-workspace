import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildClient } from "../../client/server.ts";

test("旧页面专用 AI 路由已下线，统一收口到 Chat Skills", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-legacy-routes-"));
  const client = await buildClient({
    apiOrigin: "http://127.0.0.1:9",
    home,
    staticDir: path.join(home, "missing-dist"),
  });
  const port = await client.listen({ host: "127.0.0.1", port: 0 });
  const origin = typeof port === "string" ? port : "http://127.0.0.1:" + port;
  try {
    const endpoints: Array<[string, string]> = [
      ["POST", "/local/repositories/repo-1/ai-summary"],
      ["POST", "/local/ai/push-plan"],
      ["POST", "/local/releases/rel-1/audits/run-1/staging-review"],
      ["GET", "/local/staging-reviews/job-1"],
      ["GET", "/local/releases/rel-1/audits/run-1/trace"],
    ];
    for (const [method, url] of endpoints) {
      const response = await fetch(origin + url, {
        method,
        headers: method === "POST" ? { "content-type": "application/json" } : undefined,
        body: method === "POST" ? "{}" : undefined,
      });
      assert.equal(response.status, 404, `${method} ${url} 应当返回 404`);
    }
  } finally {
    await client.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
