import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  completeChat,
  createFlightRecorder,
  EvidenceLedger,
  FileCheckpointer,
  GRAPH_END,
  GRAPH_START,
  readAgentXRayRun,
  runChatAgentTurn,
  runGroundedReflection,
  StateGraph,
  type ChatAgentTool,
  type RetryContext,
  type SearchableRepo,
} from "../../client/runtime/index.ts";
import { buildClient } from "../../client/server.ts";
import { writeState } from "../../client/state.ts";

function startHttpServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
) {
  return new Promise<{ origin: string; close: () => Promise<void> }>((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => handler(req, Buffer.concat(chunks).toString("utf8"), res));
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("unexpected address");
      resolve({
        origin: `http://127.0.0.1:${address.port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

test("P-19: 工具 JSON Schema 前置校验拦截非法参数，不执行业务函数并允许模型次轮自修", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-schema-guard-"));
  let llmRound = 0;
  let executedCount = 0;

  const llm = await startHttpServer((_req, _body, res) => {
    llmRound += 1;
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    if (llmRound === 1) {
      // Missing required 'release_date' and wrong type for 'limit'
      res.write(
        "data: " +
          JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_bad_1",
                      function: {
                        name: "query_release_plan",
                        arguments: JSON.stringify({ limit: "not-a-number" }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          }) +
          "\n\ndata: [DONE]\n\n",
      );
      res.end();
      return;
    }
    if (llmRound === 2) {
      res.write(
        "data: " +
          JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_good_2",
                      function: {
                        name: "query_release_plan",
                        arguments: JSON.stringify({ release_date: "2026-12-20", limit: 5 }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          }) +
          "\n\ndata: [DONE]\n\n",
      );
      res.end();
      return;
    }
    res.write(
      "data: " +
        JSON.stringify({
          choices: [
            { delta: { content: "参数修正后已查询到 2026-12-20 排期。" }, finish_reason: "stop" },
          ],
        }) +
        "\n\ndata: [DONE]\n\n",
    );
    res.end();
  });

  const recorder = createFlightRecorder({
    home,
    sessionId: "s-schema",
    kind: "chat",
    userPrompt: "查排期",
    model: "test-model",
  });

  const tools: ChatAgentTool[] = [
    {
      name: "query_release_plan",
      label: "查排期",
      category: "Releases",
      description: "按发布日期查排期",
      parameters: {
        type: "object",
        properties: {
          release_date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
          limit: { type: "integer", minimum: 1, maximum: 50 },
        },
        required: ["release_date"],
      },
      execute: async (args) => {
        executedCount += 1;
        return { summary: `命中 ${String(args.release_date)}`, data: { ok: true, args } };
      },
    },
  ];

  try {
    const result = await runChatAgentTurn({
      settings: { baseUrl: llm.origin, model: "test-model", apiKey: "sk-test" },
      system: "你是助手",
      history: [],
      userMessage: "查排期",
      tools,
      recorder,
      emit: () => undefined,
    });
    recorder.finish("succeeded");
    assert.equal(executedCount, 1, "首次非法参数绝不能触发 execute");
    assert.ok(result.content.includes("2026-12-20"));

    const detail = readAgentXRayRun(home, recorder.runId, { full: true });
    assert.ok(detail);
    const guardEv = detail.events.find(
      (ev) => ev.kind === "guardrail_event" && ev.data.rule === "P-19_tool_schema_validation",
    );
    assert.ok(guardEv, "透视台必须记录 P-19_tool_schema_validation");
    assert.ok(Array.isArray(guardEv.data.validationErrors));
    assert.equal((guardEv.data.validationErrors as unknown[]).length, 2);
  } finally {
    await llm.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("P-20: LLM 网关 429/502 瞬态错误触发指数退避自动重试，401 鉴权错误立即失败不重试", async () => {
  let attempts = 0;
  const retryEvents: RetryContext[] = [];
  const flakyServer = await startHttpServer((_req, _body, res) => {
    attempts += 1;
    if (attempts === 1) {
      res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "0" });
      res.end(JSON.stringify({ error: { message: "rate limited" } }));
      return;
    }
    if (attempts === 2) {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "bad gateway" } }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [{ message: { content: "退避重试后成功返回" }, finish_reason: "stop" }],
      }),
    );
  });

  let authAttempts = 0;
  const authErrorServer = await startHttpServer((_req, _body, res) => {
    authAttempts += 1;
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "invalid api key" } }));
  });

  try {
    const ok = await completeChat(
      { baseUrl: flakyServer.origin, model: "m-1", apiKey: "sk-1" },
      [{ role: "user", content: "hi" }],
      15_000,
      {
        maxRetries: 2,
        retryBaseDelayMs: 5,
        onRetry: (ctx) => retryEvents.push(ctx),
      },
    );
    assert.equal(attempts, 3);
    assert.equal(retryEvents.length, 2);
    assert.equal(retryEvents[0]?.status, 429);
    assert.equal(retryEvents[1]?.status, 502);
    assert.equal(ok.content, "退避重试后成功返回");

    await assert.rejects(
      completeChat(
        { baseUrl: authErrorServer.origin, model: "m-1", apiKey: "sk-bad" },
        [{ role: "user", content: "hi" }],
        15_000,
        { maxRetries: 2, retryBaseDelayMs: 5 },
      ),
      /HTTP 401/,
    );
    assert.equal(authAttempts, 1, "HTTP 401 绝不能触发重试");
  } finally {
    await flakyServer.close();
    await authErrorServer.close();
  }
});

test("P-21: 跨轮语义死循环检测在第 2 轮发纠偏告警，第 3 轮自动熔断并强制无工具收口", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-doom-loop-"));
  let llmRound = 0;
  let lastRoundHadTools = true;

  const llm = await startHttpServer((_req, body, res) => {
    llmRound += 1;
    const parsed = JSON.parse(body) as { tools?: unknown[] };
    lastRoundHadTools = Array.isArray(parsed.tools) && parsed.tools.length > 0;
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    if (lastRoundHadTools && llmRound <= 5) {
      res.write(
        "data: " +
          JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: `call_loop_${llmRound}`,
                      function: {
                        name: "search_requirements",
                        arguments: JSON.stringify({ keyword: "不存在的需求XYZ" }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          }) +
          "\n\ndata: [DONE]\n\n",
      );
      res.end();
      return;
    }
    res.write(
      "data: " +
        JSON.stringify({
          choices: [
            {
              delta: { content: "未能查到「不存在的需求XYZ」，已停止重复检索并汇报。" },
              finish_reason: "stop",
            },
          ],
        }) +
        "\n\ndata: [DONE]\n\n",
    );
    res.end();
  });

  const recorder = createFlightRecorder({
    home,
    sessionId: "s-doom",
    kind: "chat",
    userPrompt: "找不存在的需求XYZ",
    model: "test-model",
  });

  const tools: ChatAgentTool[] = [
    {
      name: "search_requirements",
      label: "查需求",
      category: "Requirements",
      description: "查需求",
      parameters: { type: "object", properties: { keyword: { type: "string" } } },
      execute: async () => ({ summary: "命中 0 条", data: { items: [], total: 0 } }),
    },
  ];

  try {
    const result = await runChatAgentTurn({
      settings: { baseUrl: llm.origin, model: "test-model", apiKey: "sk-test" },
      system: "你是助手",
      history: [],
      userMessage: "找不存在的需求XYZ",
      tools,
      recorder,
      emit: () => undefined,
    });
    recorder.finish("succeeded");

    assert.equal(llmRound, 4, "应在 R2 告警、R3 触发熔断、R4 摘除工具强制收口");
    assert.equal(lastRoundHadTools, false, "熔断收口轮必须摘除 tools");
    assert.ok(result.content.includes("已停止重复检索"));

    const detail = readAgentXRayRun(home, recorder.runId, { full: true });
    assert.ok(detail);
    const rules = detail.events
      .filter((ev) => ev.kind === "guardrail_event")
      .map((ev) => ev.data.rule);
    assert.ok(rules.includes("P-21_doom_loop_detected"));
    assert.ok(rules.includes("P-21_doom_loop_forced_close"));
  } finally {
    await llm.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("StateGraph + FileCheckpointer 支持条件边、HITL interruptBefore 暂停恢复、节点崩溃续跑与 /local/agent/checkpoints 查询", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-stategraph-"));
  const checkpointer = new FileCheckpointer<{
    stepLog: string[];
    risk: "high" | "low";
    approved: boolean;
    failOnce: boolean;
  }>(home);
  const recorder = createFlightRecorder({
    home,
    sessionId: "s-graph",
    kind: "skill",
    skillId: "release-flow",
    userPrompt: "演练 StateGraph 断点恢复",
    model: "workflow",
  });

  const graph = new StateGraph<{
    stepLog: string[];
    risk: "high" | "low";
    approved: boolean;
    failOnce: boolean;
  }>("release-approval-graph")
    .addNode("plan", (state) => ({ stepLog: [...state.stepLog, "plan"] }), {
      label: "规划发布步骤",
      role: "planner",
    })
    .addNode(
      "approve_deploy",
      (state) => {
        if (state.failOnce) {
          throw new Error("模拟节点网络闪断");
        }
        return { stepLog: [...state.stepLog, "approve_deploy"], approved: true };
      },
      { label: "高危审批执行", role: "executor" },
    )
    .addNode("fast_finish", (state) => ({ stepLog: [...state.stepLog, "fast_finish"] }), {
      label: "低风险快速收口",
      role: "workflow",
    })
    .addEdge(GRAPH_START, "plan")
    .addConditionalEdges(
      "plan",
      (state) => (state.risk === "high" ? "approve_deploy" : "fast_finish"),
      { approve_deploy: "approve_deploy", fast_finish: "fast_finish" },
    )
    .addEdge("approve_deploy", GRAPH_END)
    .addEdge("fast_finish", GRAPH_END);

  const app = await buildClient({ home, apiOrigin: "http://127.0.0.1:9" });

  try {
    // 1. Run with HITL interruptBefore=["approve_deploy"]
    const paused = await graph.invoke(
      { stepLog: [], risk: "high", approved: false, failOnce: true },
      {
        threadId: "thread-hitl-1",
        checkpointer,
        interruptBefore: ["approve_deploy"],
        recorder,
      },
    );
    assert.equal(paused.status, "interrupted");
    assert.equal(paused.interruptedAtNode, "approve_deploy");
    assert.deepEqual(paused.state.stepLog, ["plan"]);

    // 2. Resume past interrupt -> fails inside approve_deploy, persists failed checkpoint
    await assert.rejects(
      graph.invoke(
        { stepLog: [], risk: "high", approved: false, failOnce: true },
        {
          threadId: "thread-hitl-1",
          checkpointer,
          resume: true,
          recorder,
        },
      ),
      /模拟节点网络闪断/,
    );

    // 3. Resume from failed checkpoint with statePatch { failOnce: false } -> skips already-completed 'plan'!
    const finished = await graph.invoke(
      { stepLog: [], risk: "high", approved: false, failOnce: false },
      {
        threadId: "thread-hitl-1",
        checkpointer,
        resume: true,
        statePatch: { failOnce: false },
        recorder,
      },
    );
    recorder.finish("succeeded");
    assert.equal(finished.status, "completed");
    assert.equal(finished.state.approved, true);
    assert.deepEqual(
      finished.state.stepLog,
      ["plan", "approve_deploy"],
      "断点恢复绝不能重复执行已完成的 plan 节点",
    );

    // 4. Verify REST checkpoint endpoints + X-Ray graph_checkpoint events
    const listRes = await app.inject({ method: "GET", url: "/local/agent/checkpoints" });
    assert.equal(listRes.statusCode, 200);
    const listBody = listRes.json() as { items: Array<{ threadId: string; status: string }> };
    assert.equal(listBody.items.length, 1);
    assert.equal(listBody.items[0]?.threadId, "thread-hitl-1");
    assert.equal(listBody.items[0]?.status, "completed");

    const threadRes = await app.inject({
      method: "GET",
      url: "/local/agent/checkpoints/thread-hitl-1",
    });
    assert.equal(threadRes.statusCode, 200);
    const threadBody = threadRes.json() as { checkpoints: Array<{ status: string }> };
    assert.ok(threadBody.checkpoints.some((c) => c.status === "interrupted"));
    assert.ok(threadBody.checkpoints.some((c) => c.status === "failed"));
    assert.ok(threadBody.checkpoints.some((c) => c.status === "completed"));

    const xray = readAgentXRayRun(home, recorder.runId, { full: true });
    assert.ok(xray);
    const cpEvents = xray.events.filter((ev) => ev.kind === "graph_checkpoint");
    assert.ok(cpEvents.length >= 4, "透视台应记录完整 StateGraph Checkpoint 转移链");
  } finally {
    await app.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Evaluator/Critic 反思闭环：零未核验坐标短路免调用 LLM，检出幻觉坐标自动反思修订并通过二次复验", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-critic-"));
  const repoDir = path.join(home, "orders-ms");
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src", "RealOrder.java"), "class RealOrder {}\n", "utf8");

  const readyRepos: SearchableRepo[] = [
    {
      id: "repo-1",
      alias: "orders-ms",
      rootPath: repoDir,
      subpath: "",
      source: "repository",
      branch: "main",
      headSha: "abc1234",
      compareBranch: "production",
      isGitRepo: false,
      profile: null,
    },
  ];
  const ledger = new EvidenceLedger();
  ledger.record({
    repo: "orders-ms",
    path: "src/RealOrder.java",
    source: "slice",
    lineStart: 1,
    lineEnd: 20,
  });

  let criticCalls = 0;
  const llm = await startHttpServer((_req, _body, res) => {
    criticCalls += 1;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              content:
                "### 修订后结论\n- 真实入口：`orders-ms:src/RealOrder.java:L1-L20`\n- 其余环节未在本轮实读源码中确认。",
            },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 200, completion_tokens: 80 },
      }),
    );
  });

  const recorder = createFlightRecorder({
    home,
    sessionId: "s-critic",
    kind: "skill",
    skillId: "code-search",
    userPrompt: "分析订单入口",
    model: "critic-model",
  });

  try {
    // 1. Clean draft -> zero LLM calls!
    const clean = await runGroundedReflection({
      draftMarkdown: "真实入口：`orders-ms:src/RealOrder.java:L1-L20`",
      ledger,
      readyRepos,
      settings: { baseUrl: llm.origin, model: "critic-model", apiKey: "sk-1" },
      question: "订单入口",
      budget: { tokens: 0, deadline: Date.now() + 60_000, toolRounds: 1 },
      recorder,
    });
    assert.equal(criticCalls, 0);
    assert.equal(clean.reflectionsRun, 0);
    assert.equal(clean.finalUnverifiedCount, 0);

    // 2. Hallucinated draft -> Critic revises and eliminates unverified citation!
    const revised = await runGroundedReflection({
      draftMarkdown:
        "入口：`orders-ms:src/RealOrder.java:L1-L20`，下游调用 `orders-ms:src/FakeGhost.java:L10-L30`。",
      ledger,
      readyRepos,
      settings: { baseUrl: llm.origin, model: "critic-model", apiKey: "sk-1" },
      question: "订单入口",
      budget: { tokens: 0, deadline: Date.now() + 60_000, toolRounds: 1 },
      recorder,
    });
    recorder.finish("succeeded");

    assert.equal(criticCalls, 1);
    assert.equal(revised.reflectionsRun, 1);
    assert.equal(revised.initialUnverifiedCount, 1);
    assert.equal(revised.finalUnverifiedCount, 0);
    assert.equal(revised.improved, true);
    assert.ok(!revised.markdown.includes("FakeGhost.java"));

    const xray = readAgentXRayRun(home, recorder.runId, { full: true });
    assert.ok(xray);
    const reflEvents = xray.events.filter((ev) => ev.kind === "reflection_eval");
    assert.equal(reflEvents.length, 3, "应包含 1 次直接 PASS + 1 次触发修订 + 1 次修订后复验");
  } finally {
    await llm.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("跨会话长期记忆自动召回 + SQL 历史消息检索工具 + 透视台 memory_event 全链路记录", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-memory-e2e-"));
  let capturedSystemPrompt = "";
  let llmRound = 0;

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url === "/api/chats/s-mem") {
      return json(200, { id: "s-mem", title: "记忆验证", messages: [] });
    }
    if (req.method === "POST" && url === "/api/chats/s-mem/messages") {
      const parsed = JSON.parse(body) as { role: string; content_md: string };
      return json(201, {
        id: parsed.role === "assistant" ? "m-asst-mem" : "m-user-mem",
        role: parsed.role,
        content_md: parsed.content_md,
        action_cards: [],
      });
    }
    if (req.method === "GET" && url.startsWith("/api/chats/messages/search")) {
      return json(200, {
        query: "订单状态机",
        total: 1,
        items: [
          {
            message_id: "m-old-88",
            session_id: "s-prev",
            session_title: "上周状态机评审",
            seq: 4,
            role: "assistant",
            snippet: "订单状态机采用 PAID -> SHIPPED -> COMPLETED。",
            created_at: "2026-12-06T08:00:00Z",
          },
        ],
      });
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  const llm = await startHttpServer((_req, body, res) => {
    llmRound += 1;
    const parsed = JSON.parse(body) as { messages?: Array<{ role: string; content: string }> };
    if (llmRound === 1) {
      capturedSystemPrompt = parsed.messages?.find((m) => m.role === "system")?.content || "";
    }
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    if (llmRound === 1) {
      res.write(
        "data: " +
          JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_hist_1",
                      function: {
                        name: "search_chat_history",
                        arguments: JSON.stringify({ query: "订单状态机", limit: 5 }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          }) +
          "\n\ndata: [DONE]\n\n",
      );
      res.end();
      return;
    }
    res.write(
      "data: " +
        JSON.stringify({
          choices: [
            {
              delta: {
                content:
                  "已结合长期记忆和上周状态机评审记录，状态流转为 PAID -> SHIPPED -> COMPLETED。",
              },
              finish_reason: "stop",
            },
          ],
        }) +
        "\n\ndata: [DONE]\n\n",
    );
    res.end();
  });

  const app = await buildClient({ home, apiOrigin: backend.origin });
  writeState(
    {
      root: home,
      git: "git",
      tools: {},
      repositoryPaths: {},
      mounts: {},
      ai: { baseUrl: llm.origin, model: "glm-5.3-flash", apiKey: "sk-mem-test" },
    },
    home,
  );

  try {
    // 1. Seed a persistent long-term memory via REST API
    const saveRes = await app.inject({
      method: "POST",
      url: "/local/agent/memories",
      payload: {
        kind: "decision",
        title: "订单状态机核心规范",
        content: "orders-ms 订单状态机变更必须落审计流水表 order_state_log",
        tags: ["orders-ms", "订单状态机"],
        pinned: true,
      },
    });
    assert.equal(saveRes.statusCode, 201);

    // 2. Run a new chat turn and confirm long-term memory injection + search_chat_history execution
    const turnRes = await app.inject({
      method: "POST",
      url: "/local/agent/sessions/s-mem/turns",
      payload: { content: "帮我查一下上周定的订单状态机方案", mentions: [] },
    });
    assert.equal(turnRes.statusCode, 200);
    assert.ok(
      capturedSystemPrompt.includes("order_state_log"),
      "持久化的长期记忆必须自动召回并注入 System Prompt",
    );

    const xrayMatch = turnRes.body.match(/event: xray_run\ndata: (\{[^\n]+\})/);
    assert.ok(xrayMatch);
    const { runId } = JSON.parse(xrayMatch[1]!) as { runId: string };
    const detail = readAgentXRayRun(home, runId, { full: true });
    assert.ok(detail);
    const memEvents = detail.events.filter((ev) => ev.kind === "memory_event");
    assert.ok(memEvents.some((ev) => ev.data.phase === "recall"));
    assert.ok(memEvents.some((ev) => ev.data.phase === "history_search"));
  } finally {
    await app.close();
    await backend.close();
    await llm.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
