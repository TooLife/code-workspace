import { pathToFileURL } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import {
  listAgentSessions,
  agentStoragePaths,
} from "../apps/app-server/src/modules/agent-sessions/service.ts";
import { buildServer } from "./helpers/server.mjs";
import { attachAssistant } from "./helpers/assistant.mjs";

function fixture(t) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-status-"));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const home = path.join(parent, "home"),
    directory = path.join(parent, "cw-test");
  fs.mkdirSync(directory);
  const workspaceFile = path.join(directory, "test.code-workspace");
  fs.writeFileSync(workspaceFile, JSON.stringify({ folders: [], settings: {} }));
  const scope = { containerDir: directory, workspaceFile, mountPaths: [] };
  return { parent, home, directory, workspaceFile, scope };
}
function write(file, records) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
}
function claudeFile(f) {
  return path.join(
    f.home,
    ".claude/projects",
    f.directory.split(path.sep).join("-").replace(/:/g, "-"),
    "claude-id.jsonl",
  );
}
function claudeUser(f) {
  return {
    type: "user",
    sessionId: "claude-id",
    cwd: f.directory,
    message: { content: "执行需求" },
  };
}
const assistant = (stop) => ({
  type: "assistant",
  message: { stop_reason: stop, content: [{ type: "text", text: "回复" }] },
});
const event = (type) => ({ type: "event_msg", payload: { type } });
function stale(file) {
  const date = new Date(Date.now() - 10 * 60 * 1000);
  fs.utimesSync(file, date, date);
}
function status(f, tool) {
  return listAgentSessions(f.home, f.scope).find((item) => item.tool === tool)?.status;
}

test("Claude resumes after both native interruption formats and ignores sidechain completion", (t) => {
  const f = fixture(t),
    file = claudeFile(f),
    user = claudeUser(f);
  for (const content of [
    "[Request interrupted by user]",
    [{ type: "text", text: "[Request interrupted by user for tool use]" }],
  ]) {
    const interrupted = { type: "user", message: { content } };
    write(file, [user, assistant("tool_use"), interrupted]);
    assert.equal(status(f, "claude"), "interrupted");
    fs.appendFileSync(file, JSON.stringify(user) + "\n");
    assert.equal(status(f, "claude"), "processing");
    fs.appendFileSync(file, JSON.stringify(assistant(null)) + "\n");
    fs.appendFileSync(file, JSON.stringify({ ...assistant("end_turn"), isSidechain: true }) + "\n");
    assert.equal(status(f, "claude"), "processing");
    fs.appendFileSync(file, JSON.stringify(assistant("end_turn")) + "\n");
    assert.equal(status(f, "claude"), "completed");
  }
});

test("Codex resumes after abort and ignores late terminal events from the previous turn", (t) => {
  const f = fixture(t),
    file = path.join(f.home, ".codex/sessions/rollout-resume.jsonl");
  const meta = { type: "session_meta", payload: { cwd: f.directory, id: "codex-id" } };
  const turnEvent = (type, turn_id) => ({ type: "event_msg", payload: { type, turn_id } });
  write(file, [meta, turnEvent("task_started", "old"), turnEvent("turn_aborted", "old")]);
  assert.equal(status(f, "codex"), "interrupted");
  const append = (type, turn) =>
    fs.appendFileSync(file, JSON.stringify(turnEvent(type, turn)) + "\n");
  append("task_started", "new");
  assert.equal(status(f, "codex"), "processing");
  for (const type of ["item_completed", "task_complete", "turn_aborted"]) {
    append(type, "old");
    assert.equal(status(f, "codex"), "processing");
  }
  append("agent_reasoning", "new");
  assert.equal(status(f, "codex"), "processing");
  append("task_complete", "new");
  assert.equal(status(f, "codex"), "completed");
  append("task_started", "third");
  assert.equal(status(f, "codex"), "processing");
  append("turn_aborted", "third");
  assert.equal(status(f, "codex"), "interrupted");
  // Older rollout formats can resume through a user event without turn IDs.
  fs.appendFileSync(file, JSON.stringify(event("user_message")) + "\n");
  assert.equal(status(f, "codex"), "processing");
});

test("OpenCode resumes with new messages even when the old aborted message is updated later", (t) => {
  const f = fixture(t),
    file = path.join(f.home, ".local/share/opencode/opencode.db");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  t.after(() => db.close());
  db.exec(
    "CREATE TABLE session(id TEXT, directory TEXT, title TEXT, time_updated INTEGER); CREATE TABLE message(id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)",
  );
  const now = Date.now();
  db.prepare("INSERT INTO session VALUES ('oc-id', ?, '恢复会话', ?)").run(f.directory, now);
  const append = (id, created, data) =>
    db
      .prepare("INSERT INTO message VALUES (?, 'oc-id', ?, ?, ?)")
      .run(id, created, now, JSON.stringify(data));
  append("m01", now - 1000, { role: "assistant", error: { name: "MessageAbortedError" } });
  assert.equal(status(f, "opencode"), "interrupted");
  append("m02", now, { role: "user" });
  assert.equal(status(f, "opencode"), "processing");
  db.prepare("UPDATE message SET time_updated=? WHERE id='m01'").run(now + 500);
  assert.equal(status(f, "opencode"), "processing");
  append("m03", now, { role: "assistant", time: { created: now } });
  assert.equal(status(f, "opencode"), "processing");
  db.prepare("UPDATE message SET data=? WHERE id='m03'").run(
    JSON.stringify({ role: "assistant", time: { completed: now }, finish: "tool-calls" }),
  );
  assert.equal(status(f, "opencode"), "processing");
  append("m04", now, { role: "assistant", time: { completed: now }, finish: "stop" });
  assert.equal(status(f, "opencode"), "completed");
  append("m05", now, { role: "user" });
  assert.equal(status(f, "opencode"), "processing");
});

test("Claude reads latest turn completion, rejects partial records and leaves stale unfinished turns unknown", (t) => {
  const f = fixture(t),
    file = claudeFile(f),
    user = claudeUser(f);
  write(file, [user, assistant("tool_use")]);
  assert.equal(status(f, "claude"), "processing");
  write(file, [user, assistant("end_turn"), { type: "custom-title" }]);
  stale(file);
  assert.equal(status(f, "claude"), "completed");
  write(file, [user, assistant("end_turn"), user]);
  assert.equal(status(f, "claude"), "processing");
  stale(file);
  assert.equal(status(f, "claude"), "unknown");
  write(file, [
    { ...user, timestamp: new Date(Date.now() - 600000).toISOString() },
    { type: "custom-title" },
  ]);
  assert.equal(status(f, "claude"), "unknown");
  write(file, [
    user,
    assistant("end_turn"),
    { type: "assistant", isSidechain: true, message: { stop_reason: "tool_use" } },
  ]);
  assert.equal(status(f, "claude"), "completed");
  fs.appendFileSync(file, '{"type":"user"');
  assert.equal(status(f, "claude"), "unknown");
  write(file, [user, assistant("max_tokens")]);
  assert.equal(status(f, "claude"), "failed");
  write(file, [user, { type: "user", message: { content: "[Request interrupted by user]" } }]);
  assert.equal(status(f, "claude"), "interrupted");
});

test("Codex uses lifecycle events at the file tail rather than the first turn or assistant text", (t) => {
  const f = fixture(t),
    file = path.join(f.home, ".codex/sessions/2026/10/12/rollout-test.jsonl");
  const meta = { type: "session_meta", payload: { cwd: f.directory, id: "codex-id" } };
  write(file, [
    meta,
    event("task_complete"),
    { type: "response_item", payload: { type: "reasoning", text: "x".repeat(300000) } },
    event("task_started"),
  ]);
  assert.equal(status(f, "codex"), "processing");
  fs.appendFileSync(file, JSON.stringify(event("task_complete")) + "\n");
  stale(file);
  assert.equal(status(f, "codex"), "completed");
  fs.appendFileSync(file, JSON.stringify(event("task_started")) + "\n");
  assert.equal(status(f, "codex"), "processing");
  fs.appendFileSync(file, JSON.stringify(event("turn_aborted")) + "\n");
  assert.equal(status(f, "codex"), "interrupted");
  write(file, [meta, { type: "response_item", payload: { type: "message", role: "assistant" } }]);
  assert.equal(status(f, "codex"), "unknown");
  write(file, [
    meta,
    { ...event("task_started"), timestamp: new Date(Date.now() - 600000).toISOString() },
    event("exec_command_end"),
  ]);
  assert.equal(status(f, "codex"), "processing");
});

test("Cursor native composer status overrides transcript fallback without losing title", (t) => {
  const f = fixture(t),
    storage = agentStoragePaths(f.home).cursorUser;
  fs.mkdirSync(path.join(storage, "workspaceStorage/ws"), { recursive: true });
  fs.writeFileSync(
    path.join(storage, "workspaceStorage/ws/workspace.json"),
    JSON.stringify({ workspace: pathToFileURL(f.workspaceFile).href }),
  );
  fs.mkdirSync(path.join(storage, "globalStorage"));
  const db = new Database(path.join(storage, "globalStorage/state.vscdb"));
  t.after(() => db.close());
  db.exec(
    "CREATE TABLE composerHeaders(composerId TEXT, workspaceId TEXT, lastUpdatedAt INTEGER, value TEXT, isSubagent INTEGER); CREATE TABLE cursorDiskKV(key TEXT PRIMARY KEY, value TEXT)",
  );
  db.prepare("INSERT INTO composerHeaders VALUES ('cursor-id','ws', ?, ?, 0)").run(
    Date.now(),
    JSON.stringify({ name: "原生会话" }),
  );
  write(
    path.join(
      f.home,
      ".cursor/projects",
      f.directory.split(path.sep).filter(Boolean).join("-").replace(/:/g, "-"),
      "agent-transcripts/cursor-id.jsonl",
    ),
    [{ role: "user", message: { content: "很长的提示词".repeat(30) } }],
  );
  const update = (value) =>
    db
      .prepare("INSERT OR REPLACE INTO cursorDiskKV VALUES ('composerData:cursor-id', ?)")
      .run(JSON.stringify(value));
  for (const [native, expected] of [
    ["completed", "completed"],
    ["generating", "processing"],
    ["aborted", "interrupted"],
    ["none", "unknown"],
  ]) {
    update({ status: native, generatingBubbleIds: [] });
    assert.equal(status(f, "cursor"), expected);
  }
  update({ status: "none", generatingBubbleIds: ["bubble"] });
  assert.equal(status(f, "cursor"), "processing");
  // Resuming a turn updates message headers before Cursor updates the root status.
  const now = Date.now();
  for (const previous of ["aborted", "completed"]) {
    const messages = [
      { type: 1, startedAtMs: now - 1000 },
      { type: 2, startedAtMs: now, grouping: { hasThinking: true } },
    ];
    update({ status: previous, lastUpdatedAt: now - 2000, fullConversationHeadersOnly: messages });
    assert.equal(status(f, "cursor"), "processing");
    messages[1] = {
      type: 2,
      startedAtMs: now,
      completedAtMs: now,
      grouping: { toolFormerStatus: "completed" },
    };
    update({ status: previous, lastUpdatedAt: now - 2000, fullConversationHeadersOnly: messages });
    assert.equal(status(f, "cursor"), "processing");
    messages[1] = { type: 2, startedAtMs: now, grouping: { turnDurationMs: 3000 } };
    update({ status: previous, lastUpdatedAt: now - 2000, fullConversationHeadersOnly: messages });
    assert.equal(status(f, "cursor"), "completed");
  }
  const old = now - 600000;
  const messages = [
    { type: 1, startedAtMs: old },
    { type: 2, startedAtMs: old + 1000, grouping: { hasThinking: true } },
  ];
  update({ status: "aborted", lastUpdatedAt: old - 1000, fullConversationHeadersOnly: messages });
  assert.equal(status(f, "cursor"), "unknown");
  db.prepare(
    "INSERT OR REPLACE INTO cursorDiskKV VALUES ('composerRootWriterDiagnostic:cursor-id', ?)",
  ).run(JSON.stringify({ writtenAtMs: now }));
  assert.equal(status(f, "cursor"), "processing");
  update({ status: "aborted", lastUpdatedAt: now, fullConversationHeadersOnly: messages });
  assert.equal(status(f, "cursor"), "interrupted");
  update({ status: "completed", lastUpdatedAt: now, fullConversationHeadersOnly: messages });
  assert.equal(status(f, "cursor"), "completed");
  db.prepare("UPDATE composerHeaders SET value=?").run(
    JSON.stringify({ name: "原生会话", hasBlockingPendingActions: true }),
  );
  assert.equal(status(f, "cursor"), "waiting");
  assert.equal(listAgentSessions(f.home, f.scope)[0].title, "原生会话");
});

test("OpenCode distinguishes tool-call completion, final response, abort and missing schema", (t) => {
  const f = fixture(t),
    file = path.join(f.home, ".local/share/opencode/opencode.db");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  t.after(() => db.close());
  db.exec(
    "CREATE TABLE session(id TEXT, directory TEXT, title TEXT, time_updated INTEGER); CREATE TABLE message(id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)",
  );
  db.prepare("INSERT INTO session VALUES ('oc-id', ?, '会话', ?)").run(f.directory, Date.now());
  const update = (message) => {
    db.exec("DELETE FROM message");
    db.prepare("INSERT INTO message VALUES ('m', 'oc-id', ?, ?, ?)").run(
      Date.now(),
      Date.now(),
      JSON.stringify(message),
    );
  };
  update({ role: "assistant", time: { completed: Date.now() }, finish: "tool-calls" });
  assert.equal(status(f, "opencode"), "processing");
  update({ role: "assistant", time: { completed: Date.now() }, finish: "stop" });
  assert.equal(status(f, "opencode"), "completed");
  update({ role: "user" });
  assert.equal(status(f, "opencode"), "processing");
  db.prepare("UPDATE message SET time_updated=?").run(Date.now() - 600000);
  assert.equal(status(f, "opencode"), "unknown");
  update({ role: "assistant", error: { name: "MessageAbortedError" } });
  assert.equal(status(f, "opencode"), "interrupted");
  update({ role: "assistant", error: { name: "APIError" } });
  assert.equal(status(f, "opencode"), "failed");
  db.exec("DROP TABLE message");
  assert.equal(status(f, "opencode"), "unknown");
});

test("API returns source-derived states on every refresh and removes manual status updates", async (t) => {
  const f = fixture(t),
    file = claudeFile(f);
  t.mock.method(os, "homedir", () => f.home);
  write(file, [claudeUser(f), assistant("end_turn")]);
  const app = await buildServer({
    parent: f.parent,
    projectRoot: process.cwd(),
    settingsFile: path.join(f.parent, "settings.json"),
    auth: false,
    watch: false,
  });
  const helper = await attachAssistant(app, f.parent);
  try {
    const id = (await app.inject({ url: "/api/workspaces" })).json()[0].id;
    const read = async () =>
      (await helper.local("GET", `/workspaces/${id}/agent-sessions`)).json().sessions[0].status;
    assert.equal(await read(), "completed");
    fs.appendFileSync(file, JSON.stringify(claudeUser(f)) + "\n");
    assert.equal(await read(), "processing");
    assert.equal(
      (
        await app.inject({
          method: "PATCH",
          url: `/api/workspaces/${id}/agent-sessions/status`,
          payload: { id: "claude-id", tool: "claude", status: "completed" },
        })
      ).statusCode,
      404,
    );
  } finally {
    await helper.app.close();
    await app.close();
  }
});

test("API reports processing for all three Agents after resuming an interrupted session", async (t) => {
  const f = fixture(t),
    claude = claudeFile(f);
  t.mock.method(os, "homedir", () => f.home);
  write(claude, [
    claudeUser(f),
    {
      type: "user",
      message: { content: [{ type: "text", text: "[Request interrupted by user]" }] },
    },
  ]);
  const codex = path.join(f.home, ".codex/sessions/rollout-api.jsonl");
  write(codex, [
    { type: "session_meta", payload: { cwd: f.directory, id: "codex-id" } },
    { type: "event_msg", payload: { type: "turn_aborted", turn_id: "old" } },
  ]);
  const ocFile = path.join(f.home, ".local/share/opencode/opencode.db");
  fs.mkdirSync(path.dirname(ocFile), { recursive: true });
  const db = new Database(ocFile),
    now = Date.now();
  db.exec(
    "CREATE TABLE session(id TEXT, directory TEXT, title TEXT, time_updated INTEGER); CREATE TABLE message(id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)",
  );
  db.prepare("INSERT INTO session VALUES ('oc-id', ?, 'API 恢复会话', ?)").run(f.directory, now);
  db.prepare("INSERT INTO message VALUES ('old', 'oc-id', ?, ?, ?)").run(
    now - 1000,
    now,
    JSON.stringify({ role: "assistant", error: { name: "MessageAbortedError" } }),
  );
  const app = await buildServer({
    parent: f.parent,
    projectRoot: process.cwd(),
    settingsFile: path.join(f.parent, "settings.json"),
    auth: false,
    watch: false,
  });
  const helper = await attachAssistant(app, f.parent);
  try {
    const id = (await app.inject({ url: "/api/workspaces" })).json()[0].id;
    const states = async () =>
      Object.fromEntries(
        (await helper.local("GET", `/workspaces/${id}/agent-sessions`))
          .json()
          .sessions.map((item) => [item.tool, item.status]),
      );
    assert.deepEqual(await states(), {
      claude: "interrupted",
      codex: "interrupted",
      opencode: "interrupted",
    });
    fs.appendFileSync(
      claude,
      JSON.stringify(claudeUser(f)) + "\n" + JSON.stringify(assistant(null)) + "\n",
    );
    fs.appendFileSync(
      codex,
      JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "new" } }) +
        "\n",
    );
    // The old turn may finish flushing after the new turn has begun.
    fs.appendFileSync(
      codex,
      JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "old" } }) +
        "\n",
    );
    db.prepare("INSERT INTO message VALUES ('new', 'oc-id', ?, ?, ?)").run(
      now,
      now,
      JSON.stringify({ role: "user" }),
    );
    assert.deepEqual(await states(), {
      claude: "processing",
      codex: "processing",
      opencode: "processing",
    });
    fs.appendFileSync(claude, JSON.stringify(assistant("end_turn")) + "\n");
    fs.appendFileSync(
      codex,
      JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "new" } }) +
        "\n",
    );
    db.prepare("INSERT INTO message VALUES ('final', 'oc-id', ?, ?, ?)").run(
      now + 1,
      now,
      JSON.stringify({ role: "assistant", time: { completed: now }, finish: "stop" }),
    );
    assert.deepEqual(await states(), {
      claude: "completed",
      codex: "completed",
      opencode: "completed",
    });
  } finally {
    await helper.app.close();
    await app.close();
    db.close();
  }
});
