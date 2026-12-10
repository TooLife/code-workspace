import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildClient } from "../../client/server.ts";
import { emptyState, readState, writeState } from "../../client/state.ts";

test("删除仓库登记时清掉本机目录配置，不删除目录", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-repo-path-"));
  const home = path.join(root, "home");
  const checkout = path.join(root, "checkout");
  fs.mkdirSync(checkout);
  fs.writeFileSync(path.join(checkout, "README"), "keep\n");
  const state = emptyState();
  state.repositoryPaths["repo-1"] = checkout;
  writeState(state, home);
  const client = await buildClient({
    apiOrigin: "http://127.0.0.1:9",
    home,
    staticDir: path.join(home, "missing-dist"),
  });
  const port = await client.listen({ host: "127.0.0.1", port: 0 });
  const origin = typeof port === "string" ? port : "http://127.0.0.1:" + port;
  try {
    const removed = await fetch(origin + "/local/repositories/repo-1/path", { method: "DELETE" });
    assert.equal(removed.status, 204);
    assert.equal(readState(home).repositoryPaths["repo-1"], undefined);
    assert.equal(fs.readFileSync(path.join(checkout, "README"), "utf8"), "keep\n");
  } finally {
    await client.close();
  }
});
