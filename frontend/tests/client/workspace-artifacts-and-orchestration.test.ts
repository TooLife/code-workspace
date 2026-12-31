import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { executeSingleAction } from "../../client/agent-action-executor.ts";
import { buildClient } from "../../client/server.ts";
import { loadAllDiskBatches } from "../../client/runtime/index.ts";
import { readState, writeState } from "../../client/state.ts";

function startMockBackend(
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
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

function writeFakeCliShim(dir: string, baseName: string, jsSource: string): string {
  const mjsPath = path.join(dir, `${baseName}.mjs`);
  fs.writeFileSync(mjsPath, `#!/usr/bin/env node\n${jsSource}\n`, { mode: 0o755 });
  return mjsPath;
}

async function waitForCompletedBatch(
  app: Awaited<ReturnType<typeof buildClient>>,
  batchId: string,
) {
  // 与编排运行时集成测试一致，给 Git 验收和最终状态落盘最多 15 秒。
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const res = await app.inject({ method: "GET", url: `/local/orchestrations/${batchId}` });
    assert.equal(res.statusCode, 200);
    const { batch } = res.json();
    if (batch.status === "completed") return;
    assert.notEqual(batch.status, "failed", batch.workers[0]?.error);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`编排批次 ${batchId} 未按时完成`);
}

function initGitRepo(repoDir: string) {
  fs.mkdirSync(repoDir, { recursive: true });
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Tester",
    GIT_AUTHOR_EMAIL: "tester@example.com",
    GIT_COMMITTER_NAME: "Tester",
    GIT_COMMITTER_EMAIL: "tester@example.com",
  };
  execFileSync("git", ["init", "-b", "production"], { cwd: repoDir, env });
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src", "index.ts"), "export const ready = true;\n");
  execFileSync("git", ["add", "."], { cwd: repoDir, env });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, env });
  execFileSync("git", ["checkout", "-b", "feat/demo"], { cwd: repoDir, env });
}

test("客户端产出物路由、.cwm Pin、编排路由、MCP 回环鉴权与 dispatch_workers 动作执行全链路", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-client-orch-"));
  const home = path.join(tmp, "home");
  const wsDir = path.join(tmp, "cw-alpha");
  const repoDir = path.join(wsDir, "trade-api");
  const wsFile = path.join(wsDir, "cw-alpha.code-workspace");

  fs.mkdirSync(home, { recursive: true });
  initGitRepo(repoDir);
  fs.writeFileSync(wsFile, JSON.stringify({ folders: [{ path: "trade-api" }] }));
  fs.writeFileSync(path.join(repoDir, "src", "index.ts"), "export const ready = 'v2';\n");
  fs.writeFileSync(path.join(wsDir, "design.md"), "# 架构方案\n调整 `trade-api:src/index.ts`\n");
  fs.writeFileSync(
    path.join(wsDir, "shot.png"),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  );

  const releaseWorker = path.join(tmp, "callback-complete");
  const fakeClaude = writeFakeCliShim(
    tmp,
    "fake-claude-client",
    `
import fs from "node:fs";
import path from "node:path";
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
emit({ type: "system", subtype: "init", session_id: "cl-client-1", model: "fake-sonnet" });
// 回环令牌只在执行期间有效，收到测试端确认后再结束，避免与回调竞速。
while (!fs.existsSync(${JSON.stringify(releaseWorker)})) {
  await new Promise((r) => setTimeout(r, 20));
}
fs.appendFileSync(path.join(process.cwd(), "src", "index.ts"), "// worker ran\\n");
emit({ type: "result", subtype: "success", is_error: false, session_id: "cl-client-1", result: "子 Agent 完工" });
    `,
  );

  const backend = await startMockBackend((req, _body, res) => {
    const url = req.url || "";
    res.setHeader("Content-Type", "application/json");
    if (url === "/api/workspaces/ws-alpha") {
      res.end(
        JSON.stringify({
          id: "ws-alpha",
          slug: "alpha",
          requirement_id: "req-1",
          repositories: [{ repository_id: "repo-1", branch: "feat/demo", mode: "worktree" }],
        }),
      );
      return;
    }
    if (url === "/api/repositories/repo-1") {
      res.end(
        JSON.stringify({
          id: "repo-1",
          alias: "trade-api",
          commit_compare_branch: "production",
        }),
      );
      return;
    }
    if (url === "/api/requirements/req-1") {
      res.end(
        JSON.stringify({
          id: "req-1",
          key: "#41001",
          title: "订单聚合视图",
          content_md: "需求正文",
          predev_analysis_md: "# 前置分析\n涉及 `trade-api:src/index.ts`",
          predev_analysis_updated_at: "2026-12-25T01:00:00.000Z",
          acceptance_items: [{ id: "a1", content: "聚合页可正常展示 Diff", checked: false }],
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ detail: "not found" }));
  });

  let app: Awaited<ReturnType<typeof buildClient>> | null = null;
  try {
    writeState(
      {
        ...readState(home),
        root: tmp,
        tools: { claude: fakeClaude },
        mounts: {
          "ws-alpha": {
            directory: wsDir,
            workspaceFile: wsFile,
            repositoryFolders: { "repo-1": "trade-api" },
          },
        },
      },
      home,
    );

    app = await buildClient({ home, apiOrigin: backend.origin, staticDir: tmp });
    await app.ready();

    // 1. GET /local/workspaces/:id/artifacts
    const artRes = await app.inject({
      method: "GET",
      url: "/local/workspaces/ws-alpha/artifacts?scope=working_tree",
    });
    assert.equal(artRes.statusCode, 200);
    const snapshot = artRes.json();
    assert.equal(snapshot.workspaceId, "ws-alpha");
    assert.ok(snapshot.diffs.some((d: { path: string }) => d.path === "src/index.ts"));
    assert.ok(snapshot.plans.some((p: { source: string }) => p.source === "predev"));
    assert.ok(snapshot.containerFiles.some((f: { name: string }) => f.name === "shot.png"));

    // 2. GET /local/workspaces/:id/artifacts/content (diff + container doc)
    const diffKey = snapshot.diffs.find(
      (d: { path: string }) => d.path === "src/index.ts",
    ).contentKey;
    const contentRes = await app.inject({
      method: "GET",
      url: `/local/workspaces/ws-alpha/artifacts/content?key=${encodeURIComponent(diffKey)}`,
    });
    assert.equal(contentRes.statusCode, 200);
    assert.match(contentRes.json().content, /ready = 'v2'/);

    // 3. GET /local/workspaces/:id/artifacts/media (valid PNG vs path traversal)
    const mediaRes = await app.inject({
      method: "GET",
      url: `/local/workspaces/ws-alpha/artifacts/media?key=${encodeURIComponent("container:shot.png")}`,
    });
    assert.equal(mediaRes.statusCode, 200);
    assert.equal(mediaRes.headers["content-type"], "image/png");

    const badMediaRes = await app.inject({
      method: "GET",
      url: `/local/workspaces/ws-alpha/artifacts/media?key=${encodeURIComponent("container:../secret.png")}`,
    });
    assert.equal(badMediaRes.statusCode, 400);

    // 4. POST /local/workspaces/:id/artifacts/pin
    const pinRes = await app.inject({
      method: "POST",
      url: "/local/workspaces/ws-alpha/artifacts/pin",
      payload: {
        title: "已采纳研发计划",
        markdown: "# 采纳方案\n聚焦 `trade-api:src/index.ts`",
        adopt: true,
        syncHandoff: true,
      },
    });
    assert.equal(pinRes.statusCode, 200);
    assert.match(pinRes.json().pinned.relPath, /^\.cwm\/plans\//);
    assert.ok(fs.existsSync(pinRes.json().absPath));

    // 5. POST /local/workspaces/:id/orchestrations + loopback MCP auth + Decision Gate + worker_done
    const startOrchRes = await app.inject({
      method: "POST",
      url: "/local/workspaces/ws-alpha/orchestrations",
      payload: {
        title: "API 改造编排",
        goal: "更新 index.ts",
        workers: [
          {
            taskKey: "api-1",
            role: "后端开发",
            title: "改造 trade-api",
            repositoryId: "repo-1",
            tool: "claudecode-cli",
            permissionMode: "edit",
            prompt: "更新 src/index.ts",
          },
        ],
      },
    });
    assert.equal(startOrchRes.statusCode, 202);
    const batch = startOrchRes.json().batch;
    assert.equal(batch.workers[0].status, "running", batch.workers[0].error);
    const dispatchId = batch.workers[0].dispatchId;

    // Bad callback token -> 401
    const unauthMcp = await app.inject({
      method: "POST",
      url: `/local/orchestrations/mcp/${dispatchId}`,
      headers: { authorization: "Bearer invalid-token" },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    assert.equal(unauthMcp.statusCode, 401);

    // Valid callback token from disk record -> 200 + tools/list + report_plan + worker_done
    const diskBatch = loadAllDiskBatches(home).find((b) => b.batchId === batch.batchId);
    assert.ok(diskBatch?.workers[0]?.callbackToken);
    const validToken = diskBatch.workers[0].callbackToken;

    const okMcp = await app.inject({
      method: "POST",
      url: `/local/orchestrations/mcp/${dispatchId}`,
      headers: { authorization: `Bearer ${validToken}` },
      payload: { jsonrpc: "2.0", id: 2, method: "tools/list" },
    });
    assert.equal(okMcp.statusCode, 200);
    assert.equal(okMcp.json().result.tools.length, 3);

    const httpCb = await app.inject({
      method: "POST",
      url: `/local/orchestrations/callback/${dispatchId}/worker_done`,
      headers: { authorization: `Bearer ${validToken}` },
      payload: {
        summary: "HTTP 兜底交卷成功",
        verification_command: "npm test",
        verification_passed: true,
      },
    });
    assert.equal(httpCb.statusCode, 200);
    assert.equal(httpCb.json().ok, true);

    fs.writeFileSync(releaseWorker, "done");
    await waitForCompletedBatch(app, batch.batchId);
    assert.match(fs.readFileSync(path.join(repoDir, "src", "index.ts"), "utf8"), /worker ran/);

    const listOrch = await app.inject({
      method: "GET",
      url: "/local/workspaces/ws-alpha/orchestrations",
    });
    assert.equal(listOrch.statusCode, 200);
    assert.ok(listOrch.json().items.some((b: { batchId: string }) => b.batchId === batch.batchId));

    // 6. executeSingleAction("dispatch_workers") via action card executor
    const actionResult = await executeSingleAction(
      {
        app,
        apiOrigin: backend.origin,
        home,
        load: () => readState(home),
      },
      {
        cardId: "card-1",
        intent: "dispatch_workers",
        title: "对话卡片启动编排",
        payload: {
          workspace_id: "ws-alpha",
          title: "对话卡片启动编排",
          goal: "验证 action executor",
          workers: [
            {
              task_key: "w-card",
              role: "卡片子 Agent",
              title: "卡片子任务",
              repository_id: "repo-1",
              tool: "claudecode-cli",
              permission_mode: "edit",
              prompt: "执行测试任务",
            },
          ],
        },
        preview: {},
      },
    );
    assert.equal(actionResult.status, "succeeded");
    assert.ok(typeof actionResult.result?.batch_id === "string");
    assert.equal(actionResult.result?.href, "/workspaces/ws-alpha?tab=agents");

    await waitForCompletedBatch(app, String(actionResult.result.batch_id));
  } finally {
    if (app) await app.close();
    await backend.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ACP Worker 目录探测、覆盖保存、权限审批桥接 Decision Gate 与 Supervisor worker_routing 自动启动及高危护栏", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-client-acp-"));
  const home = path.join(tmp, "home");
  const wsDir = path.join(tmp, "cw-beta");
  const repoDir = path.join(wsDir, "billing-api");
  const wsFile = path.join(wsDir, "cw-beta.code-workspace");

  fs.mkdirSync(home, { recursive: true });
  initGitRepo(repoDir);
  fs.writeFileSync(wsFile, JSON.stringify({ folders: [{ path: "billing-api" }] }));

  const mockAcp = writeFakeCliShim(
    tmp,
    "fake-acp-worker",
    `
import readline from "node:readline";
let nextId = 1;
const waiters = new Map();
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const reqClient = (method, params) => new Promise((resolve) => {
  const id = nextId++;
  waiters.set(id, resolve);
  send({ jsonrpc: "2.0", id, method, params });
});
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    const fn = waiters.get(msg.id);
    if (fn) { waiters.delete(msg.id); fn(msg.result); }
    return;
  }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "fake-agy-acp" } } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "agy-acp-1" } });
  } else if (msg.method === "session/prompt") {
    const text = (msg.params?.prompt ?? []).map((p) => p.text || "").join(" ");
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "agy-acp-1",
        update: {
          sessionUpdate: "plan",
          entries: [
            { content: "排查税率逻辑", priority: "high", status: "completed" },
            { content: "修改服务代码", priority: "high", status: "in_progress" },
          ],
        },
      },
    });
    if (text.includes("ASK_PERM")) {
      const decision = await reqClient("session/request_permission", {
        sessionId: "agy-acp-1",
        toolCall: { toolCallId: "tc-9", title: "执行高危脚本 npm run migrate", kind: "execute" },
        options: [
          { optionId: "allow_once", name: "允许一次", kind: "allow_once" },
          { optionId: "reject_once", name: "拒绝本次", kind: "reject_once" },
        ],
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "agy-acp-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "ACP_DONE:" + (decision?.outcome?.optionId || "none") },
          },
        },
      });
    } else {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "agy-acp-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "ACP_DONE:direct" },
          },
        },
      });
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
    `,
  );

  // Mock LLM server that calls propose_dispatch_workers on round 1, then replies concisely on round 2
  let llmRound = 0;
  let requestedPermMode = "edit";
  const mockLlm = await startMockBackend((req, bodyStr, res) => {
    res.setHeader("Content-Type", "application/json");
    if ((req.url || "").includes("/chat/completions")) {
      const body = JSON.parse(bodyStr || "{}");
      const hasToolResult = (body.messages ?? []).some((m: { role?: string }) => m.role === "tool");
      llmRound += 1;
      if (!hasToolResult) {
        res.end(
          JSON.stringify({
            id: "cmpl-1",
            choices: [
              {
                index: 0,
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    {
                      id: "call_dispatch_1",
                      type: "function",
                      function: {
                        name: "propose_dispatch_workers",
                        arguments: JSON.stringify({
                          workspace: "ws-beta",
                          title: "自动派发 Antigravity Worker",
                          workers: [
                            {
                              task_key: "w1",
                              role: "后端改造",
                              title: "修改 billing-api",
                              repository: "billing-api",
                              agent_id: "antigravity",
                              permission_mode: requestedPermMode,
                              prompt: "执行普通改造",
                            },
                          ],
                        }),
                      },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 40 },
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          id: "cmpl-2",
          choices: [
            {
              index: 0,
              finish_reason: "stop",
              message: { role: "assistant", content: "已完成子任务拆解与派发安排。" },
            },
          ],
          usage: { prompt_tokens: 120, completion_tokens: 20 },
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });

  const savedCards: Array<Record<string, unknown>> = [];
  const patchedCards: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const backend = await startMockBackend((req, bodyStr, res) => {
    const url = req.url || "";
    res.setHeader("Content-Type", "application/json");
    if (url === "/api/workspaces" || url.startsWith("/api/workspaces?")) {
      res.end(
        JSON.stringify({
          items: [
            {
              id: "ws-beta",
              slug: "beta",
              description: "账单税率改造",
              repositories: [{ repository_id: "repo-b", branch: "feat/demo", mode: "worktree" }],
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        }),
      );
      return;
    }
    if (url === "/api/workspaces/ws-beta") {
      res.end(
        JSON.stringify({
          id: "ws-beta",
          slug: "beta",
          repositories: [{ repository_id: "repo-b", branch: "feat/demo", mode: "worktree" }],
        }),
      );
      return;
    }
    if (url === "/api/repositories" || url.startsWith("/api/repositories?")) {
      res.end(
        JSON.stringify({
          items: [{ id: "repo-b", alias: "billing-api", commit_compare_branch: "production" }],
          total: 1,
          page: 1,
          page_size: 100,
        }),
      );
      return;
    }
    if (url === "/api/repositories/repo-b") {
      res.end(
        JSON.stringify({ id: "repo-b", alias: "billing-api", commit_compare_branch: "production" }),
      );
      return;
    }
    if (url === "/api/chats/sess-sup") {
      res.end(JSON.stringify({ id: "sess-sup", title: "Supervisor 会话", messages: [] }));
      return;
    }
    if (url === "/api/chats/sess-sup/messages" && req.method === "POST") {
      const body = JSON.parse(bodyStr || "{}");
      const cards = (body.action_cards ?? []).map((c: Record<string, unknown>, idx: number) => {
        const created = {
          id: `card-auto-${savedCards.length + idx + 1}`,
          session_id: "sess-sup",
          message_id: `msg-${savedCards.length + 1}`,
          status: "pending",
          result: {},
          error_message: "",
          ...c,
        };
        savedCards.push(created);
        return created;
      });
      res.end(
        JSON.stringify({
          id: `msg-${Date.now()}`,
          role: body.role,
          content_md: body.content_md || "",
          action_cards: cards,
        }),
      );
      return;
    }
    if (url.startsWith("/api/chats/actions/") && req.method === "PATCH") {
      const id = decodeURIComponent(url.slice("/api/chats/actions/".length));
      const patch = JSON.parse(bodyStr || "{}");
      patchedCards.push({ id, patch });
      const existing = savedCards.find((c) => c.id === id) ?? { id };
      Object.assign(existing, patch);
      res.end(JSON.stringify(existing));
      return;
    }
    res.end(JSON.stringify({ items: [], total: 0, page: 1, page_size: 100 }));
  });

  let app: Awaited<ReturnType<typeof buildClient>> | null = null;
  try {
    writeState(
      {
        ...readState(home),
        root: tmp,
        ai: { baseUrl: `${mockLlm.origin}/v1`, model: "mock-supervisor", apiKey: "sk-test" },
        mounts: {
          "ws-beta": {
            directory: wsDir,
            workspaceFile: wsFile,
            repositoryFolders: { "repo-b": "billing-api" },
          },
        },
      },
      home,
    );

    app = await buildClient({ home, apiOrigin: backend.origin, staticDir: tmp });
    await app.ready();

    // 1. PATCH /local/worker-agents/overrides + GET /local/worker-agents/catalog
    const patchRes = await app.inject({
      method: "PATCH",
      url: "/local/worker-agents/overrides",
      payload: { overrides: { antigravity: { acpCommand: mockAcp } } },
    });
    assert.equal(patchRes.statusCode, 200);
    const agyCatalog = patchRes
      .json()
      .agents.find((a: { agentId: string }) => a.agentId === "antigravity");
    assert.equal(agyCatalog?.available, true);
    assert.equal(agyCatalog?.activeTransport, "acp");

    const catRes = await app.inject({ method: "GET", url: "/local/worker-agents/catalog" });
    assert.equal(catRes.statusCode, 200);
    assert.equal(catRes.json().agents.length, 4);

    // 2. 启动 agentId: "antigravity" 编排，验证 ACP plan_update + session/request_permission -> Decision Gate 闭环
    const startAcp = await app.inject({
      method: "POST",
      url: "/local/workspaces/ws-beta/orchestrations",
      payload: {
        title: "ACP 权限审批编排",
        parentSessionId: "sess-sup",
        workers: [
          {
            taskKey: "acp-1",
            role: "Antigravity 开发",
            title: "执行 ACP 任务",
            repositoryId: "repo-b",
            agentId: "antigravity",
            permissionMode: "edit",
            prompt: "ASK_PERM 执行脚本",
          },
        ],
      },
    });
    assert.equal(startAcp.statusCode, 202);
    const batchId = startAcp.json().batch.batchId;

    let pendingDecisionId = "";
    for (let i = 0; i < 60; i++) {
      const bRes = await app.inject({ method: "GET", url: `/local/orchestrations/${batchId}` });
      const b = bRes.json().batch;
      const pending = (b.decisions ?? []).find((d: { status: string }) => d.status === "pending");
      if (pending) {
        pendingDecisionId = pending.decisionId;
        assert.match(pending.question, /权限审批/);
        assert.equal(b.workers[0].livePlanEntries?.length, 2);
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(pendingDecisionId, "应收到 ACP session/request_permission 桥接的 Decision Gate");

    // 回答 Decision Gate 放行一次 -> ACP Worker 继续完工
    const ansRes = await app.inject({
      method: "POST",
      url: `/local/orchestrations/decisions/${pendingDecisionId}/answer`,
      payload: { answer: "允许一次", answeredBy: "supervisor" },
    });
    assert.equal(ansRes.statusCode, 200);

    let finishedBatch: Record<string, unknown> | null = null;
    for (let i = 0; i < 60; i++) {
      const bRes = await app.inject({ method: "GET", url: `/local/orchestrations/${batchId}` });
      if (bRes.json().batch.status === "completed") {
        finishedBatch = bRes.json().batch;
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(finishedBatch, "ACP Worker 应在审批后完成");
    const firstWorker = (
      finishedBatch as {
        workers: Array<{ transport?: string; workerSummary?: { summary: string } }>;
      }
    ).workers[0];
    assert.equal(firstWorker.transport, "acp");
    assert.match(firstWorker.workerSummary?.summary || "", /ACP_DONE:allow_once/);

    // 3. Supervisor turn with worker_routing.auto_dispatch=true (edit) -> 自动执行卡片并 PATCH succeeded
    requestedPermMode = "edit";
    const autoTurn = await app.inject({
      method: "POST",
      url: "/local/agent/sessions/sess-sup/turns",
      payload: {
        content: "让 Antigravity 直接动手改一下 billing-api",
        mentions: [],
        worker_routing: { agents: ["antigravity"], permission_mode: "edit", auto_dispatch: true },
      },
    });
    assert.equal(autoTurn.statusCode, 200);
    assert.ok(llmRound >= 2);
    assert.ok(
      patchedCards.some((p) => p.patch.status === "succeeded"),
      "edit 权限 + auto_dispatch=true 应自动启动 dispatch_workers 并 PATCH 为 succeeded",
    );
    const autoBatchId = String(
      (
        patchedCards.find((p) => p.patch.status === "succeeded")?.patch.result as
          { batch_id?: string } | undefined
      )?.batch_id || "",
    );
    if (autoBatchId) {
      for (let i = 0; i < 60; i++) {
        const bRes = await app.inject({
          method: "GET",
          url: `/local/orchestrations/${autoBatchId}`,
        });
        if (bRes.json().batch?.status === "completed") break;
        await new Promise((r) => setTimeout(r, 40));
      }
    }

    // 4. Supervisor turn with worker_routing.auto_dispatch=true + permission_mode=auto -> 高危护栏拦截，保留 pending
    const prevPatchedCount = patchedCards.length;
    requestedPermMode = "auto";
    const guardedTurn = await app.inject({
      method: "POST",
      url: "/local/agent/sessions/sess-sup/turns",
      payload: {
        content: "用全自动权限启动 Antigravity",
        mentions: [],
        worker_routing: { agents: ["antigravity"], permission_mode: "auto", auto_dispatch: true },
      },
    });
    assert.equal(guardedTurn.statusCode, 200);
    assert.equal(
      patchedCards.length,
      prevPatchedCount,
      "高危 auto 权限必须触发护栏拦截，禁止自动启动，应保留 pending 确认卡",
    );
  } finally {
    if (app) await app.close();
    await mockLlm.close();
    await backend.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
