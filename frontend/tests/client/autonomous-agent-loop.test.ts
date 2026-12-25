import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createChatAgentTools } from "../../client/agent-tools.ts";
import { parseTaskRef } from "../../client/agent-tool-helpers.ts";
import { isAutonomousActionAllowed } from "../../client/runtime/index.ts";
import { buildClient } from "../../client/server.ts";
import { writeState } from "../../client/state.ts";

function startHttpServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
): Promise<{ origin: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => handler(req, body, res));
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("server address unavailable");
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

test("硬护栏：isAutonomousActionAllowed 严格放行低风险可逆动作并拦截所有高危/改码/外发动作", () => {
  assert.equal(
    isAutonomousActionAllowed({
      intent: "create_requirement",
      title: "新建需求",
      payload: {},
      preview: {},
    }),
    true,
  );
  assert.equal(
    isAutonomousActionAllowed({
      intent: "create_workspace",
      title: "新建 Workspace",
      payload: {},
      preview: { missing_root: false },
    }),
    true,
  );
  assert.equal(
    isAutonomousActionAllowed({
      intent: "create_workspace",
      title: "缺根目录",
      payload: {},
      preview: { missing_root: true },
    }),
    false,
  );
  assert.equal(
    isAutonomousActionAllowed({
      intent: "dispatch_workers",
      title: "全员只读调研",
      payload: { workers: [{ permission_mode: "plan" }, { permission_mode: "plan" }] },
      preview: {},
    }),
    true,
  );
  assert.equal(
    isAutonomousActionAllowed({
      intent: "dispatch_workers",
      title: "包含 edit 权限",
      payload: { workers: [{ permission_mode: "plan" }, { permission_mode: "edit" }] },
      preview: {},
    }),
    false,
  );
  assert.equal(
    isAutonomousActionAllowed({
      intent: "dispatch_workers",
      title: "包含 auto 权限",
      payload: { workers: [{ permission_mode: "auto" }] },
      preview: {},
    }),
    false,
  );
  for (const blockedIntent of [
    "delete_requirement",
    "delete_workspace",
    "archive_release",
    "send_notification",
    "send_team_reminder",
    "create_handoff",
    "call_mcp_tool",
    "upsert_mcp_server",
    "system_control",
    "update_release",
    "task_plan",
  ] as const) {
    assert.equal(
      isAutonomousActionAllowed({
        intent: blockedIntent,
        title: blockedIntent,
        payload: {},
        preview: {},
      }),
      false,
      `${blockedIntent} 绝对禁止自主执行`,
    );
  }
});

test("回归：parseTaskRef 与 propose_task_plan 正确支持 $task:t1.id 引用前置新建需求并挂载 Workspace", async () => {
  assert.equal(parseTaskRef("$task:t1"), "t1");
  assert.equal(parseTaskRef("$task:t1.id"), "t1");
  assert.equal(parseTaskRef("$task:t1.key"), "t1");

  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-parse-ref-"));
  const backend = await startHttpServer((req, _body, res) => {
    const url = req.url || "";
    res.writeHead(200, { "Content-Type": "application/json" });
    if (url === "/api/requirements/next-draft-key") {
      return res.end(JSON.stringify({ key: "D-042" }));
    }
    if (url.startsWith("/api/repositories?")) {
      return res.end(
        JSON.stringify({
          items: [{ id: "repo-pc", alias: "PC_erpStock", commit_compare_branch: "production" }],
          total: 1,
          page: 1,
          page_size: 100,
        }),
      );
    }
    res.end(JSON.stringify({ items: [], total: 0, page: 1, page_size: 100 }));
  });

  try {
    const tools = createChatAgentTools(backend.origin, () => ({
      root: home,
      git: "git",
      tools: {},
      repositoryPaths: {},
      mounts: {},
    }));
    const planTool = tools.find((t) => t.name === "propose_task_plan")!;
    const planned = await planTool.execute({
      tasks: [
        {
          id: "t1",
          tool: "propose_create_requirement",
          params: { title: "库存异常批次一键冻结与解冻" },
        },
        {
          id: "t2",
          tool: "propose_create_workspace",
          params: {
            requirement_key_or_id: "$task:t1.id",
            kind: "local",
            repositories: [{ alias: "PC_erpStock", branch: "feat/freeze", mode: "worktree" }],
          },
        },
      ],
    });
    assert.equal(planned.proposal?.intent, "task_plan");
    const tasks = planned.proposal?.payload.tasks as Array<{
      id: string;
      depends_on: string[];
      payload: { requirement_ref?: string };
    }>;
    assert.equal(tasks.length, 2);
    assert.deepEqual(tasks[1].depends_on, ["t1"]);
    assert.equal(tasks[1].payload.requirement_ref, "$task:t1");
  } finally {
    await backend.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("方案 A 真正自主 Agent Loop：低风险动作循环内自主直通、异步子 Agent 挂起防空转、完工事件自动唤醒主 Agent 汇总并仅在高危删除前弹出确认卡", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-auto-loop-"));
  const wsDir = path.join(home, "cw-requirement-d-042");
  fs.mkdirSync(wsDir, { recursive: true });

  // 构造一个模拟只读 Worker 脚本：先等触发文件出现，再上报 Plan 并在写回 summary 后退出
  const releaseWorkerFile = path.join(home, "release-worker.flag");
  const fakeWorkerScript = path.join(home, "fake-claude-cli.mjs");
  fs.writeFileSync(
    fakeWorkerScript,
    `#!/usr/bin/env node
import fs from "node:fs";
const flagFile = ${JSON.stringify(releaseWorkerFile)};
const callbackUrl = process.env.CWM_CALLBACK_URL || "";
const callbackToken = process.env.CWM_CALLBACK_TOKEN || "";
async function post(ep, body) {
  if (!callbackUrl) return;
  await fetch(callbackUrl + ep, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + callbackToken },
    body: JSON.stringify(body),
  }).catch(() => {});
}
const start = Date.now();
while (!fs.existsSync(flagFile) && Date.now() - start < 8000) {
  await new Promise((r) => setTimeout(r, 40));
}
await post("/report_plan", {
  title: "PC_erpStock 异常批次冻结方案",
  markdown: "# PC_erpStock 冻结方案\\n- 新增 batchDetail 路由与二次确认弹窗\\n- 调用 POST /erp_stock/stock/invBatch/batchOperate",
  target_files: ["src/views/stockManagement/batchDetail/index.vue"],
});
await post("/worker_done", {
  summary: "已完成只读调研，输出 PC_erpStock 异常批次一键冻结方案。",
  verification_command: "只读调研",
  verification_passed: true,
});
console.log(JSON.stringify({ type: "result", subtype: "success", result: "已完成只读调研，输出 PC_erpStock 方案。" }));
`,
    "utf8",
  );
  fs.chmodSync(fakeWorkerScript, 0o755);

  const cards = new Map<string, Record<string, unknown>>();
  const messages: Array<Record<string, unknown>> = [];
  const createdReqs: Array<{ id: string; key: string; title: string }> = [];
  const createdWorkspaces: Array<Record<string, unknown>> = [];
  let deleteCalls = 0;
  let llmRound = 0;
  let observedWakeupContent = "";

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url === "/api/requirements/next-draft-key") {
      return json(200, { key: "D-042" });
    }
    if (req.method === "GET" && url.startsWith("/api/requirements?")) {
      return json(200, { items: createdReqs, total: createdReqs.length, page: 1, page_size: 100 });
    }
    if (req.method === "POST" && url === "/api/requirements") {
      const parsed = JSON.parse(body) as { key: string; title: string };
      const row = { id: "req-42", key: parsed.key, title: parsed.title };
      createdReqs.push(row);
      return json(201, row);
    }
    if (req.method === "POST" && url === "/api/requirements/req-42/cancel") {
      deleteCalls += 1;
      return json(200, { id: "req-42", key: "D-042", title: "库存异常批次一键冻结与解冻" });
    }
    if (req.method === "GET" && url.startsWith("/api/workspaces?")) {
      return json(200, {
        items: createdWorkspaces,
        total: createdWorkspaces.length,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "POST" && url === "/api/workspaces") {
      const parsed = JSON.parse(body) as {
        slug: string;
        description: string;
        kind: string;
        requirement_id?: string;
      };
      const row = {
        id: "ws-42",
        slug: parsed.slug,
        description: parsed.description,
        kind: parsed.kind,
        requirement_id: parsed.requirement_id || null,
        repositories: [],
      };
      createdWorkspaces.push(row);
      return json(201, row);
    }
    if (req.method === "GET" && url === "/api/chats/s-auto-loop") {
      return json(200, { id: "s-auto-loop", title: "自主 Agent Loop 测试", messages });
    }
    if (req.method === "POST" && url === "/api/chats/s-auto-loop/messages") {
      const parsed = JSON.parse(body) as {
        role: string;
        content_md?: string;
        action_cards?: Array<Record<string, unknown>>;
      };
      const msgId = `m-${messages.length + 1}`;
      const savedCards = (parsed.action_cards ?? []).map((c, idx) => {
        const row = {
          id: `card-${messages.length + 1}-${idx + 1}`,
          session_id: "s-auto-loop",
          message_id: msgId,
          status: "pending",
          result: {},
          error_message: "",
          ...c,
        };
        cards.set(String(row.id), row);
        return row;
      });
      const msg = {
        id: msgId,
        role: parsed.role,
        content_md: parsed.content_md || "",
        action_cards: savedCards,
      };
      messages.push(msg);
      return json(201, msg);
    }
    if (req.method === "GET" && url.startsWith("/api/chats/actions/")) {
      const id = url.split("/").pop() || "";
      const row = cards.get(id);
      return row ? json(200, row) : json(404, { message: "not found" });
    }
    if (req.method === "PATCH" && url.startsWith("/api/chats/actions/")) {
      const id = url.split("/").pop() || "";
      const merged = { ...(cards.get(id) || {}), ...(JSON.parse(body) as Record<string, unknown>) };
      cards.set(id, merged);
      return json(200, merged);
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  const llm = await startHttpServer((_req, body, res) => {
    llmRound += 1;
    const parsed = JSON.parse(body) as { messages: Array<{ role: string; content?: string }> };
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    const sendToolCall = (id: string, name: string, args: Record<string, unknown>) => {
      res.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id,
                    type: "function",
                    function: { name, arguments: JSON.stringify(args) },
                  },
                ],
              },
            },
          ],
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
    };

    if (llmRound === 1) {
      // 第 1 步：循环内自主建需求
      return sendToolCall("c1", "propose_create_requirement", {
        title: "库存异常批次一键冻结与解冻",
        execute_mode: "autonomous",
      });
    }
    if (llmRound === 2) {
      // 第 2 步：同一回合内直接拿到 req-42 自主建虚拟 Workspace（无需用户点确认！）
      return sendToolCall("c2", "propose_create_workspace", {
        requirement_key_or_id: "req-42",
        slug: "requirement-d-042",
        kind: "virtual",
        execute_mode: "autonomous",
      });
    }
    if (llmRound === 3) {
      // 第 3 步：同一回合内自主派发只读 plan 档子 Agent，并挂起等待批次完成后自动唤醒！
      return sendToolCall("c3", "propose_dispatch_workers", {
        workspace: "ws-42",
        title: "异常批次只读调研",
        workers: [
          {
            task_key: "frontend",
            role: "前端方案",
            title: "PC_erpStock 冻结方案",
            tool: "claudecode-cli",
            permission_mode: "plan",
            prompt: "只读输出冻结方案",
          },
        ],
        execute_mode: "autonomous",
        after_execute: "continue_agent",
        continuation_goal: "汇总子 Agent 方案，再生成删除需求 D-042 的确认卡片",
      });
    }
    if (llmRound === 4) {
      // 批次完工后系统自动唤醒本轮：模型观测到真实 Plan 内容，尝试带 autonomous 调删除需求（应被硬护栏拦截为待确认卡！）
      const lastTool = [...parsed.messages].reverse().find((m) => m.role === "tool");
      observedWakeupContent = String(lastTool?.content || "");
      return sendToolCall("c4", "propose_delete_requirement", {
        requirement_key_or_id: "D-042",
        execute_mode: "autonomous",
      });
    }
    res.write(
      `data: ${JSON.stringify({
        choices: [
          {
            delta: {
              content:
                "已汇总 PC_erpStock 冻结方案，并已生成取消需求 D-042 的最终确认卡片，请确认后清理。",
            },
          },
        ],
      })}\n\n`,
    );
    res.write("data: [DONE]\n\n");
    res.end();
  });

  writeState(
    {
      root: home,
      git: "git",
      tools: { claude: fakeWorkerScript },
      repositoryPaths: {},
      mounts: {
        "ws-42": {
          directory: wsDir,
          workspaceFile: path.join(wsDir, "requirement-d-042.code-workspace"),
        },
      },
      ai: { baseUrl: llm.origin, model: "glm-test", apiKey: "sk-test" },
    },
    home,
  );

  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });

  try {
    // 1. 首轮对话：1 句话自主连跑「建需求 + 建 Workspace + 派发只读子 Agent」并自动挂起等待批次完成
    const turn1 = await fetch(`${address}/local/agent/sessions/s-auto-loop/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "新建需求并建 Workspace，派只读子 Agent 出方案，最后删除需求",
      }),
    });
    assert.equal(turn1.status, 200);
    await turn1.text();

    assert.equal(createdReqs.length, 1, "低风险建需求应在循环内自主落库");
    assert.equal(createdWorkspaces.length, 1, "低风险建 Workspace 应在同循环内自主落库");
    assert.equal(llmRound, 3, "派发运行中子 Agent 后应立即挂起等待，不得提前空转唤醒第 4 轮");

    const turn1Cards = [...cards.values()] as Array<{
      intent: string;
      status: string;
      result: Record<string, unknown>;
    }>;
    const dispatchCard = turn1Cards.find((c) => c.intent === "dispatch_workers");
    assert.ok(dispatchCard, "应落库 dispatch_workers 实时回执卡");
    assert.equal(dispatchCard.status, "succeeded");
    assert.ok(dispatchCard.result.batch_id, "dispatch_workers 应已真实启动并返回 batch_id");

    // 2. 子 Agent 仍在运行时，用户发「继续」不应空耗 LLM 复读机，直接零 LLM 返回实时快照
    const roundsBeforeContinue = llmRound;
    const midContinue = await fetch(`${address}/local/agent/sessions/s-auto-loop/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "继续" }),
    });
    assert.equal(midContinue.status, 200);
    const midSse = await midContinue.text();
    assert.equal(llmRound, roundsBeforeContinue, "等待批次运行期间发「继续」不得消耗 LLM");
    assert.match(midSse, /自动唤醒|运行中/);

    // 3. 放行只读 Worker 完成并上报 Plan -> OrchestrationManager 应事件驱动自动唤醒主 Agent！
    fs.writeFileSync(releaseWorkerFile, "go", "utf8");
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const hasDeleteCard = [...cards.values()].some((c) => c.intent === "delete_requirement");
      if (hasDeleteCard) break;
      await new Promise((r) => setTimeout(r, 80));
    }

    assert.match(
      observedWakeupContent,
      /PC_erpStock 冻结方案/,
      "自动唤醒后主 Agent 必须拿到子 Agent 上报的真实 Plan 内容",
    );
    const deleteCard = [...cards.values()].find((c) => c.intent === "delete_requirement") as
      { status: string } | undefined;
    assert.ok(deleteCard, "主 Agent 完工唤醒后应自动生成最终删除需求确认卡片");
    assert.equal(
      deleteCard.status,
      "pending",
      "高危删除动作必须被硬护栏拦截为待确认，绝不自动执行",
    );
    assert.equal(deleteCalls, 0, "用户确认前绝对不能执行删除");
  } finally {
    await app.close();
    await backend.close();
    await llm.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("P0/P1 自主编排优化：9000字长调研自动落盘 .cwm/plans 且全文透传不截断、唤醒附带只读无改动事实、挂起播报含阶段目标、@mention 预内联仓库上下文", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-loop-opt-"));
  const wsDir = path.join(home, "cw-requirement-d-039");
  fs.mkdirSync(wsDir, { recursive: true });

  // 模拟未显式调用 /report_plan、直接吐出 9000 字长调研报告的只读 Worker
  const fakeLongWorker = path.join(home, "fake-long-worker.mjs");
  fs.writeFileSync(
    fakeLongWorker,
    `#!/usr/bin/env node
const sectionA = "# 配送库销比前端调研\\n" + "结构说明与路由分析。\\n".repeat(420);
const tailMarker = "\\n## 第 6 节：最终落地接口契约\\nTAIL_MARKER_BEYOND_4000_CHARS: POST /bff/deliveryStockSalesRatio/query";
console.log(JSON.stringify({ type: "result", subtype: "success", result: sectionA + tailMarker }));
`,
    "utf8",
  );
  fs.chmodSync(fakeLongWorker, 0o755);

  const cards = new Map<string, Record<string, unknown>>();
  const messages: Array<Record<string, unknown>> = [];
  let llmRound = 0;
  let capturedSystemPrompt = "";
  let capturedWakeupToolMsg = "";

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url === "/api/workspaces/ws-39") {
      return json(200, {
        id: "ws-39",
        slug: "requirement-d-039",
        description: "库销比预警-移动端",
        kind: "local",
        requirement_id: "req-39",
        repositories: [{ repository_id: "repo-h5", branch: "feat/ratio", mode: "worktree" }],
      });
    }
    if (req.method === "GET" && url.startsWith("/api/workspaces?")) {
      return json(200, {
        items: [
          {
            id: "ws-39",
            slug: "requirement-d-039",
            description: "库销比预警-移动端",
            kind: "local",
            requirement_id: "req-39",
            repositories: [{ repository_id: "repo-h5", branch: "feat/ratio", mode: "worktree" }],
          },
        ],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && url === "/api/repositories/repo-h5") {
      return json(200, {
        id: "repo-h5",
        alias: "application-platform-h5",
        commit_compare_branch: "production",
      });
    }
    if (req.method === "GET" && url.startsWith("/api/repositories?")) {
      return json(200, {
        items: [
          {
            id: "repo-h5",
            alias: "application-platform-h5",
            commit_compare_branch: "production",
          },
        ],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && url === "/api/chats/s-opt") {
      return json(200, { id: "s-opt", title: "新对话", messages });
    }
    if (req.method === "PATCH" && url === "/api/chats/s-opt") {
      return json(200, { id: "s-opt", ...(JSON.parse(body) as Record<string, unknown>) });
    }
    if (req.method === "POST" && url === "/api/chats/s-opt/messages") {
      const parsed = JSON.parse(body) as {
        role: string;
        content_md?: string;
        action_cards?: Array<Record<string, unknown>>;
      };
      const msgId = `m-${messages.length + 1}`;
      const savedCards = (parsed.action_cards ?? []).map((c, idx) => {
        const row = {
          id: `card-${messages.length + 1}-${idx + 1}`,
          session_id: "s-opt",
          message_id: msgId,
          status: "pending",
          result: {},
          error_message: "",
          ...c,
        };
        cards.set(String(row.id), row);
        return row;
      });
      const msg = {
        id: msgId,
        role: parsed.role,
        content_md: parsed.content_md || "",
        action_cards: savedCards,
      };
      messages.push(msg);
      return json(201, msg);
    }
    if (req.method === "GET" && url.startsWith("/api/chats/actions/")) {
      const id = url.split("/").pop() || "";
      const row = cards.get(id);
      return row ? json(200, row) : json(404, { message: "not found" });
    }
    if (req.method === "PATCH" && url.startsWith("/api/chats/actions/")) {
      const id = url.split("/").pop() || "";
      const merged = { ...(cards.get(id) || {}), ...(JSON.parse(body) as Record<string, unknown>) };
      cards.set(id, merged);
      return json(200, merged);
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  const llm = await startHttpServer((_req, body, res) => {
    llmRound += 1;
    const parsed = JSON.parse(body) as { messages: Array<{ role: string; content?: string }> };
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    if (llmRound === 1) {
      capturedSystemPrompt = String(
        parsed.messages.find((m) => m.role === "system")?.content || "",
      );
      res.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "c1",
                    type: "function",
                    function: {
                      name: "propose_dispatch_workers",
                      arguments: JSON.stringify({
                        workspace: "ws-39",
                        title: "配送库销比 H5 调研",
                        workers: [
                          {
                            task_key: "h5",
                            role: "H5 调研",
                            title: "摸清前端路由与请求层",
                            tool: "claudecode-cli",
                            permission_mode: "plan",
                            prompt: "只读输出调研文档",
                          },
                        ],
                        execute_mode: "autonomous",
                        after_execute: "continue_agent",
                        continuation_goal: "汇总前端调研结论并输出开发文档",
                      }),
                    },
                  },
                ],
              },
            },
          ],
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      return res.end();
    }
    const lastTool = [...parsed.messages].reverse().find((m) => m.role === "tool");
    capturedWakeupToolMsg = String(lastTool?.content || "");
    res.write(
      `data: ${JSON.stringify({
        choices: [{ delta: { content: "已收到完整 9000 字调研并汇总完成。" } }],
      })}\n\n`,
    );
    res.write("data: [DONE]\n\n");
    res.end();
  });

  writeState(
    {
      root: home,
      git: "git",
      tools: { claude: fakeLongWorker },
      repositoryPaths: {},
      mounts: {
        "ws-39": {
          directory: wsDir,
          workspaceFile: path.join(wsDir, "requirement-d-039.code-workspace"),
        },
      },
      ai: { baseUrl: llm.origin, model: "glm-test", apiKey: "sk-test" },
    },
    home,
  );

  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });

  try {
    const turn = await fetch(`${address}/local/agent/sessions/s-opt/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "基于 @requirement-d-039 输出配送库销比开发文档",
        mentions: [{ type: "workspace", id: "ws-39", label: "requirement-d-039" }],
      }),
    });
    assert.equal(turn.status, 200);
    await turn.text();

    // 验证 @mention 预内联：首轮系统提示词已直接包含挂载仓库别名与本机就绪状态
    assert.match(
      capturedSystemPrompt,
      /application-platform-h5/,
      "@workspace 引用应预内联已挂载仓库别名，免去首轮冗余查询",
    );

    // 验证挂起播报：包含子任务角色与 continuation_goal，不再是纯泛化模板句
    const suspendMsg = messages.find((m) => m.role === "assistant");
    assert.match(String(suspendMsg?.content_md || ""), /H5 调研/);
    assert.match(String(suspendMsg?.content_md || ""), /汇总前端调研结论并输出开发文档/);

    // 等待自动唤醒完成
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && !capturedWakeupToolMsg) {
      await new Promise((r) => setTimeout(r, 80));
    }

    // 验证完整报告自动落盘到 .cwm/plans/
    const plansDir = path.join(wsDir, ".cwm", "plans");
    const planFiles = fs.existsSync(plansDir) ? fs.readdirSync(plansDir) : [];
    assert.ok(planFiles.length >= 1, "长调研回复应自动落盘到 .cwm/plans/");

    // 验证唤醒回传内容完整包含 4000 字之后的末尾标记，且携带只读无改动事实
    assert.match(
      capturedWakeupToolMsg,
      /TAIL_MARKER_BEYOND_4000_CHARS/,
      "唤醒观测必须拿到 4000 字之后的完整调研内容",
    );
    const parsedWakeup = JSON.parse(capturedWakeupToolMsg) as {
      all_workers_read_only_plan?: boolean;
      any_code_changes?: boolean;
    };
    assert.equal(parsedWakeup.all_workers_read_only_plan, true);
    assert.equal(parsedWakeup.any_code_changes, false);
  } finally {
    await app.close();
    await backend.close();
    await llm.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
