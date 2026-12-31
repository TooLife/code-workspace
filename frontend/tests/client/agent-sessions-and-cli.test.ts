import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
  agentSessionTarget,
  buildInteractiveCliArgs,
  buildManagedCliInvocation,
  clipboardInvocation,
  defaultManagedCliRunner,
  listAgentSessionDigests,
  listAgentSessions,
  parseTier1StreamLine,
} from "../../client/runtime/index.ts";
import { executeSingleAction } from "../../client/agent-action-executor.ts";
import { buildClient } from "../../client/server.ts";
import { readState, writeState } from "../../client/state.ts";

function startHttpServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
): Promise<{ origin: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      req.on("end", () => handler(req, Buffer.concat(chunks).toString("utf8"), res));
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({
        origin: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

test("Antigravity 与 Grok 本地会话发现、进度摘要解析与恢复链接生成", () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-agy-grok-home-"));
  const wsDir = path.join(fakeHome, "work", "cw-demo");
  const repoDir = path.join(wsDir, "supply-goods-ms");
  fs.mkdirSync(repoDir, { recursive: true });
  const wsFile = path.join(wsDir, "cw-demo.code-workspace");
  fs.writeFileSync(wsFile, JSON.stringify({ folders: [{ path: "supply-goods-ms" }] }));

  try {
    // 1. Seed Antigravity conversation_summaries.db + brain transcript
    const agyRoot = path.join(fakeHome, ".gemini", "antigravity");
    fs.mkdirSync(agyRoot, { recursive: true });
    const agyDb = new DatabaseSync(path.join(agyRoot, "conversation_summaries.db"));
    agyDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id text PRIMARY KEY,
        title text NOT NULL DEFAULT '',
        preview text NOT NULL DEFAULT '',
        step_count integer NOT NULL DEFAULT 0,
        last_modified_time datetime NOT NULL,
        workspace_uris text NOT NULL,
        status text NOT NULL DEFAULT '',
        parent_conversation_id text NOT NULL DEFAULT '',
        not_fully_idle numeric NOT NULL DEFAULT false,
        killed numeric NOT NULL DEFAULT false
      );
    `);
    const wsUri = pathToFileURL(wsDir).href;
    agyDb
      .prepare(
        `INSERT INTO conversation_summaries
         (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, parent_conversation_id, not_fully_idle, killed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "agy-conv-1",
        "排查商品主数据同步接口",
        "预览文本",
        18,
        "2026-12-13 06:30:00.000000+00:00",
        JSON.stringify([wsUri]),
        "CASCADE_RUN_STATUS_IDLE",
        "",
        0,
        0,
      );
    // Child subagent conversation should be excluded
    agyDb
      .prepare(
        `INSERT INTO conversation_summaries
         (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, parent_conversation_id, not_fully_idle, killed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "agy-sub-1",
        "Subagent task",
        "",
        4,
        "2026-12-13 06:31:00.000000+00:00",
        JSON.stringify([wsUri]),
        "CASCADE_RUN_STATUS_IDLE",
        "agy-conv-1",
        0,
        0,
      );
    agyDb.close();

    const agyLogDir = path.join(agyRoot, "brain", "agy-conv-1", ".system_generated", "logs");
    fs.mkdirSync(agyLogDir, { recursive: true });
    fs.writeFileSync(
      path.join(agyLogDir, "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          content: "<USER_REQUEST>\n帮我核对基础单位同步逻辑\n</USER_REQUEST>",
        }),
        JSON.stringify({
          step_index: 1,
          type: "TOOL_CALL",
          name: "edit_file",
          arguments: { Path: path.join(repoDir, "src/GoodsSyncService.java") },
        }),
        JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          content: "已核对 GoodsSyncService，确认基础单位映射缺失已补齐并通过单测。",
        }),
      ].join("\n") + "\n",
    );

    // 2. Seed Grok session directory under ~/.grok/sessions/<encoded-cwd>/<session-id>
    const grokSessionDir = path.join(
      fakeHome,
      ".grok",
      "sessions",
      encodeURIComponent(repoDir),
      "01a19fe7-79ad-7d92-86cc-8011c3321562",
    );
    fs.mkdirSync(grokSessionDir, { recursive: true });
    fs.writeFileSync(
      path.join(grokSessionDir, "summary.json"),
      JSON.stringify({
        info: {
          id: "01a19fe7-79ad-7d92-86cc-8011c3321562",
          cwd: repoDir,
        },
        session_summary: "修复价格批量导入校验",
        updated_at: "2026-12-13T07:10:00.000Z",
      }),
    );
    fs.writeFileSync(
      path.join(grokSessionDir, "chat_history.jsonl"),
      [
        JSON.stringify({ type: "system", content: "You are Grok" }),
        JSON.stringify({
          type: "user",
          content: [
            {
              type: "text",
              text: "<system-reminder>skills</system-reminder><user_query>帮我看下价格批量导入校验规则</user_query>",
            },
          ],
        }),
        JSON.stringify({
          type: "assistant",
          content: "已检查 PriceImportValidator.java，发现空行未跳过并已完成修复。",
        }),
      ].join("\n") + "\n",
    );
    fs.writeFileSync(
      path.join(grokSessionDir, "updates.jsonl"),
      [
        JSON.stringify({
          timestamp: 1793684122,
          method: "session/update",
          params: {
            sessionId: "01a19fe7-79ad-7d92-86cc-8011c3321562",
            update: { sessionUpdate: "agent_message_chunk" },
          },
        }),
        JSON.stringify({
          timestamp: 1793684123,
          method: "_x.ai/session/update",
          params: {
            sessionId: "01a19fe7-79ad-7d92-86cc-8011c3321562",
            update: { sessionUpdate: "turn_completed", stop_reason: "end_turn" },
          },
        }),
      ].join("\n") + "\n",
    );

    const scope = { containerDir: wsDir, workspaceFile: wsFile, mountPaths: [repoDir] };
    const sessions = listAgentSessions(fakeHome, scope);
    const agy = sessions.find((s) => s.tool === "antigravity");
    const grok = sessions.find((s) => s.tool === "grok");

    assert.ok(agy, "应发现 Antigravity 本地会话");
    assert.equal(agy.id, "agy-conv-1");
    assert.equal(agy.title, "排查商品主数据同步接口");
    assert.equal(agy.status, "completed");
    assert.ok(
      !sessions.some((s) => s.id === "agy-sub-1"),
      "不应把 Antigravity 子代理会话当成顶层会话列出",
    );

    assert.ok(grok, "应发现 Grok 本地会话");
    assert.equal(grok.id, "01a19fe7-79ad-7d92-86cc-8011c3321562");
    assert.equal(grok.title, "修复价格批量导入校验");
    assert.equal(grok.status, "completed");

    assert.match(agentSessionTarget(agy) || "", /^antigravity:\/\//);
    assert.match(agentSessionTarget(grok) || "", /^grok:\/\/resume\?session=/);

    const digests = listAgentSessionDigests(fakeHome, scope, { limit: 10 });
    const agyDigest = digests.find((d) => d.tool === "antigravity");
    const grokDigest = digests.find((d) => d.tool === "grok");
    assert.ok(agyDigest?.latestAssistantSummary.includes("GoodsSyncService"));
    assert.ok(agyDigest?.touchedFiles.some((f) => f.includes("GoodsSyncService.java")));
    assert.ok(grokDigest?.latestAssistantSummary.includes("PriceImportValidator.java"));
    assert.ok(grokDigest?.recentUserRequests.some((q) => q.includes("价格批量导入校验规则")));
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("托管运行 CLI Agent：自动写交接简报、免复制注入指令、实时流式日志、落盘查询与中止", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-managed-cli-"));
  const wsDir = path.join(home, "cw-managed-demo");
  fs.mkdirSync(wsDir, { recursive: true });
  const wsFile = path.join(wsDir, "cw-managed-demo.code-workspace");
  fs.writeFileSync(wsFile, JSON.stringify({ folders: [] }));

  // Create a fake executable script simulating claude CLI accepting `-p <prompt>`
  const fakeCli = path.join(home, "fake-claude.mjs");
  fs.writeFileSync(
    fakeCli,
    `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const briefExists = fs.existsSync(path.join(process.cwd(), ".cwm-handoff.md"));
if (args.some((a) => a.includes("SLEEP_FOR_CANCEL"))) {
  console.log("LONG_RUN_STARTED");
  setTimeout(() => { console.log("SHOULD_NOT_FINISH"); }, 30000);
} else {
  console.log("FAKE_CLI_ARGS=" + JSON.stringify(args));
  console.log("HANDOFF_EXISTS=" + String(briefExists));
  console.log("TASK_DONE_OK");
}
`,
    { mode: 0o755 },
  );

  const backend = await startHttpServer((req, _body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url === "/api/workspaces/ws-1") {
      return json(200, {
        id: "ws-1",
        slug: "managed-demo",
        description: "托管运行验证",
        requirement_id: "req-1",
        repositories: [],
      });
    }
    if (req.method === "GET" && url === "/api/requirements/req-1") {
      return json(200, {
        id: "req-1",
        key: "#41001",
        title: "托管运行 CLI 验证需求",
        content_md: "验证免复制注入与托管运行",
        acceptance_items: [{ content: "自动生成交接简报", checked_at: null }],
      });
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  writeState(
    {
      root: home,
      git: "git",
      tools: { claude: fakeCli },
      repositoryPaths: {},
      mounts: {
        "ws-1": { directory: wsDir, workspaceFile: wsFile },
      },
    },
    home,
  );

  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });

  try {
    // 1. Start managed CLI run with automatic .cwm-handoff.md generation
    const startRes = await fetch(`${address}/local/workspaces/ws-1/cli-runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tool: "claudecode-cli",
        prompt: "检查验收项并输出摘要",
        writeHandoff: true,
      }),
    });
    assert.equal(startRes.status, 202);
    const started = (await startRes.json()) as {
      run: { runId: string; status: string; briefPath?: string };
    };
    assert.ok(started.run.runId);
    assert.ok(started.run.briefPath && fs.existsSync(started.run.briefPath));

    // Stream until completion
    const streamRes = await fetch(
      `${address}/local/cli-runs/${encodeURIComponent(started.run.runId)}/stream`,
    );
    assert.equal(streamRes.status, 200);
    const sse = await streamRes.text();
    assert.match(sse, /HANDOFF_EXISTS=true/);
    assert.match(sse, /TASK_DONE_OK/);
    assert.match(sse, /"status":"succeeded"/);

    // Verify list endpoint returns completed run
    const listRes = await fetch(`${address}/local/workspaces/ws-1/cli-runs`);
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as { items: Array<{ runId: string; status: string }> };
    assert.equal(listJson.items[0]?.runId, started.run.runId);
    assert.equal(listJson.items[0]?.status, "succeeded");

    // 2. Start long-running CLI and cancel it cleanly
    const longRes = await fetch(`${address}/local/workspaces/ws-1/cli-runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tool: "claudecode-cli",
        prompt: "SLEEP_FOR_CANCEL",
        writeHandoff: false,
      }),
    });
    assert.equal(longRes.status, 202);
    const longRun = ((await longRes.json()) as { run: { runId: string } }).run;

    // Wait briefly for child stdout then cancel
    await new Promise((r) => setTimeout(r, 150));
    const cancelRes = await fetch(
      `${address}/local/cli-runs/${encodeURIComponent(longRun.runId)}/cancel`,
      { method: "POST" },
    );
    assert.equal(cancelRes.status, 200);
    const cancelled = (await cancelRes.json()) as { run: { status: string } };
    assert.equal(cancelled.run.status, "cancelled");

    // 3. Verify open_workspace_tool action executor supports run_mode="managed"
    const actionOutcome = await executeSingleAction(
      { app, apiOrigin: backend.origin, home, load: () => readState(home) },
      {
        intent: "open_workspace_tool",
        title: "用 Claude Code 终端 后台托管运行 managed-demo",
        payload: {
          workspace_id: "ws-1",
          workspace_slug: "managed-demo",
          ide: "claudecode-cli",
          run_mode: "managed",
          write_handoff_brief: true,
          handoff_note: "核查验收项并汇报",
        },
        preview: {},
        previousResult: {},
      },
    );
    assert.equal(actionOutcome.status, "succeeded");
    assert.equal(actionOutcome.result?.run_mode, "managed");
    assert.ok(typeof actionOutcome.result?.run_id === "string" && actionOutcome.result.run_id);
    await app.close();
    assert.equal(defaultManagedCliRunner.isActive(longRun.runId), false);
    assert.equal(defaultManagedCliRunner.isActive(actionOutcome.result.run_id), false);
  } finally {
    await app.close();
    await backend.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("5 款 CLI Agent 的交互式免复制注入与托管非交互参数构造契约", () => {
  assert.deepEqual(buildInteractiveCliArgs("claudecode-cli", "hi"), ["hi"]);
  assert.deepEqual(buildInteractiveCliArgs("codex-cli", "hi"), ["hi"]);
  assert.deepEqual(buildInteractiveCliArgs("cursor-cli", "hi"), ["hi"]);
  assert.deepEqual(buildInteractiveCliArgs("grok-cli", "hi"), ["hi"]);
  assert.deepEqual(buildInteractiveCliArgs("opencode-cli", "hi"), ["run", "--interactive", "hi"]);

  assert.deepEqual(buildManagedCliInvocation("claudecode-cli", "claude", "task"), {
    command: "claude",
    args: [
      "-p",
      "task",
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-mode",
      "acceptEdits",
    ],
  });
  assert.deepEqual(
    buildManagedCliInvocation("claudecode-cli", "claude", "follow up", {
      permissionMode: "plan",
      resumeSessionId: "sess-123",
      addDirs: ["/tmp/repo-b"],
    }),
    {
      command: "claude",
      args: [
        "-p",
        "follow up",
        "--output-format",
        "stream-json",
        "--verbose",
        "--permission-mode",
        "plan",
        "--resume",
        "sess-123",
        "--add-dir",
        "/tmp/repo-b",
      ],
    },
  );
  assert.deepEqual(
    buildManagedCliInvocation("claudecode-cli", "claude", "auto task", {
      permissionMode: "auto",
    }),
    {
      command: "claude",
      args: [
        "-p",
        "auto task",
        "--output-format",
        "stream-json",
        "--verbose",
        "--permission-mode",
        "bypassPermissions",
      ],
    },
  );
  assert.deepEqual(buildManagedCliInvocation("cursor-cli", "cursor-agent", "task"), {
    command: "cursor-agent",
    args: ["--print", "--output-format", "stream-json", "--trust", "task"],
  });
  assert.deepEqual(
    buildManagedCliInvocation("cursor-cli", "cursor-agent", "review", {
      permissionMode: "plan",
      resumeSessionId: "chat-abc",
      addDirs: ["/tmp/repo-b"],
    }),
    {
      command: "cursor-agent",
      args: [
        "--print",
        "--output-format",
        "stream-json",
        "--trust",
        "--mode",
        "plan",
        "--resume",
        "chat-abc",
        "--add-dir",
        "/tmp/repo-b",
        "review",
      ],
    },
  );
  assert.deepEqual(
    buildManagedCliInvocation("cursor-cli", "cursor-agent", "fix", { permissionMode: "auto" }),
    {
      command: "cursor-agent",
      args: ["--print", "--output-format", "stream-json", "--trust", "--force", "fix"],
    },
  );
  assert.deepEqual(buildManagedCliInvocation("codex-cli", "codex", "task"), {
    command: "codex",
    args: ["exec", "task"],
  });
  assert.deepEqual(buildManagedCliInvocation("opencode-cli", "opencode", "task"), {
    command: "opencode",
    args: ["run", "task"],
  });
  assert.deepEqual(buildManagedCliInvocation("grok-cli", "grok", "task"), {
    command: "grok",
    args: ["-p", "task", "--output-format", "stream-json", "--permission-mode", "acceptEdits"],
  });
  assert.deepEqual(
    buildManagedCliInvocation("grok-cli", "grok", "analyze", {
      permissionMode: "plan",
      resumeSessionId: "grok-sess-1",
      addDirs: ["/tmp/repo-b"],
    }),
    {
      command: "grok",
      args: [
        "-p",
        "analyze",
        "--output-format",
        "stream-json",
        "--permission-mode",
        "plan",
        "--resume",
        "grok-sess-1",
        "--add-dir",
        "/tmp/repo-b",
      ],
    },
  );
});

test("Tier 1 结构化流式解析（Claude Code + Cursor CLI + Grok CLI）与跨轮多轮续聊 + 统一 Git Diff 验收闭环", async () => {
  // 0. Non-init system events carrying session_id must NOT spam session_init
  const nonInit = parseTier1StreamLine(
    "claudecode-cli",
    JSON.stringify({ type: "system", subtype: "hook_started", session_id: "sess-x" }),
    "/tmp/ws",
  );
  assert.equal(nonInit.structured, true);
  assert.equal(nonInit.events.length, 0);
  const grokInit = parseTier1StreamLine(
    "grok-cli",
    JSON.stringify({
      type: "system",
      subtype: "init",
      session_id: "grok-s1",
      model: "grok-4.7",
    }),
    "/tmp/ws",
  );
  assert.equal(grokInit.structured, true);
  assert.equal(grokInit.sessionId, "grok-s1");
  assert.equal(grokInit.model, "grok-4.7");
  assert.equal(grokInit.events[0]?.kind, "session_init");
  // 1. Unit check Cursor CLI stream-json parsing
  const curInit = parseTier1StreamLine(
    "cursor-cli",
    JSON.stringify({ type: "system", subtype: "init", session_id: "cur-sess-1", model: "gpt-5" }),
    "/tmp/ws",
  );
  assert.equal(curInit.structured, true);
  assert.equal(curInit.sessionId, "cur-sess-1");
  assert.equal(curInit.model, "gpt-5");
  const curTool = parseTier1StreamLine(
    "cursor-cli",
    JSON.stringify({
      type: "tool_call",
      subtype: "started",
      call_id: "tc-1",
      tool_call: { editToolCall: { args: { path: "/tmp/ws/src/index.ts" } } },
    }),
    "/tmp/ws",
  );
  assert.equal(curTool.events[0]?.kind, "tool_use");
  assert.equal(curTool.events[0]?.toolName, "Edit");
  assert.equal(curTool.events[0]?.filePath, "src/index.ts");

  // 2. End-to-end Tier 1 Claude Code run -> Git Diff Acceptance -> Turn 2 native --resume -> Tier 2 fallback
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-tier1-loop-"));
  const wsDir = path.join(home, "cw-tier1");
  const repoDir = path.join(wsDir, "app-repo");
  fs.mkdirSync(repoDir, { recursive: true });
  const wsFile = path.join(wsDir, "cw-tier1.code-workspace");
  fs.writeFileSync(wsFile, JSON.stringify({ folders: [{ path: "app-repo" }] }));

  // Initialize a real local git repository with an initial commit
  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd: repoDir,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    });
  git(["init", "-b", "main"]);
  fs.writeFileSync(
    path.join(repoDir, "calc.ts"),
    "export const add = (a: number, b: number) => a + b;\n",
  );
  fs.writeFileSync(path.join(repoDir, "pre-dirty.txt"), "initial\n");
  git(["add", "calc.ts", "pre-dirty.txt"]);
  git(["commit", "-m", "init"]);
  // Dirty a pre-existing file BEFORE any CLI run starts; untouched dirty files must not pollute totals
  fs.writeFileSync(path.join(repoDir, "pre-dirty.txt"), "dirty-before-run\n");

  // Fake Claude CLI that emits NDJSON stream-json events and edits/adds files in repoDir
  const fakeClaude = path.join(home, "fake-claude-stream.mjs");
  fs.writeFileSync(
    fakeClaude,
    `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const resumeIdx = args.indexOf("--resume");
const resumedId = resumeIdx >= 0 ? args[resumeIdx + 1] : "";
const sessionId = resumedId || "11111111-2222-3333-4444-555555555555";
const repoPath = path.join(process.cwd(), "app-repo");

const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
emit({ type: "system", subtype: "init", session_id: sessionId, model: "claude-sonnet-4-6" });
emit({
  type: "assistant",
  session_id: sessionId,
  message: {
    content: [
      { type: "thinking", thinking: "先检查 calc.ts 再补充边界处理" },
      { type: "tool_use", id: "tool-1", name: "Edit", input: { file_path: path.join(repoPath, "calc.ts") } }
    ]
  }
});

if (!resumedId) {
  fs.writeFileSync(
    path.join(repoPath, "calc.ts"),
    "export const add = (a: number, b: number) => Number(a) + Number(b);\\n",
  );
  fs.writeFileSync(
    path.join(repoPath, "calc.test.ts"),
    "import { add } from './calc';\\nconsole.assert(add(1, 2) === 3);\\n",
  );
  emit({
    type: "user",
    session_id: sessionId,
    message: { content: [{ type: "tool_result", tool_use_id: "tool-1", content: "ok", is_error: false }] }
  });
  emit({
    type: "result",
    subtype: "success",
    is_error: false,
    session_id: sessionId,
    result: "已完成 calc.ts 类型兜底并新增 calc.test.ts 单测",
    total_cost_usd: 0.0123,
    duration_ms: 420,
    num_turns: 1,
    usage: { input_tokens: 1200, output_tokens: 340 }
  });
} else {
  fs.appendFileSync(path.join(repoPath, "calc.ts"), "export const sub = (a: number, b: number) => a - b;\\n");
  emit({
    type: "result",
    subtype: "success",
    is_error: false,
    session_id: sessionId,
    result: "已基于原会话 " + resumedId + " 补充 sub 函数（args=" + JSON.stringify(args) + "）",
    usage: { input_tokens: 800, output_tokens: 180 }
  });
}
`,
    { mode: 0o755 },
  );

  // Fake Tier 2 OpenCode CLI
  const fakeOpenCode = path.join(home, "fake-opencode.mjs");
  fs.writeFileSync(
    fakeOpenCode,
    `#!/usr/bin/env node
console.log("OPENCODE_TIER2_OUTPUT=" + JSON.stringify(process.argv.slice(2)));
`,
    { mode: 0o755 },
  );

  const backend = await startHttpServer((req, _body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url === "/api/workspaces/ws-t1") {
      return json(200, {
        id: "ws-t1",
        slug: "tier1-demo",
        description: "Tier 1 托管验收",
        requirement_id: "req-t1",
        repositories: [{ repository_id: "repo-1", branch: "main", mode: "worktree", subpath: "" }],
      });
    }
    if (req.method === "GET" && url === "/api/repositories/repo-1") {
      return json(200, {
        id: "repo-1",
        alias: "app-repo",
        remote_url: "git@example.com:team/app-repo.git",
        subpath: "",
      });
    }
    if (req.method === "GET" && url === "/api/requirements/req-t1") {
      return json(200, {
        id: "req-t1",
        key: "#42001",
        title: "计算模块增强",
        content_md: "补齐 add 兜底与 sub",
        acceptance_items: [
          { content: "add 支持数值兜底", checked_at: null },
          { content: "新增单测文件", checked_at: "2026-12-13T00:00:00Z" },
        ],
      });
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  writeState(
    {
      root: home,
      git: "git",
      tools: { claude: fakeClaude, opencode: fakeOpenCode },
      repositoryPaths: {},
      mounts: {
        "ws-t1": {
          directory: wsDir,
          workspaceFile: wsFile,
          repositoryFolders: { "repo-1": "app-repo" },
        },
      },
    },
    home,
  );

  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });

  try {
    // Turn 1: Start Tier 1 Claude Code run
    const r1Res = await fetch(`${address}/local/workspaces/ws-t1/cli-runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tool: "claudecode-cli",
        prompt: "修复 calc.ts 并补单测",
        permissionMode: "edit",
        writeHandoff: true,
      }),
    });
    assert.equal(r1Res.status, 202);
    const r1Start = (await r1Res.json()) as {
      run: { runId: string; threadId: string; tier: string };
    };
    assert.equal(r1Start.run.tier, "tier1");

    const sse1 = await (
      await fetch(`${address}/local/cli-runs/${encodeURIComponent(r1Start.run.runId)}/stream`)
    ).text();
    assert.match(sse1, /event: cli_event/);
    assert.match(sse1, /"kind":"session_init"/);
    assert.match(sse1, /"kind":"tool_use"/);
    assert.match(sse1, /"kind":"result"/);

    const run1Res = await fetch(
      `${address}/local/cli-runs/${encodeURIComponent(r1Start.run.runId)}`,
    );
    const { run: run1 } = (await run1Res.json()) as {
      run: {
        runId: string;
        threadId: string;
        externalSessionId?: string;
        model?: string;
        finalSummary?: string;
        usage?: { inputTokens?: number; outputTokens?: number; costUsd?: number };
        events: Array<{ kind: string; filePath?: string }>;
        acceptance?: {
          hasChanges: boolean;
          totals: {
            changedRepos: number;
            changedFiles: number;
            insertions: number;
            deletions: number;
          };
          repos: Array<{
            alias: string;
            files: Array<{ path: string; status: string; patch?: string }>;
          }>;
          requirement?: {
            key?: string;
            acceptanceItems: Array<{ content: string; checked: boolean }>;
          };
        };
      };
    };

    assert.equal(run1.externalSessionId, "11111111-2222-3333-4444-555555555555");
    assert.equal(run1.model, "claude-sonnet-4-6");
    assert.match(run1.finalSummary || "", /已完成 calc\.ts/);
    assert.equal(run1.usage?.inputTokens, 1200);
    assert.equal(run1.usage?.outputTokens, 340);
    assert.ok(
      run1.events.some((ev) => ev.kind === "tool_use" && ev.filePath === "app-repo/calc.ts"),
    );

    // Verify unified Git Diff acceptance snapshot excludes untouched pre-dirty.txt
    assert.ok(run1.acceptance, "应自动生成统一 Git Diff 验收报告");
    assert.equal(run1.acceptance.hasChanges, true);
    assert.equal(run1.acceptance.totals.changedRepos, 1);
    assert.equal(run1.acceptance.totals.changedFiles, 2);
    assert.equal(
      (run1.acceptance.totals as { untouchedPreexistingFiles?: number }).untouchedPreexistingFiles,
      1,
    );
    assert.ok(run1.acceptance.totals.insertions >= 3);
    const repoRep = run1.acceptance.repos[0];
    assert.equal(repoRep?.alias, "app-repo");
    assert.equal(
      repoRep?.files.some((f) => f.path === "pre-dirty.txt"),
      false,
    );
    const calcFile = repoRep?.files.find((f) => f.path === "calc.ts");
    const testFile = repoRep?.files.find((f) => f.path === "calc.test.ts");
    assert.equal(calcFile?.status, "M");
    assert.match(calcFile?.patch || "", /Number\(a\) \+ Number\(b\)/);
    assert.equal(testFile?.status, "??");
    assert.match(testFile?.patch || "", /\+import \{ add \}/);
    assert.equal(run1.acceptance.requirement?.key, "#42001");
    assert.equal(run1.acceptance.requirement?.acceptanceItems.length, 2);

    // Turn 2: Native multi-turn resume using resumeRunId
    const r2Res = await fetch(`${address}/local/workspaces/ws-t1/cli-runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tool: "claudecode-cli",
        prompt: "再补充 sub 减法函数",
        resumeRunId: run1.runId,
      }),
    });
    assert.equal(r2Res.status, 202);
    const r2Start = (await r2Res.json()) as {
      run: { runId: string; threadId: string; turnIndex: number; resumeMode: string };
    };
    assert.equal(r2Start.run.threadId, run1.threadId);
    assert.equal(r2Start.run.turnIndex, 2);
    assert.equal(r2Start.run.resumeMode, "native");

    await (
      await fetch(`${address}/local/cli-runs/${encodeURIComponent(r2Start.run.runId)}/stream`)
    ).text();

    const threadRes = await fetch(
      `${address}/local/cli-runs/${encodeURIComponent(run1.runId)}/thread`,
    );
    assert.equal(threadRes.status, 200);
    const threadJson = (await threadRes.json()) as {
      threadId: string;
      items: Array<{
        runId: string;
        turnIndex: number;
        finalSummary?: string;
        resumedFromSessionId?: string;
      }>;
    };
    assert.equal(threadJson.items.length, 2);
    assert.equal(threadJson.items[1]?.turnIndex, 2);
    assert.equal(threadJson.items[1]?.resumedFromSessionId, "11111111-2222-3333-4444-555555555555");
    assert.match(threadJson.items[1]?.finalSummary || "", /--resume/);

    // Turn 3: Tier 2 tool follow-up transparently marks fallback_handoff
    const r3Res = await fetch(`${address}/local/workspaces/ws-t1/cli-runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tool: "opencode-cli",
        prompt: "做一轮复核",
        resumeRunId: r2Start.run.runId,
      }),
    });
    assert.equal(r3Res.status, 202);
    const r3Start = (await r3Res.json()) as {
      run: { runId: string; tier: string; resumeMode: string; resumeFallbackReason?: string };
    };
    assert.equal(r3Start.run.tier, "tier2");
    assert.equal(r3Start.run.resumeMode, "fallback_handoff");
    assert.ok(r3Start.run.resumeFallbackReason);
    await (
      await fetch(`${address}/local/cli-runs/${encodeURIComponent(r3Start.run.runId)}/stream`)
    ).text();

    // GUI launch returns guiPrompt without crashing when clipboard is disabled in test env
    const prevClip = process.env.CWM_DISABLE_CLIPBOARD;
    process.env.CWM_DISABLE_CLIPBOARD = "1";
    try {
      const fakeGrokGui = path.join(home, "fake-grok-gui.mjs");
      fs.writeFileSync(fakeGrokGui, "#!/usr/bin/env node\nprocess.exit(0);\n", { mode: 0o755 });
      writeState(
        {
          ...readState(home),
          tools: { ...readState(home).tools, grokBuild: fakeGrokGui },
        },
        home,
      );
      const guiRes = await fetch(`${address}/local/tools/launch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspaceId: "ws-t1",
          ide: "grok-build",
          writeHandoff: true,
          handoffNote: "梳理 00 同步到 000 方案",
        }),
      });
      assert.equal(guiRes.status, 202);
      const guiJson = (await guiRes.json()) as {
        opened: boolean;
        guiPrompt?: string;
        briefPath?: string;
        prefilledGuiPrompt?: boolean;
      };
      assert.equal(guiJson.opened, true);
      assert.equal(guiJson.prefilledGuiPrompt, undefined);
      assert.ok(guiJson.briefPath && fs.existsSync(guiJson.briefPath));
      assert.match(guiJson.guiPrompt || "", /梳理 00 同步到 000 方案/);

      // Unknown runId on handoff-gui returns 404 cleanly
      const missingHandoff = await fetch(`${address}/local/cli-runs/non-existent/handoff-gui`, {
        method: "POST",
      });
      assert.equal(missingHandoff.status, 404);
    } finally {
      if (prevClip === undefined) delete process.env.CWM_DISABLE_CLIPBOARD;
      else process.env.CWM_DISABLE_CLIPBOARD = prevClip;
    }
  } finally {
    await app.close();
    await backend.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("GUI 剪贴板跨平台命令与按精确会话 UUID 恢复 Cursor 会话契约", () => {
  assert.deepEqual(clipboardInvocation("darwin"), { command: "/usr/bin/pbcopy", args: [] });
  const winClip = clipboardInvocation("win32");
  assert.equal(winClip?.command, "powershell.exe");
  assert.ok(winClip?.args.includes("-EncodedCommand"));

  // 仅按精确会话 ID 恢复已有会话时保留 Cursor agent Deeplink，不再对新打开目录触发 prompt 预填
  const resumeTarget = agentSessionTarget({
    id: "cursor-session-123",
    tool: "cursor",
    title: "续聊任务",
    cwd: "/work/cw-requirement-d-009",
    updatedAt: "2026-12-14T02:00:00.000Z",
    status: "completed",
  });
  assert.equal(resumeTarget, "cursor://anysphere.cursor-deeplink/agent?id=cursor-session-123");
});
