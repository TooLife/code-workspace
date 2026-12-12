import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildClient } from "../../client/server.ts";
import { emptyState, writeState } from "../../client/state.ts";
import {
  isValidIde,
  resolveGrokCli,
  resolveToolCommandForIde,
} from "../../client/runtime/index.ts";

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

test("Cursor Agent 走 Cursor 桌面端且清理历史 cursor-agent 脏配置，Grok Build 独立启动", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-launch-split-"));
  const home = path.join(root, "home");
  const target = path.join(root, "workspace");
  const cursorStub = path.join(root, "cursor-stub.sh");
  const grokStub = path.join(root, "grok-build-stub.sh");
  const failingCli = path.join(root, "cursor-agent-cli.sh");
  const cursorLog = path.join(root, "cursor.log");
  const grokLog = path.join(root, "grok.log");
  fs.mkdirSync(target);
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(
    cursorStub,
    "#!/bin/sh\nprintf '%s\\n' \"$@\" > " + JSON.stringify(cursorLog) + "\n",
  );
  fs.writeFileSync(
    grokStub,
    "#!/bin/sh\nprintf '%s\\n' \"$@\" > " + JSON.stringify(grokLog) + "\n",
  );
  fs.writeFileSync(failingCli, "#!/bin/sh\necho 'Error: Authentication required.' >&2\nexit 1\n");
  fs.chmodSync(cursorStub, 0o755);
  fs.chmodSync(grokStub, 0o755);
  fs.chmodSync(failingCli, 0o755);
  // 模拟旧版设置页已写入的脏 state.json：cursor-agent 误指向 cursor-agent CLI
  fs.writeFileSync(
    path.join(home, "state.json"),
    JSON.stringify({
      root,
      git: "git",
      tools: {
        cursor: cursorStub,
        grokBuild: grokStub,
        cursorCli: failingCli,
        "cursor-agent": failingCli,
      },
      repositoryPaths: {},
      mounts: {
        ws1: { directory: target, workspaceFile: path.join(target, "demo.code-workspace") },
      },
    }),
  );
  const client = await buildClient({
    apiOrigin: "http://127.0.0.1:9",
    home,
    staticDir: path.join(home, "missing-dist"),
  });
  const port = await client.listen({ host: "127.0.0.1", port: 0 });
  const origin = typeof port === "string" ? port : "http://127.0.0.1:" + port;
  try {
    const settingsRes = await fetch(origin + "/local/settings");
    const settingsBody = (await settingsRes.json()) as { tools?: Record<string, string> };
    assert.equal(settingsBody.tools?.["cursor-agent"], undefined);
    assert.equal(settingsBody.tools?.cursor, cursorStub);
    assert.equal(settingsBody.tools?.grokBuild, grokStub);

    const cursorAgent = await fetch(origin + "/local/tools/launch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: "ws1", ide: "cursor-agent" }),
    });
    assert.equal(cursorAgent.status, 202, JSON.stringify(await cursorAgent.json()));
    assert.deepEqual(fs.readFileSync(cursorLog, "utf8").trim().split("\n"), ["--classic", target]);

    const grokBuild = await fetch(origin + "/local/tools/launch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: "ws1", ide: "grok-build" }),
    });
    assert.equal(grokBuild.status, 202, JSON.stringify(await grokBuild.json()));
    assert.deepEqual(fs.readFileSync(grokLog, "utf8").trim().split("\n"), ["--classic", target]);

    const invalid = await fetch(origin + "/local/tools/launch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: "ws1", ide: "unknown-tool" }),
    });
    assert.equal(invalid.status >= 400, true);

    assert.equal(isValidIde("grok-cli"), true);
    assert.equal(
      resolveToolCommandForIde("grok-cli", { grokCli: "/opt/grok/bin/grok", grokBuild: grokStub }),
      "/opt/grok/bin/grok",
    );
    assert.equal(resolveGrokCli("/custom/bin/grok"), "/custom/bin/grok");
  } finally {
    await client.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
