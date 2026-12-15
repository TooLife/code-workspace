import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  analyzeRepositoryConflicts,
  HANDOFF_BRIEF_FILENAME,
  listAgentSessionDigests,
  resolveAiSettingsForRole,
} from "../../client/runtime/index.ts";
import { buildClient } from "../../client/server.ts";
import { readState, writeState } from "../../client/state.ts";

async function startHttpServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
) {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => handler(req, Buffer.concat(chunks).toString("utf8"), res));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server failed");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function git(cwd: string, args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Tester",
      GIT_AUTHOR_EMAIL: "tester@example.com",
      GIT_COMMITTER_NAME: "Tester",
      GIT_COMMITTER_EMAIL: "tester@example.com",
    },
  });
}

test("本机 MCP Client 支持 stdio 与 Streamable HTTP、脱敏敏感凭证、只读直调与写操作确认卡片", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-mcp-e2e-"));
  const stdioScript = path.join(home, "mock-mcp-stdio.mjs");
  fs.writeFileSync(
    stdioScript,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.id === undefined) return;
  if (req.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2025-03-26", serverInfo: { name: "mock-stdio", version: "1.0.0" }, capabilities: { tools: {} } } }) + "\\n");
    return;
  }
  if (req.method === "tools/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { tools: [
      { name: "get_ticket", description: "读取需求工单", inputSchema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] }, annotations: { readOnlyHint: true } }
    ] } }) + "\\n");
    return;
  }
  if (req.method === "tools/call") {
    const key = req.params?.arguments?.key || "";
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { content: [{ type: "text", text: "TICKET:" + key + ":READY" }] } }) + "\\n");
  }
});
`,
    "utf8",
  );

  const httpWriteCalls: Array<{ name: string; arguments: Record<string, unknown>; auth: string }> =
    [];
  const mcpHttp = await startHttpServer((req, body, res) => {
    const rpc = JSON.parse(body || "{}") as {
      id?: number;
      method?: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };
    if (rpc.id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "sess-http-1" });
    if (rpc.method === "initialize") {
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            protocolVersion: "2025-03-26",
            serverInfo: { name: "mock-http-mcp", version: "1.0.0" },
            capabilities: { tools: {} },
          },
        }),
      );
      return;
    }
    if (rpc.method === "tools/list") {
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            tools: [
              {
                name: "create_ticket",
                description: "创建外部工单（写操作）",
                inputSchema: {
                  type: "object",
                  properties: { title: { type: "string" } },
                  required: ["title"],
                },
                annotations: { readOnlyHint: false, destructiveHint: false },
              },
            ],
          },
        }),
      );
      return;
    }
    if (rpc.method === "tools/call") {
      httpWriteCalls.push({
        name: String(rpc.params?.name || ""),
        arguments: rpc.params?.arguments || {},
        auth: String(req.headers.authorization || ""),
      });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            content: [{ type: "text", text: `CREATED:${rpc.params?.arguments?.title || ""}` }],
          },
        }),
      );
    }
  });

  let savedCard: Record<string, unknown> | null = null;
  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url === "/api/chats/s-mcp") {
      return json(200, { id: "s-mcp", title: "MCP 联调", messages: [] });
    }
    if (req.method === "POST" && url === "/api/chats/s-mcp/messages") {
      const parsed = JSON.parse(body) as {
        role: string;
        action_cards?: Array<Record<string, unknown>>;
      };
      if (parsed.role === "assistant" && parsed.action_cards?.[0]) {
        savedCard = {
          id: "card-mcp-1",
          session_id: "s-mcp",
          message_id: "m-mcp-2",
          status: "pending",
          result: {},
          error_message: "",
          ...parsed.action_cards[0],
        };
      }
      return json(201, {
        id: parsed.role === "user" ? "m-mcp-1" : "m-mcp-2",
        ...parsed,
        action_cards: savedCard ? [savedCard] : [],
      });
    }
    if (req.method === "GET" && url === "/api/chats/actions/card-mcp-1") {
      return json(200, savedCard);
    }
    if (req.method === "PATCH" && url === "/api/chats/actions/card-mcp-1") {
      savedCard = { ...(savedCard || {}), ...(JSON.parse(body) as Record<string, unknown>) };
      return json(200, savedCard);
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  let llmRound = 0;
  let observedToolOutputs: string[] = [];
  const llm = await startHttpServer((_req, body, res) => {
    llmRound += 1;
    const reqObj = JSON.parse(body) as {
      messages?: Array<{ role: string; content: string }>;
    };
    if (llmRound === 1) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: "",
                tool_calls: [
                  {
                    id: "tc-1",
                    type: "function",
                    function: {
                      name: "mcp__demo-stdio__get_ticket",
                      arguments: JSON.stringify({ key: "JIRA-88" }),
                    },
                  },
                  {
                    id: "tc-2",
                    type: "function",
                    function: {
                      name: "mcp__demo-http__create_ticket",
                      arguments: JSON.stringify({ title: "补齐库存监控" }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 300, completion_tokens: 40 },
        }),
      );
      return;
    }
    observedToolOutputs = (reqObj.messages ?? [])
      .filter((m) => m.role === "tool")
      .map((m) => m.content);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              content: "已查到工单 JIRA-88 就绪，并生成了创建外部工单的确认卡片。",
            },
          },
        ],
        usage: { prompt_tokens: 420, completion_tokens: 30 },
      }),
    );
  });

  writeState(
    {
      root: home,
      git: "git",
      tools: {},
      repositoryPaths: {},
      mounts: {},
      ai: { baseUrl: llm.origin, model: "gpt-4.1", apiKey: "sk-primary" },
    },
    home,
  );
  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });

  try {
    const putStdio = await fetch(`${address}/local/mcp/servers/demo-stdio`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "本地 Stdio MCP",
        enabled: true,
        transport: "stdio",
        command: process.execPath,
        args: [stdioScript],
        env: { API_TOKEN: "secret-stdio-token" },
      }),
    });
    assert.equal(putStdio.status, 200);

    const putHttp = await fetch(`${address}/local/mcp/servers/demo-http`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "远程 HTTP MCP",
        enabled: true,
        transport: "http",
        url: mcpHttp.origin,
        headers: { Authorization: "Bearer secret-http-token" },
      }),
    });
    assert.equal(putHttp.status, 200);

    // Secrets must be redacted in public listing
    const listRes = await fetch(`${address}/local/mcp/servers`);
    const listJson = (await listRes.json()) as {
      items: Array<{
        id: string;
        env?: Record<string, string>;
        headers?: Record<string, string>;
        secretEnvKeys?: string[];
        secretHeaderKeys?: string[];
      }>;
    };
    const stdioPub = listJson.items.find((s) => s.id === "demo-stdio");
    const httpPub = listJson.items.find((s) => s.id === "demo-http");
    assert.equal(stdioPub?.env?.API_TOKEN, "");
    assert.deepEqual(stdioPub?.secretEnvKeys, ["API_TOKEN"]);
    assert.equal(httpPub?.headers?.Authorization, "");
    assert.deepEqual(httpPub?.secretHeaderKeys, ["Authorization"]);

    // Test both MCP connections
    const testStdio = await (
      await fetch(`${address}/local/mcp/servers/demo-stdio/test`, { method: "POST" })
    ).json();
    assert.equal((testStdio as { ok: boolean; toolCount: number }).ok, true);
    assert.equal((testStdio as { toolCount: number }).toolCount, 1);

    const testHttp = await (
      await fetch(`${address}/local/mcp/servers/demo-http/test`, { method: "POST" })
    ).json();
    assert.equal((testHttp as { ok: boolean; toolCount: number }).ok, true);

    // Context Usage must surface live MCP tools
    const meta = (await (
      await fetch(`${address}/local/agent/context-meta?sessionId=s-mcp`)
    ).json()) as { mcp_tools: { count: number; items: Array<{ name: string }> } };
    assert.equal(meta.mcp_tools.count, 2);
    assert.ok(meta.mcp_tools.items.some((t) => t.name === "mcp__demo-stdio__get_ticket"));

    // Run chat turn: read-only MCP executes directly, mutating MCP interrupts via StateGraph Checkpointer
    const turnRes = await fetch(`${address}/local/agent/sessions/s-mcp/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "查 JIRA-88 并建工单" }),
    });
    assert.equal(turnRes.status, 200);
    const sse = await turnRes.text();
    assert.match(sse, /TICKET:JIRA-88:READY/);
    assert.match(sse, /call_mcp_tool/);
    assert.equal(httpWriteCalls.length, 0, "写操作 MCP 工具未经人工确认不得提前执行");
    assert.equal(
      observedToolOutputs.length,
      0,
      "触发 HITL 中断时不得在审批前伪造结果继续下一轮 LLM",
    );

    // Confirm and execute the MCP write ActionCard
    const execRes = await fetch(`${address}/local/agent/actions/card-mcp-1/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(execRes.status, 200);
    const execCard = (await execRes.json()) as {
      status: string;
      result: { text?: string };
      preview?: { checkpoint_thread_id?: string };
    };
    assert.equal(execCard.status, "succeeded");
    assert.equal(execCard.result.text, "CREATED:补齐库存监控");
    assert.equal(httpWriteCalls.length, 1);
    assert.equal(httpWriteCalls[0]?.auth, "Bearer secret-http-token");

    // Resume from persisted Checkpointer -> LLM receives both prior read-only and newly approved write results
    const threadId = String(execCard.preview?.checkpoint_thread_id || "");
    assert.ok(threadId.length > 0, "call_mcp_tool 确认卡片应绑定 checkpoint_thread_id");
    const resumeRes = await fetch(`${address}/local/agent/sessions/s-mcp/resume`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ threadId, cardId: "card-mcp-1" }),
    });
    assert.equal(resumeRes.status, 200);
    const resumeSse = await resumeRes.text();
    assert.match(resumeSse, /已查到工单 JIRA-88 就绪/);
    assert.ok(observedToolOutputs.some((t) => t.includes("TICKET:JIRA-88:READY")));
    assert.ok(observedToolOutputs.some((t) => t.includes("CREATED:补齐库存监控")));
  } finally {
    await app.close();
    await backend.close();
    await llm.close();
    await mcpHttp.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("多模型分级路由 + 会话自动 Compaction 与手动 /compact 联动验证", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-route-compact-"));
  const primaryHits: string[] = [];
  const compactHits: string[] = [];
  const persistedPatches: Array<Record<string, unknown>> = [];

  const primaryLlm = await startHttpServer((_req, body, res) => {
    const parsed = JSON.parse(body) as {
      model?: string;
      messages?: Array<{ role: string; content: string }>;
    };
    primaryHits.push(parsed.model || "");
    const sys = parsed.messages?.find((m) => m.role === "system")?.content || "";
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              content: sys.includes("早期会话压缩记忆")
                ? "已读到早期压缩记忆并继续推进。"
                : "主模型正常回复。",
            },
          },
        ],
        usage: { prompt_tokens: 500, completion_tokens: 25 },
      }),
    );
  });

  const compactLlm = await startHttpServer((_req, body, res) => {
    const parsed = JSON.parse(body) as { model?: string };
    compactHits.push(parsed.model || "");
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              content:
                "### 核心实体与上下文\n- 需求 `#39001` 订单限流\n### 已完成决策与操作\n- 已确认限流阈值 200 QPS",
            },
          },
        ],
        usage: { prompt_tokens: 240, completion_tokens: 45 },
      }),
    );
  });

  // Seed 20 historical messages to trigger automatic compaction (> 16 window + >= 2 overflow)
  const sessionState: {
    id: string;
    title: string;
    summary_md: string;
    summary_upto_seq: number;
    messages: Array<{ id: string; seq: number; role: "user" | "assistant"; content_md: string }>;
  } = {
    id: "s-compact",
    title: "长会话压缩",
    summary_md: "",
    summary_upto_seq: 0,
    messages: Array.from({ length: 20 }, (_, i) => ({
      id: `m-${i + 1}`,
      seq: i + 1,
      role: i % 2 === 0 ? "user" : "assistant",
      content_md: `第 ${i + 1} 条讨论：围绕需求 #39001 订单限流阈值 200 QPS 与仓库 supply-order-ms`,
    })),
  };

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url === "/api/chats/s-compact") {
      return json(200, sessionState);
    }
    if (req.method === "PATCH" && url === "/api/chats/s-compact") {
      const patch = JSON.parse(body) as Record<string, unknown>;
      persistedPatches.push(patch);
      if (typeof patch.summary_md === "string") sessionState.summary_md = patch.summary_md;
      if (typeof patch.summary_upto_seq === "number") {
        sessionState.summary_upto_seq = patch.summary_upto_seq;
      }
      return json(200, { ...sessionState, compacted_at: new Date().toISOString() });
    }
    if (req.method === "POST" && url === "/api/chats/s-compact/messages") {
      const parsed = JSON.parse(body) as { role: "user" | "assistant"; content_md: string };
      const msg = {
        id: `m-${sessionState.messages.length + 1}`,
        seq: sessionState.messages.length + 1,
        role: parsed.role,
        content_md: parsed.content_md,
      };
      sessionState.messages.push(msg);
      return json(201, { ...msg, action_cards: [] });
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  writeState(
    {
      root: home,
      git: "git",
      tools: {},
      repositoryPaths: {},
      mounts: {},
      ai: { baseUrl: primaryLlm.origin, model: "primary-pro", apiKey: "sk-main" },
      aiProfiles: [
        {
          id: "compact-mini",
          name: "高速压缩模型",
          baseUrl: compactLlm.origin,
          model: "mini-fast",
          apiKey: "sk-mini",
        },
      ],
      aiRouting: { compact: "compact-mini" },
    },
    home,
  );

  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });

  try {
    // context-meta exposes routed_models accurately without leaking apiKeys
    const meta = (await (
      await fetch(`${address}/local/agent/context-meta?sessionId=s-compact`)
    ).json()) as {
      model: string;
      routed_models: Record<string, { model: string; profile_id: string }>;
    };
    assert.equal(meta.model, "primary-pro");
    assert.equal(meta.routed_models.compact.model, "mini-fast");
    assert.equal(meta.routed_models.compact.profile_id, "compact-mini");

    // Sending a normal turn with 20 uncompacted messages auto-triggers compaction on compact-mini
    const turnRes = await fetch(`${address}/local/agent/sessions/s-compact/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "继续推进刚才的限流方案" }),
    });
    assert.equal(turnRes.status, 200);
    const sse = await turnRes.text();
    assert.match(sse, /event: compaction/);
    assert.match(sse, /已读到早期压缩记忆并继续推进/);
    assert.deepEqual(compactHits, ["mini-fast"]);
    assert.deepEqual(primaryHits, ["primary-pro"]);
    assert.equal(persistedPatches.length, 1);
    assert.equal(sessionState.summary_upto_seq, 12);
    assert.match(sessionState.summary_md, /#39001/);

    // Manual POST /local/agent/sessions/:id/compact also routes through compact-mini
    const manualRes = await fetch(`${address}/local/agent/sessions/s-compact/compact`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(manualRes.status, 200);
    const manualBody = (await manualRes.json()) as { compacted: boolean; model: string };
    assert.equal(manualBody.compacted, true);
    assert.equal(manualBody.model, "mini-fast");
  } finally {
    await app.close();
    await backend.close();
    await primaryLlm.close();
    await compactLlm.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("外部 Coding Agent 会话摘要解析与 Workspace 上下文交接简报 .cwm-handoff.md 生成", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-handoff-e2e-"));
  const wsDir = path.join(home, "cw-req-36001");
  fs.mkdirSync(wsDir, { recursive: true });
  const wsFile = path.join(wsDir, "req-36001.code-workspace");
  fs.writeFileSync(wsFile, JSON.stringify({ folders: [] }), "utf8");

  // Create fake Claude Code transcript under a temp user home
  const fakeUserHome = path.join(home, "fake-user-home");
  const slug = path.resolve(wsDir).replace(/[^A-Za-z0-9]/g, "-");
  const claudeDir = path.join(fakeUserHome, ".claude", "projects", slug);
  fs.mkdirSync(claudeDir, { recursive: true });
  const sessionUuid = "11111111-2222-3333-4444-555555555555";
  fs.writeFileSync(
    path.join(claudeDir, `${sessionUuid}.jsonl`),
    [
      JSON.stringify({
        type: "user",
        cwd: wsDir,
        sessionId: sessionUuid,
        message: { role: "user", content: "实现价格计算并发锁保护" },
      }),
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              name: "Edit",
              input: { file_path: path.join(wsDir, "price-ms/src/PriceService.java") },
            },
            {
              type: "text",
              text: "已完成 PriceService 分布式锁改造并补充了并发单测，待核对验收项 2。",
            },
          ],
        },
      }),
    ].join("\n"),
    "utf8",
  );

  const digests = listAgentSessionDigests(fakeUserHome, {
    containerDir: wsDir,
    workspaceFile: wsFile,
    mountPaths: [wsDir],
  });
  assert.equal(digests.length, 1);
  assert.equal(digests[0]?.tool, "claude");
  assert.match(digests[0]?.latestAssistantSummary || "", /PriceService 分布式锁改造/);
  assert.ok(digests[0]?.touchedFiles.includes("price-ms/src/PriceService.java"));

  // Test POST /local/workspaces/:id/handoff-brief
  const backend = await startHttpServer((req, _body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (url === "/api/workspaces/ws-36") {
      return json(200, {
        id: "ws-36",
        slug: "req-36001",
        description: "价格并发锁改造",
        requirement_id: "req-36",
        repositories: [{ repository_id: "repo-price", branch: "feat/36001", mode: "worktree" }],
      });
    }
    if (url === "/api/requirements/req-36") {
      return json(200, {
        id: "req-36",
        key: "#36001",
        title: "价格并发锁改造",
        content_md: "高并发改价需要加分布式锁并记录审计日志。",
        acceptance_items: [
          { content: "改价接口并发不串写", checked_at: "2026-12-12T10:00:00Z" },
          { content: "锁超时返回清晰错误提示", checked_at: null },
        ],
      });
    }
    if (url === "/api/repositories/repo-price") {
      return json(200, {
        id: "repo-price",
        alias: "price-ms",
        commit_compare_branch: "production",
        ai_summary_json: JSON.stringify({
          domain: "价格中心",
          role: "service",
          summary: "负责商品报价与批量改价",
          techStack: { items: ["Java", "Spring Boot"] },
          matchHints: { strong: ["改价", "PriceService"], weak: [] },
        }),
      });
    }
    if (url.startsWith("/api/releases")) {
      return json(200, {
        items: [
          { id: "rel-36", name: "V2.1.0", release_date: "2026-12-20", requirement_ids: ["req-36"] },
        ],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  writeState(
    {
      root: home,
      git: "git",
      tools: {},
      repositoryPaths: {},
      mounts: { "ws-36": { directory: wsDir, workspaceFile: wsFile } },
    },
    home,
  );
  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });

  try {
    const res = await fetch(`${address}/local/workspaces/ws-36/handoff-brief`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ note: "请重点检查分布式锁续期逻辑" }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { path: string; filename: string; markdown: string };
    assert.equal(body.filename, HANDOFF_BRIEF_FILENAME);
    assert.equal(fs.existsSync(body.path), true);
    assert.match(body.markdown, /#36001/);
    assert.match(body.markdown, /价格中心/);
    assert.match(body.markdown, /\[x\] 改价接口并发不串写/);
    assert.match(body.markdown, /\[ \] 锁超时返回清晰错误提示/);
    assert.match(body.markdown, /重点检查分布式锁续期逻辑/);
  } finally {
    await app.close();
    await backend.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("/conflict-check 基于真实 Git merge-tree 检出跨分支合并冲突，/impact-analysis 生成 Workspace 确认卡片，声明式自定义 Isolated Skill 正常执行", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-skills-v2-"));
  const repoDir = path.join(home, "order-ms");
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "sql"), { recursive: true });
  git(repoDir, ["init", "-b", "production"]);
  fs.writeFileSync(
    path.join(repoDir, "src", "OrderService.java"),
    "public class OrderService {\n  int limit() { return 100; }\n}\n",
  );
  fs.writeFileSync(
    path.join(repoDir, "sql", "V1__init.sql"),
    "CREATE TABLE t_order (id BIGINT);\n",
  );
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-m", "init production"]);

  // Branch A modifies OrderService.java line 2 and adds SQL
  git(repoDir, ["checkout", "-b", "feat/req-a"]);
  fs.writeFileSync(
    path.join(repoDir, "src", "OrderService.java"),
    "public class OrderService {\n  int limit() { return 200; }\n}\n",
  );
  fs.writeFileSync(
    path.join(repoDir, "sql", "V2__req_a.sql"),
    "ALTER TABLE t_order ADD COLUMN tag VARCHAR(32);\n",
  );
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-m", "feat req-a"]);

  // Branch B modifies the exact same line in OrderService.java -> real Git conflict!
  git(repoDir, ["checkout", "production"]);
  git(repoDir, ["checkout", "-b", "feat/req-b"]);
  fs.writeFileSync(
    path.join(repoDir, "src", "OrderService.java"),
    "public class OrderService {\n  int limit() { return 500; }\n}\n",
  );
  fs.writeFileSync(
    path.join(repoDir, "sql", "V2__req_b.sql"),
    "ALTER TABLE t_order ADD COLUMN level INT;\n",
  );
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-m", "feat req-b"]);
  git(repoDir, ["checkout", "production"]);

  // 1. Direct runtime unit check of analyzeRepositoryConflicts
  const directConflict = await analyzeRepositoryConflicts({
    repositoryId: "repo-order",
    alias: "order-ms",
    repoDir,
    compareBranch: "production",
    branches: [
      {
        branch: "feat/req-a",
        requirements: [{ id: "r1", key: "#101", title: "需求A" }],
        workspaceSlugs: ["ws-a"],
      },
      {
        branch: "feat/req-b",
        requirements: [{ id: "r2", key: "#102", title: "需求B" }],
        workspaceSlugs: ["ws-b"],
      },
    ],
  });
  assert.equal(directConflict.status, "CONFLICT");
  assert.equal(directConflict.overlaps[0]?.path, "src/OrderService.java");
  assert.equal(directConflict.pairChecks[0]?.status, "git_conflict");
  assert.ok(directConflict.pairChecks[0]?.conflictingFiles.includes("src/OrderService.java"));
  assert.equal(directConflict.scriptOverlaps.length, 2);

  // 2. End-to-end client test for /conflict-check, /impact-analysis, and declarative custom isolated skill
  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (url.startsWith("/api/releases")) {
      return json(200, {
        items: [
          {
            id: "rel-9",
            name: "V3.0.0",
            release_date: "2026-12-28",
            archived_at: null,
            requirement_ids: ["r1", "r2"],
          },
        ],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
    if (url.startsWith("/api/requirements")) {
      return json(200, {
        items: [
          {
            id: "r1",
            key: "#101",
            title: "订单限流改造",
            content_md: "调整 OrderService limit 上限",
            acceptance_items: [{ content: "limit 可配置" }],
          },
          {
            id: "r2",
            key: "#102",
            title: "订单分级策略",
            content_md: "增加分级字段",
            acceptance_items: [],
          },
          {
            id: "r3",
            key: "#103",
            title: "订单超时自动关单",
            content_md: "在 OrderService 中增加超时关单能力",
            acceptance_items: [{ content: "超时 30 分钟自动关闭" }],
          },
        ],
        total: 3,
        page: 1,
        page_size: 100,
      });
    }
    if (url.startsWith("/api/workspaces")) {
      return json(200, {
        items: [
          {
            id: "ws-a",
            slug: "ws-a",
            requirement_id: "r1",
            archived_at: null,
            repositories: [{ repository_id: "repo-order", branch: "feat/req-a" }],
          },
          {
            id: "ws-b",
            slug: "ws-b",
            requirement_id: "r2",
            archived_at: null,
            repositories: [{ repository_id: "repo-order", branch: "feat/req-b" }],
          },
        ],
        total: 2,
        page: 1,
        page_size: 100,
      });
    }
    if (url.startsWith("/api/repositories")) {
      return json(200, {
        items: [
          {
            id: "repo-order",
            alias: "order-ms",
            remote_url: "https://example.test/order-ms.git",
            commit_compare_branch: "production",
            ai_summary_json: JSON.stringify({
              domain: "订单中心",
              role: "service",
              summary: "订单创建与限流",
              matchHints: { strong: ["OrderService", "订单"], weak: [] },
            }),
          },
        ],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
    if (url.startsWith("/api/repository-groups")) {
      return json(200, { items: [] });
    }
    if (req.method === "GET" && url.startsWith("/api/chats/")) {
      return json(200, { id: url.split("/").pop(), title: "技能测试", messages: [] });
    }
    if (req.method === "POST" && url.includes("/messages")) {
      return json(201, { id: "m-x", ...JSON.parse(body), action_cards: [] });
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  let callCount = 0;
  const llm = await startHttpServer((_req, body, res) => {
    callCount += 1;
    const reqObj = JSON.parse(body) as {
      messages?: Array<{ role: string; content: string }>;
    };
    const sys = reqObj.messages?.find((m) => m.role === "system")?.content || "";
    const hasToolReply = (reqObj.messages ?? []).some((m) => m.role === "tool");

    res.writeHead(200, { "Content-Type": "application/json" });
    if (sys.includes("冲突预警专家")) {
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  "## 冲突风险总评\n- `order-ms` 的 `feat/req-a` 与 `feat/req-b` 在 `src/OrderService.java` 存在真实合并冲突，建议先合 `feat/req-a` 再由 `feat/req-b` rebase。",
              },
            },
          ],
          usage: { prompt_tokens: 260, completion_tokens: 60 },
        }),
      );
      return;
    }

    if (!hasToolReply && (sys.includes("影响面分析") || sys.includes("自定义 SQL 审计"))) {
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: "",
                tool_calls: [
                  {
                    id: `tc-${callCount}`,
                    type: "function",
                    function: {
                      name: "read_code_slice",
                      arguments: JSON.stringify({
                        repo: "order-ms",
                        path: "src/OrderService.java",
                        start_line: 1,
                        end_line: 10,
                      }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 280, completion_tokens: 30 },
        }),
      );
      return;
    }

    if (sys.includes("影响面分析")) {
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  "## 1. 建议涉及仓库与角色\n- `order-ms`（订单服务）\n## 2. 核心代码入口\n- `order-ms:src/OrderService.java:L1-L3`\n<!-- impacted-repos: order-ms -->",
              },
            },
          ],
          usage: { prompt_tokens: 340, completion_tokens: 70 },
        }),
      );
      return;
    }

    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              content:
                "自定义 SQL 审计结论：已核查 `order-ms:src/OrderService.java:L1-L3`，无违规 DDL。",
            },
          },
        ],
        usage: { prompt_tokens: 200, completion_tokens: 40 },
      }),
    );
  });

  writeState(
    {
      root: home,
      git: "git",
      tools: {},
      repositoryPaths: { "repo-order": repoDir },
      mounts: {},
      ai: { baseUrl: llm.origin, model: "gpt-4.1", apiKey: "sk-test" },
    },
    home,
  );
  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });

  try {
    // A. /conflict-check skill
    const ccRes = await fetch(`${address}/local/agent/sessions/s-cc/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "/conflict-check @V3.0.0",
        mentions: [{ type: "release", id: "rel-9", label: "V3.0.0" }],
        skill: { id: "conflict-check" },
      }),
    });
    assert.equal(ccRes.status, 200);
    const ccSse = await ccRes.text();
    assert.match(ccSse, /CONFLICT（冲突）/);
    assert.match(ccSse, /OrderService\.java/);

    // B. /impact-analysis skill -> generates create_workspace ActionCard for unlinked requirement #103
    const iaRes = await fetch(`${address}/local/agent/sessions/s-ia/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "/impact-analysis @#103",
        mentions: [{ type: "requirement", id: "r3", label: "#103" }],
        skill: { id: "impact-analysis" },
      }),
    });
    assert.equal(iaRes.status, 200);
    const iaSse = await iaRes.text();
    assert.match(iaSse, /event: action_card/);
    assert.match(iaSse, /create_workspace/);
    assert.match(iaSse, /repo-order/);
    assert.match(iaSse, /坐标核验通过 1\/1/);

    // C. Declarative custom isolated skill CRUD + execution
    const badPut = await fetch(`${address}/local/skills/bad-tool-skill`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "非法工具技能",
        description: "包含不允许的工具",
        mode: "isolated",
        tools: ["rm_rf_everything"],
        prompt: "测试",
      }),
    });
    assert.equal(badPut.status, 400);

    const putCustom = await fetch(`${address}/local/skills/custom-sql-audit`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "自定义 SQL 审计",
        description: "声明式隔离执行代码与 SQL 规范核查",
        mode: "isolated",
        longRunning: false,
        targetEntity: "repository",
        tools: ["search_code", "read_code_slice"],
        budget: { maxRounds: 8 },
        prompt: "你是自定义 SQL 审计专家，请读取源码并输出结论。",
      }),
    });
    assert.equal(putCustom.status, 200);

    const skillsRes = (await (await fetch(`${address}/local/skills`)).json()) as {
      items: Array<{ id: string; runner?: string }>;
    };
    const foundCustom = skillsRes.items.find((s) => s.id === "custom-sql-audit");
    assert.ok(foundCustom, "声明式自定义 isolated Skill 应立即暴露到 /local/skills");
    assert.equal(foundCustom?.runner, "declarative");

    const customTurnRes = await fetch(`${address}/local/agent/sessions/s-custom/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "/custom-sql-audit 检查 order-ms",
        skill: { id: "custom-sql-audit" },
      }),
    });
    assert.equal(customTurnRes.status, 200);
    const customSse = await customTurnRes.text();
    assert.match(customSse, /自定义 SQL 审计结论/);
    assert.match(customSse, /坐标核验通过 1\/1/);

    // Delete custom skill
    const delRes = await fetch(`${address}/local/skills/custom-sql-audit`, { method: "DELETE" });
    assert.equal(delRes.status, 200);
    const afterDel = (await (await fetch(`${address}/local/skills`)).json()) as {
      items: Array<{ id: string }>;
    };
    assert.equal(
      afterDel.items.some((s) => s.id === "custom-sql-audit"),
      false,
    );
  } finally {
    await app.close();
    await backend.close();
    await llm.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("GET /local/ai/models 拉取主网关全部可用模型，并支持 primary:<model> 免重复配密钥直接路由", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-ai-models-"));
  let modelsFetchCount = 0;
  let lastTestedModel = "";
  let lastAuthHeader = "";

  const gateway = await startHttpServer((req, body, res) => {
    lastAuthHeader = String(req.headers.authorization || "");
    if (req.method === "GET" && req.url === "/v1/models") {
      modelsFetchCount += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            { id: "qwen3.8:27b", owned_by: "ollama" },
            { id: "deepseek-flash", owned_by: "openai" },
            { id: "glm-5.3-flash", owned_by: "openai" },
            { id: "deepseek-flash", owned_by: "openai" },
          ],
        }),
      );
      return;
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      const parsed = JSON.parse(body || "{}") as { model?: string };
      lastTestedModel = String(parsed.model || "");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "OK" } }],
          usage: { prompt_tokens: 5, completion_tokens: 1 },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  writeState(
    {
      root: home,
      git: "git",
      tools: {},
      mounts: {},
      repositoryPaths: {},
      ai: {
        baseUrl: gateway.origin,
        model: "glm-5.3-flash",
        apiKey: "sk-primary-secret",
      },
    },
    home,
  );

  const app = await buildClient({ apiOrigin: "http://127.0.0.1:9", home });
  const address = await app.listen({ host: "127.0.0.1", port: 0 });

  try {
    // 1. Fetch models (deduped & sorted) and verify caching + ?refresh=1
    const res1 = await fetch(`${address}/local/ai/models`);
    assert.equal(res1.status, 200);
    const data1 = (await res1.json()) as {
      configured: boolean;
      models: Array<{ id: string; ownedBy?: string }>;
      error: string;
    };
    assert.equal(data1.configured, true);
    assert.equal(data1.error, "");
    assert.deepEqual(
      data1.models.map((m) => m.id),
      ["deepseek-flash", "glm-5.3-flash", "qwen3.8:27b"],
    );
    assert.equal(lastAuthHeader, "Bearer sk-primary-secret");
    assert.equal(modelsFetchCount, 1);

    await fetch(`${address}/local/ai/models`);
    assert.equal(modelsFetchCount, 1, "60 秒内重复请求应命中内存缓存");

    await fetch(`${address}/local/ai/models?refresh=1`);
    assert.equal(modelsFetchCount, 2, "refresh=1 应绕过缓存重新拉取网关模型");

    // 2. Save role routing pointing directly at primary:<model> without creating aiProfiles
    const patchRes = await fetch(`${address}/local/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        aiProfiles: [],
        aiRouting: {
          coordinator: "primary:qwen3.8:27b",
          worker: "primary:deepseek-flash",
        },
      }),
    });
    assert.equal(patchRes.status, 200);

    // 3. Verify runtime resolver returns primary baseUrl/apiKey with overridden model
    const savedState = readState(home);
    const coordRoute = resolveAiSettingsForRole(savedState, "coordinator");
    assert.equal(coordRoute.isFallback, false);
    assert.equal(coordRoute.settings.baseUrl, gateway.origin);
    assert.equal(coordRoute.settings.apiKey, "sk-primary-secret");
    assert.equal(coordRoute.settings.model, "qwen3.8:27b");

    const chatRoute = resolveAiSettingsForRole(savedState, "chat");
    assert.equal(chatRoute.settings.model, "glm-5.3-flash");

    // 4. Verify POST /local/ai/test supports primary:<model>
    const testRes = await fetch(`${address}/local/ai/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ profileId: "primary:deepseek-flash" }),
    });
    assert.equal(testRes.status, 200);
    assert.equal(lastTestedModel, "deepseek-flash");
  } finally {
    await app.close();
    await gateway.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
