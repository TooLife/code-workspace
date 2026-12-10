import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildClient } from "../../client/server.ts";
import { emptyState, writeState } from "../../client/state.ts";

test("打开工具使用客户端保存的命令，不进入后端", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-launch-"));
  const home = path.join(root, "home");
  const target = path.join(root, "workspace");
  const script = path.join(root, "tool.sh");
  const log = path.join(root, "log");
  fs.mkdirSync(target);
  fs.writeFileSync(script, "#!/bin/sh\nprintf '%s\\n' \"$@\" > " + JSON.stringify(log) + "\n");
  fs.chmodSync(script, 0o755);
  const state = emptyState();
  state.tools.cursor = script;
  state.mounts.ws1 = {
    directory: target,
    workspaceFile: path.join(target, "demo.code-workspace"),
  };
  writeState(state, home);
  const client = await buildClient({
    apiOrigin: "http://127.0.0.1:9",
    home,
    staticDir: path.join(home, "missing-dist"),
  });
  const port = await client.listen({ host: "127.0.0.1", port: 0 });
  const origin = typeof port === "string" ? port : "http://127.0.0.1:" + port;
  try {
    const opened = await fetch(origin + "/local/tools/launch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: "ws1", ide: "cursor" }),
    });
    const payload = await opened.json();
    assert.equal(opened.status, 202, JSON.stringify(payload));
    const lines = fs.readFileSync(log, "utf8").trim().split("\n");
    assert.deepEqual(lines, ["--new-window", target]);
    const repo = path.join(target, "repo-1");
    fs.mkdirSync(repo);
    const mounted = await fetch(origin + "/local/tools/launch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: "ws1", ide: "cursor", repositoryId: "repo-1" }),
    });
    assert.equal(mounted.status, 202);
    assert.deepEqual(fs.readFileSync(log, "utf8").trim().split("\n"), ["--new-window", repo]);
  } finally {
    await client.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
