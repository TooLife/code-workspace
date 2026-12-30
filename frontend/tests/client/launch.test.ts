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

test("打开工具使用客户端保存的命令，整 Workspace 优先传 .code-workspace，单仓传子目录，不进入后端", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-launch-"));
  const home = path.join(root, "home");
  const target = path.join(root, "workspace");
  const workspaceFile = path.join(target, "demo.code-workspace");
  const script = path.join(root, "tool.sh");
  const log = path.join(root, "log");
  fs.mkdirSync(target);
  fs.writeFileSync(workspaceFile, JSON.stringify({ folders: [] }));
  fs.writeFileSync(script, "#!/bin/sh\nprintf '%s\\n' \"$@\" > " + JSON.stringify(log) + "\n");
  fs.chmodSync(script, 0o755);
  const state = emptyState();
  state.tools.cursor = script;
  state.tools.vscode = script;
  state.mounts.ws1 = {
    directory: target,
    workspaceFile,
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
    const openedVsCode = await fetch(origin + "/local/tools/launch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: "ws1", ide: "vscode" }),
    });
    assert.equal(openedVsCode.status, 202);
    assert.deepEqual(fs.readFileSync(log, "utf8").trim().split("\n"), [
      "--new-window",
      workspaceFile,
    ]);

    const opened = await fetch(origin + "/local/tools/launch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: "ws1", ide: "cursor" }),
    });
    const payload = await opened.json();
    assert.equal(opened.status, 202, JSON.stringify(payload));
    const lines = fs.readFileSync(log, "utf8").trim().split("\n");
    assert.deepEqual(lines, ["--new-window", workspaceFile]);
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

test("Cursor Agent 以 --new-window 打开 .code-workspace，Grok Build 以 --glass（Agent 窗口，不带 --new-window）打开，IDEA 仍打开目录，且返回真实本机工具可用性", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-launch-split-"));
  const home = path.join(root, "home");
  const target = path.join(root, "workspace");
  const workspaceFile = path.join(target, "demo.code-workspace");
  const repo = path.join(target, "repo-1");
  const cursorStub = path.join(root, "cursor-stub.sh");
  const grokStub = path.join(root, "grok-build-stub.sh");
  const ideaStub = path.join(root, "idea-stub.sh");
  const failingCli = path.join(root, "cursor-agent-cli.sh");
  const missingGrokCli = path.join(root, "missing-grok-cli");
  const missingCodex = path.join(root, "missing-codex");
  const cursorLog = path.join(root, "cursor.log");
  const grokLog = path.join(root, "grok.log");
  const ideaLog = path.join(root, "idea.log");
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(workspaceFile, JSON.stringify({ folders: [{ path: "repo-1" }] }));
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(
    cursorStub,
    "#!/bin/sh\nprintf '%s\\n' \"$@\" > " + JSON.stringify(cursorLog) + "\n",
  );
  fs.writeFileSync(
    grokStub,
    "#!/bin/sh\nprintf '%s\\n' \"$@\" > " + JSON.stringify(grokLog) + "\n",
  );
  fs.writeFileSync(
    ideaStub,
    "#!/bin/sh\nprintf '%s\\n' \"$@\" > " + JSON.stringify(ideaLog) + "\n",
  );
  fs.writeFileSync(failingCli, "#!/bin/sh\necho 'Error: Authentication required.' >&2\nexit 1\n");
  fs.chmodSync(cursorStub, 0o755);
  fs.chmodSync(grokStub, 0o755);
  fs.chmodSync(ideaStub, 0o755);
  fs.chmodSync(failingCli, 0o755);
  // 模拟旧版设置页已写入的脏 state.json：cursor-agent 误指向 cursor-agent CLI，且含已卸载失效路径
  fs.writeFileSync(
    path.join(home, "state.json"),
    JSON.stringify({
      root,
      git: "git",
      tools: {
        cursor: cursorStub,
        grokBuild: grokStub,
        grokCli: missingGrokCli,
        codex: missingCodex,
        idea: ideaStub,
        cursorCli: failingCli,
        "cursor-agent": failingCli,
      },
      repositoryPaths: {},
      mounts: {
        ws1: { directory: target, workspaceFile },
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
    const settingsBody = (await settingsRes.json()) as {
      tools?: Record<string, string>;
      toolAvailability?: Record<string, boolean>;
    };
    assert.equal(settingsBody.tools?.["cursor-agent"], undefined);
    assert.equal(settingsBody.tools?.cursor, cursorStub);
    assert.equal(settingsBody.tools?.grokBuild, grokStub);
    // 已存在的工具探测为 true，已卸载的失效配置路径探测为 false
    assert.equal(settingsBody.toolAvailability?.["cursor-agent"], true);
    assert.equal(settingsBody.toolAvailability?.["grok-build"], true);
    assert.equal(settingsBody.toolAvailability?.idea, true);
    assert.equal(settingsBody.toolAvailability?.["cursor-cli"], true);
    assert.equal(settingsBody.toolAvailability?.["grok-cli"], false);
    assert.equal(settingsBody.toolAvailability?.codex, false);
    assert.equal(settingsBody.toolAvailability?.["codex-cli"], false);

    // cursor-agent 已恢复且映射至 tools.cursor（不会误调用历史脏配置 cursor-agent CLI）
    assert.equal(isValidIde("cursor-agent"), true);
    assert.equal(
      resolveToolCommandForIde("cursor-agent", { cursor: cursorStub, cursorCli: failingCli }),
      cursorStub,
    );
    const cursorAgent = await fetch(origin + "/local/tools/launch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspaceId: "ws1",
        ide: "cursor-agent",
        handoffNote: "推进 Cursor 多仓修复",
        copyPromptToClipboard: false,
      }),
    });
    const cursorAgentJson = (await cursorAgent.json()) as {
      opened?: boolean;
      guiPrompt?: string;
      prefilledGuiPrompt?: boolean;
    };
    assert.equal(cursorAgent.status, 202, JSON.stringify(cursorAgentJson));
    assert.equal(cursorAgentJson.opened, true);
    assert.equal(cursorAgentJson.guiPrompt, "推进 Cursor 多仓修复");
    assert.equal(cursorAgentJson.prefilledGuiPrompt, undefined);
    assert.deepEqual(fs.readFileSync(cursorLog, "utf8").trim().split("\n"), [
      "--new-window",
      workspaceFile,
    ]);

    // Cursor Agent 仅打开单个仓库子目录：--new-window + repo 目录
    const cursorSingleRepo = await fetch(origin + "/local/tools/launch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: "ws1", ide: "cursor-agent", repositoryId: "repo-1" }),
    });
    assert.equal(cursorSingleRepo.status, 202);
    assert.deepEqual(fs.readFileSync(cursorLog, "utf8").trim().split("\n"), ["--new-window", repo]);

    // Grok Build 打开整个 Workspace：--glass + .code-workspace（不能带 --new-window，否则会绕过 Agent Window 交接并打开经典 IDE 窗口）
    const grokBuild = await fetch(origin + "/local/tools/launch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspaceId: "ws1",
        ide: "grok-build",
        handoffNote: "推进 D-027 赠品优化",
        copyPromptToClipboard: false,
      }),
    });
    const grokBuildJson = (await grokBuild.json()) as {
      opened?: boolean;
      guiPrompt?: string;
      prefilledGuiPrompt?: boolean;
    };
    assert.equal(grokBuild.status, 202, JSON.stringify(grokBuildJson));
    assert.equal(grokBuildJson.opened, true);
    assert.equal(grokBuildJson.guiPrompt, "推进 D-027 赠品优化");
    assert.equal(grokBuildJson.prefilledGuiPrompt, undefined);
    assert.deepEqual(fs.readFileSync(grokLog, "utf8").trim().split("\n"), [
      "--glass",
      workspaceFile,
    ]);

    // Grok Build 仅打开单个仓库子目录：--glass + repo 目录
    const grokSingleRepo = await fetch(origin + "/local/tools/launch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: "ws1", ide: "grok-build", repositoryId: "repo-1" }),
    });
    assert.equal(grokSingleRepo.status, 202);
    assert.deepEqual(fs.readFileSync(grokLog, "utf8").trim().split("\n"), ["--glass", repo]);

    // IDEA 仅接受目录，不会收到 .code-workspace 文本文件
    const ideaRes = await fetch(origin + "/local/tools/launch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: "ws1", ide: "idea" }),
    });
    assert.equal(ideaRes.status, 202);
    assert.deepEqual(fs.readFileSync(ideaLog, "utf8").trim().split("\n"), [target]);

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
