import { pathToFileURL } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  agentSessionTarget,
  listAgentSessions,
  agentStoragePaths,
} from "../../client/runtime/agent-sessions/service.ts";

test("agent sessions attach by workspace directory and ignore the canonical repository", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-agent-home-"));
  const container = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-agent-ws-"));
  const mount = path.join(container, "supply-goods-ms");
  const workspaceFile = path.join(container, "demo.code-workspace");
  const canonical = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-agent-origin-"));
  fs.mkdirSync(mount, { recursive: true });
  fs.writeFileSync(workspaceFile, "{}");
  writeClaude(home, container, "claude-hit", "给商品加自定义属性");
  writeClaude(home, canonical, "claude-miss", "主仓库里的另一条需求");
  writeCodex(home, mount, "codex-hit", "2026-10-02T03:04:05.000Z", "调整挂载目录里的属性");
  writeCodex(home, canonical, "codex-miss", "2026-10-03T03:04:05.000Z", "主仓库会话");
  writeCursorTranscript(
    home,
    container,
    "cursor-hit",
    "<user_query>检查 worktree 里的会话</user_query>",
  );
  writeCursorComposer(home, workspaceFile, "cursor-hit", "IDE 里的属性会话");
  writeOpenCode(home, mount, "oc-hit", "OpenCode 挂载会话");
  writeOpenCode(home, canonical, "oc-miss", "OpenCode 主仓库会话");

  const sessions = listAgentSessions(home, {
    containerDir: container,
    workspaceFile,
    mountPaths: [mount],
  });
  const ids = sessions.map((session) => session.id).sort();
  assert.deepEqual(ids, ["claude-hit", "codex-hit", "cursor-hit", "oc-hit"]);
  assert.equal(
    sessions.find((session) => session.id === "claude-hit")?.title,
    "给商品加自定义属性",
  );
  assert.equal(sessions.find((session) => session.id === "cursor-hit")?.title, "IDE 里的属性会话");
  assert.equal(sessions.find((session) => session.id === "cursor-hit")?.tool, "cursor");
  assert.equal(sessions.find((session) => session.id === "codex-hit")?.cwd, mount);
  const cursor = sessions.find((session) => session.id === "cursor-hit");
  const claude = sessions.find((session) => session.id === "claude-hit");
  const codex = sessions.find((session) => session.id === "codex-hit");
  const opencode = sessions.find((session) => session.id === "oc-hit");
  assert.equal(
    agentSessionTarget(cursor),
    "cursor://anysphere.cursor-deeplink/agent?id=cursor-hit",
  );
  assert.equal(agentSessionTarget(claude), undefined);
  assert.equal(
    agentSessionTarget({ ...claude, id: "11111111-1111-4111-8111-111111111111" }),
    "claude://resume?session=11111111-1111-4111-8111-111111111111",
  );
  assert.equal(agentSessionTarget(codex), "codex://threads/codex-hit");
  assert.equal(
    agentSessionTarget(opencode),
    "opencode://open-project?directory=" + encodeURIComponent(mount),
  );
});

test("empty cursor composer shells are omitted", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-agent-empty-"));
  const container = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-agent-empty-ws-"));
  const workspaceFile = path.join(container, "demo.code-workspace");
  fs.writeFileSync(workspaceFile, "{}");
  writeCursorComposer(home, workspaceFile, "cursor-empty", "", null);
  writeCursorComposer(home, workspaceFile, "cursor-real", "有内容的会话", 1760000000000);

  const sessions = listAgentSessions(home, {
    containerDir: container,
    workspaceFile,
    mountPaths: [],
  });
  assert.deepEqual(
    sessions.map((session) => session.id),
    ["cursor-real"],
  );
});

test("Codex titles use the native prompt after large App Server instructions", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-native-codex-"));
  const cwd = path.join(home, "workspace");
  fs.mkdirSync(cwd);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const folder = path.join(home, ".codex", "sessions", "2026", "10", "12");
  fs.mkdirSync(folder, { recursive: true });
  const rows = [
    { type: "session_meta", payload: { id: "native-thread", cwd } },
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "developer",
        content: [{ type: "input_text", text: "instructions".repeat(6500) }],
      },
    },
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "# AGENTS.md instructions\ncontext" },
          { type: "input_text", text: "<environment_context>cwd</environment_context>" },
        ],
      },
    },
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "评估接口迁移并生成计划" }],
      },
    },
    { type: "event_msg", payload: { type: "task_complete" } },
  ];
  fs.writeFileSync(
    path.join(folder, "rollout-native-thread.jsonl"),
    rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
  );
  const sessions = listAgentSessions(home, {
    containerDir: cwd,
    workspaceFile: "",
    mountPaths: [],
  });
  assert.equal(sessions[0].title, "评估接口迁移并生成计划");
  assert.equal(sessions[0].status, "completed");
});

function writeClaude(home, directory, id, title) {
  const slug = path.resolve(directory).split(path.sep).join("-").replace(/:/g, "-");
  const folder = path.join(home, ".claude", "projects", slug);
  fs.mkdirSync(folder, { recursive: true });
  const line = JSON.stringify({
    type: "user",
    sessionId: id,
    cwd: directory,
    message: { content: [{ type: "text", text: title }] },
  });
  fs.writeFileSync(path.join(folder, id + ".jsonl"), line + "\n");
}

function writeCodex(home, cwd, id, timestamp, title) {
  const folder = path.join(home, ".codex", "sessions", "2026", "10", "02");
  fs.mkdirSync(folder, { recursive: true });
  const meta = JSON.stringify({
    type: "session_meta",
    payload: { cwd, session_id: id, timestamp, git: { branch: "feature" } },
  });
  const user = JSON.stringify({ type: "event", message: { content: [{ text: title }] } });
  fs.writeFileSync(path.join(folder, "rollout-" + id + ".jsonl"), meta + "\n" + user + "\n");
}

function writeCursorTranscript(home, directory, id, title) {
  const slug = path.resolve(directory).split(path.sep).filter(Boolean).join("-").replace(/:/g, "-");
  const folder = path.join(home, ".cursor", "projects", slug, "agent-transcripts", id);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(
    path.join(folder, id + ".jsonl"),
    JSON.stringify({ role: "user", message: { content: [{ type: "text", text: title }] } }) + "\n",
  );
}

function writeCursorComposer(home, workspaceFile, id, title, updatedAt = 1760000000000) {
  const storage = path.join(agentStoragePaths(home).cursorUser, "workspaceStorage", "ws-hash");
  fs.mkdirSync(storage, { recursive: true });
  fs.writeFileSync(
    path.join(storage, "workspace.json"),
    JSON.stringify({ workspace: pathToFileURL(workspaceFile).href }),
  );
  const databaseFile = path.join(
    agentStoragePaths(home).cursorUser,
    "globalStorage",
    "state.vscdb",
  );
  fs.mkdirSync(path.dirname(databaseFile), { recursive: true });
  const database = new DatabaseSync(databaseFile);
  database.exec(
    "CREATE TABLE IF NOT EXISTS composerHeaders (composerId TEXT, workspaceId TEXT, lastUpdatedAt INTEGER, value TEXT, isSubagent INTEGER)",
  );
  database
    .prepare("INSERT INTO composerHeaders VALUES (?, 'ws-hash', ?, ?, 0)")
    .run(id, updatedAt, JSON.stringify({ name: title, type: "head" }));
  database.close();
}

function writeOpenCode(home, directory, id, title) {
  const databaseFile = path.join(home, ".local", "share", "opencode", "opencode.db");
  fs.mkdirSync(path.dirname(databaseFile), { recursive: true });
  const database = new DatabaseSync(databaseFile);
  database.exec(
    "CREATE TABLE IF NOT EXISTS session (id TEXT, directory TEXT, title TEXT, time_updated INTEGER)",
  );
  database.prepare("INSERT INTO session VALUES (?, ?, ?, 1760000001000)").run(id, directory, title);
  database.close();
}
