import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createFlightRecorder,
  listAgentXRayRuns,
  readAgentXRayRun,
  runAgentLoop,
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

test("Agent 全量透视台完整记录主对话报文（含原始 Authorization）、双版本工具返回与护栏，且密钥永不进后端", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-xray-home-"));
  const secretKey = "sk-xray-raw-header-visible-locally";
  const backendBodies: string[] = [];
  const hugeItemMarker = "XRAY_UNTRUNCATED_TAIL_MARKER_ITEM_39";
  const bigRequirements = Array.from({ length: 40 }, (_, idx) => ({
    id: `req-big-${idx}`,
    key: `#99${String(idx).padStart(3, "0")}`,
    title: `超大正文需求 ${idx}`,
    status: "active",
    content_md: (idx === 39 ? `${hugeItemMarker} ` : "") + `需求 ${idx} 正文_`.repeat(120),
    acceptance_items: [{ content: "验收项1" }],
    repositories: [],
  }));
  let llmRound = 0;

  const backend = await startHttpServer((req, body, res) => {
    backendBodies.push(body);
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url === "/api/chats/s-xray") {
      return json(200, {
        id: "s-xray",
        title: "透视测试会话",
        messages: [
          { id: "m-old-1", role: "user", content_md: "历史消息一", action_cards: [] },
          { id: "m-old-2", role: "assistant", content_md: "历史回复一", action_cards: [] },
        ],
      });
    }
    if (req.method === "POST" && url === "/api/chats/s-xray/messages") {
      const parsed = JSON.parse(body) as { role: string; content_md: string };
      return json(201, {
        id: parsed.role === "assistant" ? "m-asst-99" : "m-user-98",
        role: parsed.role,
        content_md: parsed.content_md,
        action_cards: [],
      });
    }
    if (req.method === "GET" && url.startsWith("/api/requirements")) {
      return json(200, {
        items: bigRequirements,
        total: bigRequirements.length,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && url.startsWith("/api/releases")) {
      return json(200, { items: [], total: 0, page: 1, page_size: 100 });
    }
    if (req.method === "GET" && url.startsWith("/api/workspaces")) {
      return json(200, { items: [], total: 0, page: 1, page_size: 100 });
    }
    if (req.method === "GET" && url.startsWith("/api/repositories")) {
      return json(200, { items: [], total: 0, page: 1, page_size: 100 });
    }
    return json(404, { message: "not found: " + url });
  });

  const llm = await startHttpServer((_req, _body, res) => {
    llmRound += 1;
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    if (llmRound === 1) {
      res.write(
        "data: " +
          JSON.stringify({
            choices: [
              {
                delta: {
                  reasoning_content: "第一轮先调用 search_requirements 查 #99001。",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_big_1",
                      function: {
                        name: "search_requirements",
                        arguments: JSON.stringify({
                          keyword: "超大正文需求",
                          include_content: true,
                        }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 1200, completion_tokens: 95 },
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
                reasoning_content: "已拿到需求结果（虽然超长截断，但足以总结）。",
                content: "已查询到需求 #99001「超大正文需求」。",
              },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 9500, completion_tokens: 140 },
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
      ai: { baseUrl: llm.origin, model: "glm-5.3-flash", apiKey: secretKey },
    },
    home,
  );

  try {
    const turnRes = await app.inject({
      method: "POST",
      url: "/local/agent/sessions/s-xray/turns",
      payload: { content: "帮我查一下 #99001 需求正文", mentions: [] },
    });
    assert.equal(turnRes.statusCode, 200);
    const xrayMatch = turnRes.body.match(/event: xray_run\ndata: (\{[^\n]+\})/);
    assert.ok(xrayMatch, "SSE 必须发出 xray_run 事件");
    const { runId } = JSON.parse(xrayMatch[1]!) as { runId: string };
    assert.ok(runId);

    // Confirm API key never reached backend
    for (const rawBody of backendBodies) {
      assert.ok(!rawBody.includes(secretKey), "AI API Key 绝不能发送到后端 FastAPI");
    }

    // List runs
    const listRes = await app.inject({
      method: "GET",
      url: "/local/agent/runs?sessionId=s-xray&includeLegacy=0",
    });
    assert.equal(listRes.statusCode, 200);
    const listed = listRes.json() as {
      items: Array<{ runId: string; messageId?: string; status: string }>;
      maxRuns: number;
    };
    assert.equal(listed.maxRuns, 500);
    assert.equal(listed.items.length, 1);
    assert.equal(listed.items[0]?.runId, runId);
    assert.equal(listed.items[0]?.messageId, "m-asst-99");
    assert.equal(listed.items[0]?.status, "succeeded");

    // Full run detail
    const detailRes = await app.inject({
      method: "GET",
      url: `/local/agent/runs/${encodeURIComponent(runId)}?full=1`,
    });
    assert.equal(detailRes.statusCode, 200);
    const detail = detailRes.json() as {
      run: { stats: { llmCalls: number; toolCalls: number; guardrails: number } };
      events: Array<{
        seq: number;
        kind: string;
        round?: number;
        source?: { file: string; fn: string };
        data: Record<string, unknown>;
      }>;
    };
    assert.equal(detail.run.stats.llmCalls, 2);
    assert.equal(detail.run.stats.toolCalls, 1);
    assert.ok(detail.run.stats.guardrails >= 1);

    // Every single event must carry exact source { file, fn }
    for (const ev of detail.events) {
      assert.ok(
        ev.source?.file && ev.source?.fn,
        `事件 #${ev.seq} (${ev.kind}) 必须标明代码位置 source`,
      );
    }

    const budgetEv = detail.events.find((e) => e.kind === "budget_tick");
    assert.ok(budgetEv, "应记录主对话 budget_tick");
    assert.equal(budgetEv.data.maxRounds, 30, "主对话四维预算最大轮次上限必须已调整为 30");
    assert.equal(budgetEv.data.maxToolCallsPerRound, 8, "单轮工具扇出上限保持 8");

    const ctxEv = detail.events.find((e) => e.kind === "context_assembled");
    assert.ok(ctxEv, "应记录 context_assembled");
    assert.equal(ctxEv.source?.file, "frontend/client/agent-routes.ts");
    assert.equal(ctxEv.data.totalHistoryMessages, 2);

    const req1 = detail.events.find((e) => e.kind === "llm_request" && e.round === 1);
    assert.ok(req1, "应记录 Round 1 llm_request");
    const req1Headers = req1.data.headers as Record<string, string>;
    assert.equal(
      req1Headers.Authorization,
      `Bearer ${secretKey}`,
      "按用户要求，本机透视台 0 过滤保留原始 Authorization 头",
    );

    const toolEv = detail.events.find((e) => e.kind === "tool_execution");
    assert.ok(toolEv, "应记录 tool_execution");
    assert.equal(toolEv.data.truncated, true);
    assert.ok(Number(toolEv.data.rawChars) > 28_000, "应保留工具未截断原始返回字节数");
    assert.ok(
      String(toolEv.data.modelVisibleContent).includes('"truncated":true'),
      "同时应保留喂回给模型的合法 JSON 截断包装体",
    );

    const guardrailEv = detail.events.find(
      (e) => e.kind === "guardrail_event" && e.data.rule === "P-01_tool_output_json_truncation",
    );
    assert.ok(guardrailEv, "触发 P-01 截断时必须记录 guardrail_event");

    // Raw download endpoint
    const rawRes = await app.inject({
      method: "GET",
      url: `/local/agent/runs/${encodeURIComponent(runId)}/raw`,
    });
    assert.equal(rawRes.statusCode, 200);
    assert.ok(rawRes.body.includes(hugeItemMarker), "原始 JSONL 导出必须 0 截断保留全部字节");

    // Stream replay endpoint
    const streamRes = await app.inject({
      method: "GET",
      url: `/local/agent/runs/${encodeURIComponent(runId)}/stream`,
    });
    assert.equal(streamRes.statusCode, 200);
    assert.ok(streamRes.body.includes("event: xray_meta"));
    assert.ok(streamRes.body.includes("event: xray_event"));
    assert.ok(streamRes.body.includes("event: xray_done"));

    // Clear cache endpoint
    const clearRes = await app.inject({ method: "DELETE", url: "/local/agent/runs" });
    assert.equal(clearRes.statusCode, 200);
    assert.equal((clearRes.json() as { deletedRuns: number }).deletedRuns, 1);
  } finally {
    await app.close();
    await llm.close();
    await backend.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("FlightRecorder 支持 FIFO 上限清理，且只读兼容历史 code-search / reviews 旧 trace.jsonl", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-xray-legacy-"));
  try {
    // Write legacy code-search trace
    const csDir = path.join(home, "code-search", "legacy-cs-1");
    fs.mkdirSync(csDir, { recursive: true });
    fs.writeFileSync(
      path.join(csDir, "trace.jsonl"),
      [
        JSON.stringify({
          seq: 1,
          at: "2026-12-10T03:54:00.000Z",
          type: "prompt",
          model: "glm-5.3-flash",
          system: "coord sys",
          user: JSON.stringify({ question: "梳理旧轨迹建品入口" }),
          tokensIn: 1000,
        }),
        JSON.stringify({
          seq: 2,
          at: "2026-12-10T03:54:05.000Z",
          type: "thinking",
          content: "思考如何搜索建品入口",
        }),
        JSON.stringify({
          seq: 3,
          at: "2026-12-10T03:54:06.000Z",
          type: "tool",
          name: "search_code",
          args: { query: "addBasGoods" },
          result: { matches: ["a.java"], truncated: false },
          resultSummary: "1 条",
          durationMs: 42,
        }),
        JSON.stringify({
          seq: 4,
          at: "2026-12-10T03:54:10.000Z",
          type: "response",
          content: "最终旧轨迹结论",
          tokensOut: 320,
          parsed: true,
        }),
      ].join("\n") + "\n",
    );

    // Create 3 recorder runs with maxRuns = 2 -> oldest should be FIFO cleaned
    const r1 = createFlightRecorder({
      home,
      sessionId: "s-fifo",
      kind: "chat",
      userPrompt: "run 1",
      model: "demo",
      maxRuns: 2,
    });
    r1.finish("succeeded");
    const r2 = createFlightRecorder({
      home,
      sessionId: "s-fifo",
      kind: "chat",
      userPrompt: "run 2",
      model: "demo",
      maxRuns: 2,
    });
    r2.finish("succeeded");
    const r3 = createFlightRecorder({
      home,
      sessionId: "s-fifo",
      kind: "chat",
      userPrompt: "run 3",
      model: "demo",
      maxRuns: 2,
    });
    r3.finish("succeeded");

    assert.equal(fs.existsSync(r1.filePath), false, "超出 maxRuns 的最旧档案应被 FIFO 清理");
    assert.equal(fs.existsSync(r2.filePath), true);
    assert.equal(fs.existsSync(r3.filePath), true);

    const runs = listAgentXRayRuns(home, { includeLegacy: true });
    assert.equal(runs.filter((r) => r.source === "recorder").length, 2);
    const legacy = runs.find((r) => r.runId === "legacy:code-search:legacy-cs-1");
    assert.ok(legacy, "应扫描到历史 code-search trace.jsonl");
    assert.equal(legacy.userPrompt, "梳理旧轨迹建品入口");

    const legacyDetail = readAgentXRayRun(home, legacy.runId, { full: true });
    assert.ok(legacyDetail);
    assert.equal(legacyDetail.events.length, 4);
    assert.equal(legacyDetail.events[2]?.kind, "tool_execution");
    assert.equal(
      legacyDetail.events[2]?.source?.file,
      "frontend/client/skills/shared-tools/code-search-tools.ts",
      "历史旧 trace 也必须推导出精确的代码位置 source",
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("runAgentLoop 接入 FlightRecorder 记录重复调用去重、过场清零与预算强制收口", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-xray-loop-"));
  let round = 0;
  const llm = await startHttpServer((_req, _body, res) => {
    round += 1;
    res.writeHead(200, { "Content-Type": "application/json" });
    if (round === 1) {
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                content: "发起第一波查询：",
                tool_calls: [
                  { id: "c1", function: { name: "ping", arguments: '{"x":1}' } },
                  { id: "c2", function: { name: "ping", arguments: '{"x":1}' } },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 30 },
        }),
      );
      return;
    }
    res.end(
      JSON.stringify({
        choices: [
          {
            finish_reason: "stop",
            message: { content: "最终收口结论" },
          },
        ],
        usage: { prompt_tokens: 220, completion_tokens: 20 },
      }),
    );
  });

  try {
    const recorder = createFlightRecorder({
      home,
      sessionId: "s-loop",
      kind: "skill",
      skillId: "code-search",
      userPrompt: "loop test",
      model: "demo",
    });
    const outcome = await runAgentLoop({
      settings: { baseUrl: llm.origin, model: "demo", apiKey: "sk-loop-raw" },
      system: "sys",
      user: "usr",
      tools: [
        {
          name: "ping",
          description: "ping",
          parameters: { type: "object", properties: { x: { type: "number" } } },
          execute: async () => ({ ok: true }),
        },
      ],
      budget: {
        tokens: 0,
        deadline: Date.now() + 30_000,
        toolRounds: 0,
        maxToolRounds: 1,
      },
      trace: () => undefined,
      recorder,
      agentMeta: { agentId: "coordinator" },
    });
    recorder.finish("succeeded");
    assert.equal(outcome.content, "最终收口结论");

    const detail = readAgentXRayRun(home, recorder.runId, { full: true });
    assert.ok(detail);
    const rules = detail.events
      .filter((e) => e.kind === "guardrail_event")
      .map((e) => String(e.data.rule));
    assert.ok(rules.includes("P-15_tool_round_preamble_cleared"));
    assert.ok(rules.includes("P-06_duplicate_tool_call_reused"));
    assert.ok(rules.includes("P-15_forced_close"));
  } finally {
    await llm.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Phase 2: Sub-Agent 内部全链路、按仓防重派护栏、分支审查幻觉拦截与 push-plan 原始报文全记录", async () => {
  const { createAnalyzeReposBatchTool } =
    await import("../../client/skills/builtin/code-search/repo-worker.ts");
  const { runBranchReview } = await import("../../client/skills/builtin/branch-review/skill.ts");
  const { suggestPushPlan } = await import("../../client/skills/builtin/push-plan/skill.ts");
  const { EvidenceLedger } = await import("../../client/runtime/index.ts");

  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-xray-p2-"));
  const repoDir = path.join(home, "repo-orders");
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, "src", "OrderService.java"),
    "public class OrderService { void createOrder() {} }\n",
  );

  let mode: "worker" | "branch" | "push" = "worker";
  let workerCalls = 0;
  const llm = await startHttpServer((_req, _body, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    if (mode === "worker") {
      workerCalls += 1;
      if (workerCalls === 1) {
        res.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  reasoning_content: "先读取 OrderService.java 源码切片。",
                  content: "",
                  tool_calls: [
                    {
                      id: "wc1",
                      function: {
                        name: "read_code_slice",
                        arguments: JSON.stringify({
                          path: "src/OrderService.java",
                          start_line: 1,
                          end_line: 20,
                        }),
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
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: {
                content: JSON.stringify({
                  summary: "订单域负责创建订单",
                  entrypoints: [
                    { name: "createOrder", coordinate: "orders-ms:src/OrderService.java:L1-L1" },
                  ],
                  steps: [
                    {
                      stage: "创建",
                      detail: "写入订单",
                      coordinate: "orders-ms:src/OrderService.java:L1-L1",
                    },
                  ],
                  inboundContracts: [],
                  outboundContracts: [
                    { protocol: "mq", target: "ORDER_CREATED", detail: "发订单事件" },
                  ],
                  dataModels: ["t_order"],
                  openQuestions: [],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 500, completion_tokens: 80 },
        }),
      );
      return;
    }
    if (mode === "branch") {
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: {
                content: JSON.stringify({
                  summary: "检查完成",
                  findings: [
                    {
                      repository: "orders-ms",
                      branch: "feat/a",
                      kind: "risk",
                      severity: "high",
                      message: "合法 SHA 但带绝对路径",
                      evidence: {
                        shas: ["abc1234"],
                        files: ["/etc/passwd", "src/OrderService.java"],
                      },
                    },
                    {
                      repository: "orders-ms",
                      branch: "feat/a",
                      kind: "mismatch",
                      severity: "medium",
                      message: "编造的 SHA 应被白名单拦截",
                      evidence: { shas: ["deadbeef"] },
                    },
                  ],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 200, completion_tokens: 60 },
        }),
      );
      return;
    }
    res.end(
      JSON.stringify({
        choices: [
          {
            finish_reason: "stop",
            message: {
              content:
                '```json\n{"wiki":"https://wiki.test/1","scripts":"ALTER TABLE t ADD c INT;","configs":"flag=true"}\n```',
            },
          },
        ],
        usage: { prompt_tokens: 180, completion_tokens: 45 },
      }),
    );
  });

  try {
    // 1. Multi-agent Sub-Agent internal trace + P-16 revisit guard
    const rec1 = createFlightRecorder({
      home,
      sessionId: "s-p2",
      kind: "skill",
      skillId: "code-search",
      userPrompt: "梳理订单链路",
      model: "demo",
    });
    const ledger = new EvidenceLedger();
    const batchTool = createAnalyzeReposBatchTool({
      settings: { baseUrl: llm.origin, model: "demo", apiKey: "sk-subagent-raw" },
      readyRepos: [
        {
          id: "r1",
          alias: "orders-ms",
          rootPath: repoDir,
          subpath: "",
          source: "repository",
          branch: "production",
          headSha: "abc1234",
          compareBranch: "production",
          isGitRepo: false,
          profile: null,
        },
      ],
      parentBudget: {
        tokens: 0,
        deadline: Date.now() + 180_000,
        toolRounds: 0,
        maxTokens: 200_000,
        maxToolRounds: 20,
      },
      globalLedger: ledger,
      recorder: rec1,
      parentAgentId: "coordinator",
      emitStep: { start: () => undefined, update: () => undefined, done: () => undefined },
    });
    await batchTool.execute({ tasks: [{ repo: "orders-ms", objective: "查创建订单" }] });
    await batchTool.execute({ tasks: [{ repo: "orders-ms", objective: "换词重查订单" }] });
    rec1.finish("succeeded");

    const d1 = readAgentXRayRun(home, rec1.runId, { full: true });
    assert.ok(d1);
    const workerStart = d1.events.find(
      (e) => e.kind === "subagent_lifecycle" && e.data.phase === "start",
    );
    assert.ok(workerStart);
    assert.equal(workerStart.wave, 1);
    assert.equal(workerStart.parentAgentId, "coordinator");
    assert.ok(workerStart.agentId.startsWith("worker:orders-ms#w1-"));
    const workerTool = d1.events.find(
      (e) => e.kind === "tool_execution" && e.agentId === workerStart.agentId,
    );
    assert.ok(workerTool, "Sub-Agent 内部工具调用必须带完整 agentId 写入透视记录");
    assert.equal(workerTool.data.name, "read_code_slice");
    const revisitGuard = d1.events.find(
      (e) => e.kind === "guardrail_event" && e.data.rule === "P-16_repo_revisit_or_quota_skipped",
    );
    assert.ok(revisitGuard, "第二次重复派发同仓应记录 P-16 护栏事件");

    // 2. branch-review hallucination filter telemetry
    mode = "branch";
    const rec2 = createFlightRecorder({
      home,
      sessionId: "s-p2",
      kind: "skill",
      skillId: "branch-review",
      userPrompt: "审查分支",
      model: "demo",
    });
    const br = await runBranchReview({
      settings: { baseUrl: llm.origin, model: "demo", apiKey: "sk-br-raw" },
      input: {
        versionName: "V1.0.0",
        production: "production",
        staging: "staging",
        repositories: [
          {
            id: "r1",
            alias: "orders-ms",
            branches: [{ name: "feat/a", commits: [], requirements: [] }],
            nonVersionEntries: [],
          },
        ],
      },
      tools: [],
      allowed: new Set(["abc1234"]),
      traceFile: path.join(home, "br-trace.jsonl"),
      secretPaths: [home],
      recorder: rec2,
    });
    rec2.finish("succeeded");
    assert.equal(br.findings.length, 1);
    const d2 = readAgentXRayRun(home, rec2.runId, { full: true });
    assert.ok(d2);
    const filterEv = d2.events.find(
      (e) =>
        e.kind === "guardrail_event" && e.data.rule === "P-08_branch_review_hallucination_filter",
    );
    assert.ok(filterEv, "branch-review 必须记录被过滤的幻觉项与越界路径");
    assert.equal(filterEv.data.rejectedCount, 1);
    assert.equal((filterEv.data.strippedAbsoluteFiles as unknown[]).length, 1);

    // 3. push-plan wire + JSON extract
    mode = "push";
    const rec3 = createFlightRecorder({
      home,
      sessionId: "s-p2",
      kind: "skill",
      skillId: "push-plan",
      userPrompt: "生成推送计划",
      model: "demo",
    });
    const pp = await suggestPushPlan(
      { baseUrl: llm.origin, model: "demo", apiKey: "sk-push-raw" },
      {
        projectName: "ERP",
        versionName: "V1.0.0",
        versionType: "小版本",
        releaseDate: "2026-12-20",
        requirements: [{ key: "#1", title: "需求1", contentMd: "内容" }],
        repositories: [{ alias: "orders-ms", branches: ["feat/a"] }],
      },
      undefined,
      undefined,
      rec3,
    );
    rec3.finish("succeeded");
    assert.equal(pp.wiki, "https://wiki.test/1");
    const d3 = readAgentXRayRun(home, rec3.runId, { full: true });
    assert.ok(d3);
    assert.ok(d3.events.some((e) => e.kind === "llm_request"));
    assert.ok(
      d3.events.some(
        (e) => e.kind === "guardrail_event" && e.data.rule === "P-08_push_plan_json_extract",
      ),
    );
  } finally {
    await llm.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Phase 2: TaskPlan 执行记录 $task:* 绑定解析与排期暂停确认门禁到本机 action 透视档案", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-xray-action-"));
  const cardState: Record<string, unknown> = {
    id: "card-plan-1",
    session_id: "s-act",
    message_id: "m-act-1",
    intent: "task_plan",
    title: "创建需求并排期",
    status: "pending",
    payload: {
      summary: "先建需求再排期",
      tasks: [
        {
          id: "t1",
          intent: "create_requirement",
          title: "创建需求 #50001",
          depends_on: [],
          payload: {
            key: "#50001",
            title: "限流策略",
            content_md: "内容",
            acceptance_items: [],
            repositories: [],
          },
          preview: {},
          status: "pending",
          result: {},
          error_message: "",
        },
        {
          id: "t2",
          intent: "schedule_requirement",
          title: "排期 #50001 → 2026-12-25",
          depends_on: ["t1"],
          payload: { requirement_ref: "$task:t1", release_date: "2026-12-25", token: "" },
          preview: {},
          status: "pending",
          result: {},
          error_message: "",
        },
      ],
    },
    preview: {},
    result: {},
    error_message: "",
  };

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url === "/api/chats/actions/card-plan-1") {
      return json(200, cardState);
    }
    if (req.method === "PATCH" && url === "/api/chats/actions/card-plan-1") {
      Object.assign(cardState, JSON.parse(body));
      return json(200, cardState);
    }
    if (req.method === "POST" && url === "/api/requirements") {
      return json(201, { id: "req-created-50001", key: "#50001", title: "限流策略" });
    }
    if (
      req.method === "GET" &&
      url.startsWith("/api/requirements/req-created-50001/schedule-preview")
    ) {
      return json(200, { summary: "将合入 V1.9.30", token: "tok-preview-1", changes: [] });
    }
    return json(404, { message: "not found: " + url });
  });

  const app = await buildClient({ home, apiOrigin: backend.origin });
  try {
    const execRes = await app.inject({
      method: "POST",
      url: "/local/agent/actions/card-plan-1/execute",
      payload: {},
    });
    assert.equal(execRes.statusCode, 200);

    const runs = listAgentXRayRuns(home, { sessionId: "s-act", includeLegacy: false });
    assert.equal(runs.length, 1);
    assert.equal(runs[0]?.kind, "action");
    assert.equal(runs[0]?.actionCardId, "card-plan-1");
    assert.equal(runs[0]?.messageId, "m-act-1");

    const detail = readAgentXRayRun(home, runs[0]!.runId, { full: true });
    assert.ok(detail);
    const bindEv = detail.events.find(
      (e) => e.kind === "action_execution" && e.data.phase === "resolve_bindings",
    );
    assert.ok(bindEv, "应记录 $task:t1 参数替换前后对比");
    assert.equal(bindEv.source?.file, "frontend/client/agent-action-executor.ts");
    assert.equal(bindEv.source?.fn, "resolveUpstreamBindingsForTask");
    assert.equal(
      (bindEv.data.afterPayload as { requirement_id?: string }).requirement_id,
      "req-created-50001",
    );
    const gateEv = detail.events.find(
      (e) => e.kind === "guardrail_event" && e.data.rule === "P-10_task_plan_schedule_preview_gate",
    );
    assert.ok(gateEv, "排期前自动暂停拉取实时预览应记录 HITL 门禁事件");
  } finally {
    await app.close();
    await backend.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
