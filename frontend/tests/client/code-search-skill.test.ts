import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildClient } from "../../client/server.ts";
import { extractFollowUpAnchor } from "../../client/skills/builtin/code-search/skill.ts";
import { writeState } from "../../client/state.ts";

function git(cwd: string, args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function createTempGitRepo(base: string, alias: string, files: Record<string, string>) {
  const dir = path.join(base, alias);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-b", "production"]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "init"]);
  return dir;
}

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

test("/code-search 多仓波次式 Sub-Agent 跨跳追踪、单仓失败隔离、证据账本防幻觉与密钥不进后端", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-code-search-e2e-"));
  const goodsDir = createTempGitRepo(home, "supply-goods-ms", {
    "src/PrepackService.java": [
      "package com.erp.goods;",
      "// 预包装商品主数据与发布",
      '@TableName("bas_goods_prepack")',
      "public class PrepackService {",
      '  @PostMapping("/api/prepack/publish")',
      "  public void publishPrepack() {",
      '    mq.syncSend("GOODS_PREPACK_SYNC", msg);',
      "  }",
      "}",
    ].join("\n"),
  });
  const wmsDir = createTempGitRepo(home, "wms-ms", {
    "src/PrepackConsumer.java": [
      "package com.erp.wms;",
      '@RocketMQMessageListener(topic = "GOODS_PREPACK_SYNC")',
      "public class PrepackConsumer {",
      "  public void onMessage() { /* 更新预包装库存 */ }",
      "}",
    ].join("\n"),
  });
  const webDir = createTempGitRepo(home, "erp-web", {
    "src/pages/PrepackPage.tsx": [
      "export async function submitPrepack() {",
      '  return axios.post("/api/prepack/publish", {});',
      "}",
    ].join("\n"),
  });
  const orderDir = createTempGitRepo(home, "order-ms", {
    "src/OrderPrepackHandler.java": [
      "package com.erp.order;",
      "public class OrderPrepackHandler {",
      "  // 消费库存回调并创建预包装履约单",
      '  String topic = "WMS_PREPACK_READY";',
      "}",
    ].join("\n"),
  });

  const backendBodies: string[] = [];
  const persistedMessages: Array<Record<string, unknown>> = [];

  const repositories = [
    {
      id: "r-goods",
      alias: "supply-goods-ms",
      commit_compare_branch: "production",
      ai_summary_json: JSON.stringify({
        domain: "商品主数据",
        role: "domain-service",
        summary: "管理商品与预包装定义",
        matchTerms: ["prepack", "goods"],
        matchHints: { strong: ["预包装商品", "商品主数据"], weak: [] },
      }),
    },
    {
      id: "r-wms",
      alias: "wms-ms",
      commit_compare_branch: "production",
      ai_summary_json: JSON.stringify({
        domain: "仓储库存",
        role: "domain-service",
        summary: "管理仓内加工与库存",
        matchTerms: ["wms", "inventory"],
        matchHints: { strong: ["库存", "仓储"], weak: [] },
      }),
    },
    {
      id: "r-web",
      alias: "erp-web",
      commit_compare_branch: "main",
      ai_summary_json: JSON.stringify({
        domain: "ERP 管理后台",
        role: "frontend",
        summary: "ERP 运营前端页面",
        matchTerms: ["PrepackPage"],
        matchHints: { strong: ["前端页面"], weak: [] },
      }),
    },
    {
      id: "r-order",
      alias: "order-ms",
      commit_compare_branch: "production",
      ai_summary_json: "",
    },
    {
      id: "r-pos",
      alias: "pos-ms",
      commit_compare_branch: "production",
      ai_summary_json: JSON.stringify({
        domain: "门店收银",
        role: "domain-service",
        summary: "门店 POS 售卖",
        matchTerms: ["pos"],
        matchHints: { strong: ["门店"], weak: [] },
      }),
    },
  ];

  const backend = await startHttpServer((req, body, res) => {
    backendBodies.push(body);
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url.startsWith("/api/repositories")) {
      return json(200, {
        items: repositories,
        total: repositories.length,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && url === "/api/chats/s-cs") {
      return json(200, { id: "s-cs", title: "新对话", messages: [] });
    }
    if (req.method === "PATCH" && url === "/api/chats/s-cs") {
      return json(200, { id: "s-cs", title: "预包装商品全链路" });
    }
    if (req.method === "POST" && url === "/api/chats/s-cs/messages") {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      if (parsed.role === "assistant") persistedMessages.push(parsed);
      return json(201, { id: "m-cs", ...parsed, action_cards: [] });
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  // Mock LLM handles both Coordinator and per-repo Sub-Agent loops.
  const workerReposSeen: string[] = [];
  let coordinatorTurn = 0;
  let wmsWorkerStep = 0;

  const llm = await startHttpServer((_req, body, res) => {
    const reqObj = JSON.parse(body) as {
      messages: Array<{ role: string; content: string }>;
      tools?: Array<{ function: { name: string } }>;
    };
    const systemText = reqObj.messages[0]?.content || "";
    const userText = reqObj.messages[1]?.content || "";
    const hasToolReply = reqObj.messages.some((m) => m.role === "tool");

    const replyJson = (message: Record<string, unknown>) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message }],
          usage: { prompt_tokens: 120, completion_tokens: 45 },
        }),
      );
    };

    // Repo Sub-Agent requests
    if (systemText.includes("单仓库源码分析 Sub-Agent")) {
      const taskObj = JSON.parse(userText) as { repo: { alias: string } };
      const alias = taskObj.repo.alias;
      workerReposSeen.push(alias);

      if (alias === "erp-web") {
        // Simulate transient single-repo failure to verify failure isolation
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "mock single repo error" }));
        return;
      }

      if (alias === "supply-goods-ms") {
        if (!hasToolReply) {
          return replyJson({
            content: "",
            tool_calls: [
              {
                id: "w-goods-1",
                function: {
                  name: "read_code_slice",
                  arguments: JSON.stringify({
                    path: "src/PrepackService.java",
                    start_line: 1,
                    end_line: 20,
                  }),
                },
              },
            ],
          });
        }
        return replyJson({
          content: JSON.stringify({
            summary: "管理预包装商品发布并发送 GOODS_PREPACK_SYNC 消息",
            entrypoints: [
              {
                name: "POST /api/prepack/publish",
                coordinate: "supply-goods-ms:src/PrepackService.java:L5-L8",
              },
            ],
            steps: [
              {
                stage: "商品发布",
                detail: "落表 bas_goods_prepack 后发送 MQ",
                coordinate: "supply-goods-ms:src/PrepackService.java:L3-L8",
              },
            ],
            inboundContracts: [
              { protocol: "http", target: "/api/prepack/publish", detail: "前端调用" },
            ],
            outboundContracts: [
              {
                protocol: "mq",
                target: "GOODS_PREPACK_SYNC",
                detail: "通知下游仓储",
                coordinate: "supply-goods-ms:src/PrepackService.java:L7-L7",
              },
            ],
            dataModels: ["bas_goods_prepack"],
            openQuestions: ["下游谁消费 GOODS_PREPACK_SYNC"],
          }),
        });
      }

      if (alias === "wms-ms") {
        wmsWorkerStep += 1;
        if (!hasToolReply && wmsWorkerStep === 1) {
          return replyJson({
            content: "",
            tool_calls: [
              {
                id: "w-wms-1",
                function: {
                  name: "read_code_slice",
                  arguments: JSON.stringify({
                    path: "src/PrepackConsumer.java",
                    start_line: 1,
                    end_line: 10,
                  }),
                },
              },
            ],
          });
        }
        return replyJson({
          content: JSON.stringify({
            summary: "消费 GOODS_PREPACK_SYNC 并更新预包装库存",
            entrypoints: [
              { name: "PrepackConsumer", coordinate: "wms-ms:src/PrepackConsumer.java:L2-L4" },
            ],
            steps: [
              {
                stage: "库存入库",
                detail: "监听 MQ 落库存",
                coordinate: "wms-ms:src/PrepackConsumer.java:L2-L5",
              },
            ],
            inboundContracts: [
              { protocol: "mq", target: "GOODS_PREPACK_SYNC", detail: "接收商品同步" },
            ],
            outboundContracts: [
              { protocol: "mq", target: "WMS_PREPACK_READY", detail: "通知履约单" },
            ],
            dataModels: [],
            openQuestions: [],
          }),
        });
      }

      if (alias === "order-ms") {
        if (!hasToolReply) {
          return replyJson({
            content: "",
            tool_calls: [
              {
                id: "w-order-1",
                function: {
                  name: "read_code_slice",
                  arguments: JSON.stringify({
                    path: "src/OrderPrepackHandler.java",
                    start_line: 1,
                    end_line: 10,
                  }),
                },
              },
            ],
          });
        }
        return replyJson({
          content: JSON.stringify({
            summary: "接收 WMS_PREPACK_READY 触发预包装履约单",
            entrypoints: [
              {
                name: "OrderPrepackHandler",
                coordinate: "order-ms:src/OrderPrepackHandler.java:L2-L5",
              },
            ],
            steps: [],
            inboundContracts: [
              { protocol: "mq", target: "WMS_PREPACK_READY", detail: "消费仓储就绪消息" },
            ],
            outboundContracts: [],
            dataModels: [],
            openQuestions: [],
          }),
        });
      }
    }

    // Coordinator turns: Wave 1 (3 repos including failing erp-web) -> Wave 2 (order-ms relay) -> Final report
    coordinatorTurn += 1;
    if (coordinatorTurn === 1) {
      return replyJson({
        content: "",
        tool_calls: [
          {
            id: "c-wave-1",
            function: {
              name: "analyze_repos",
              arguments: JSON.stringify({
                tasks: [
                  {
                    repo: "supply-goods-ms",
                    objective: "分析预包装商品发布与出站契约",
                    seed_terms: ["prepack"],
                  },
                  { repo: "wms-ms", objective: "分析预包装仓储消费逻辑", seed_terms: ["prepack"] },
                  { repo: "erp-web", objective: "分析前端提交入口", seed_terms: ["prepack"] },
                ],
              }),
            },
          },
        ],
      });
    }
    if (coordinatorTurn === 2) {
      // Verify Wave 1 returned both succeeded repos and isolated failure for erp-web
      const lastToolMsg = reqObj.messages[reqObj.messages.length - 1]?.content || "";
      assert.match(lastToolMsg, /GOODS_PREPACK_SYNC/);
      assert.match(lastToolMsg, /"status":"failed"/);
      return replyJson({
        content: "",
        tool_calls: [
          {
            id: "c-wave-2",
            function: {
              name: "analyze_repos",
              arguments: JSON.stringify({
                tasks: [
                  {
                    repo: "order-ms",
                    objective: "追踪 WMS_PREPACK_READY 下游履约处理",
                    expected_contracts: ["WMS_PREPACK_READY"],
                  },
                ],
              }),
            },
          },
        ],
      });
    }
    return replyJson({
      content: [
        "### 1. 全链路总览",
        "```text",
        "supply-goods-ms (/api/prepack/publish) --[MQ: GOODS_PREPACK_SYNC]--> wms-ms --[MQ: WMS_PREPACK_READY]--> order-ms",
        "```",
        "",
        "### 2. 分阶段链路详解",
        "- 商品发布：`supply-goods-ms:src/PrepackService.java:L5-L8`",
        "- 仓储消费：`wms-ms:src/PrepackConsumer.java:L2-L5`",
        "- 订单履约：`order-ms:src/OrderPrepackHandler.java:L2-L5`",
        "- 故意编造的假引用：`wms-ms:src/FakeGhost.java:L1-L9`",
      ].join("\n"),
    });
  });

  writeState(
    {
      root: home,
      git: "git",
      tools: {},
      repositoryPaths: {
        "r-goods": goodsDir,
        "r-wms": wmsDir,
        "r-web": webDir,
        "r-order": orderDir,
      },
      mounts: {},
      enabledSkills: ["code-search"],
      ai: { baseUrl: llm.origin, model: "mock-model", apiKey: "sk-secret-never-leak" },
    },
    home,
  );

  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  try {
    const turnRes = await fetch(`${address}/local/agent/sessions/s-cs/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "/code-search 预包装商品在 ERP 系统中不同模块间全链路流程",
        mentions: [],
        skill: { id: "code-search" },
      }),
    });
    assert.equal(turnRes.status, 200);
    const sse = await turnRes.text();
    assert.match(sse, /event: skill_job/);
    assert.match(sse, /仓级 Sub-Agent · supply-goods-ms/);
    assert.match(sse, /仓级 Sub-Agent · order-ms/);
    assert.equal(persistedMessages.length, 1);

    const finalMd = String(persistedMessages[0]?.content_md || "");
    // All 4 sub-agents invoked across 2 waves
    assert.ok(workerReposSeen.includes("supply-goods-ms"));
    assert.ok(workerReposSeen.includes("wms-ms"));
    assert.ok(workerReposSeen.includes("erp-web"));
    assert.ok(workerReposSeen.includes("order-ms"));
    // Deterministic coverage & missing repo guidance
    assert.match(finalMd, /未克隆或不可读仓库（1 个，本次未覆盖）/);
    assert.match(finalMd, /\[`pos-ms`\]\(\/repositories\/r-pos\)/);
    // Evidence ledger verified 3 real citations and flagged 1 fabricated citation
    assert.match(finalMd, /报告坐标核验通过 3\/4 处/);
    assert.match(finalMd, /FakeGhost\.java:L1-L9`（本机仓库中不存在该文件）/);

    // Verify AI key never leaked to backend
    assert.equal(
      backendBodies.some((body) => body.includes("sk-secret-never-leak")),
      false,
    );

    // Verify trace exists and redacts local paths
    const traceRoot = path.join(home, "code-search");
    const runs = fs.readdirSync(traceRoot);
    assert.equal(runs.length, 1);
    const traceContent = fs.readFileSync(path.join(traceRoot, runs[0]!, "trace.jsonl"), "utf8");
    assert.equal(traceContent.includes(goodsDir), false);

    // Verify /local/agent/context-meta includes code-search
    const metaRes = await fetch(`${address}/local/agent/context-meta?sessionId=s-cs`);
    assert.equal(metaRes.status, 200);
    const meta = (await metaRes.json()) as { skills: { items: Array<{ id: string }> } };
    assert.ok(meta.skills.items.some((s) => s.id === "code-search"));
  } finally {
    await app.close();
    await backend.close();
    await llm.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("同会话切换差异较大的新话题时按轮重置范围零污染，仅强指代追问提取 <=400 字锚点", async () => {
  const prevReport = [
    "### 1. 预包装商品全链路",
    "涉及 `supply-goods-ms` -> `GOODS_PREPACK_SYNC` -> `wms-ms:src/PrepackConsumer.java:L2-L5`",
  ].join("\n");

  // Unrelated new topic must NOT inherit previous anchor
  assert.equal(extractFollowUpAnchor("供应商对账结算怎么算的？", 0, prevReport), "");
  // Explicit @ mention must NOT inherit previous anchor
  assert.equal(extractFollowUpAnchor("刚才那个接口重试怎么做的？", 1, prevReport), "");
  // Strong deictic follow-up without new @ extracts compact <=400 chars anchor
  const anchor = extractFollowUpAnchor("刚才那个 MQ 消费失败怎么重试的？", 0, prevReport);
  assert.ok(anchor.length > 0 && anchor.length <= 400);
  assert.match(anchor, /GOODS_PREPACK_SYNC/);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-code-search-multi-"));
  const goodsDir = createTempGitRepo(home, "supply-goods-ms", {
    "src/Prepack.java": "class Prepack {}\n",
  });
  const financeDir = createTempGitRepo(home, "finance-ms", {
    "src/SettlementService.java": "// 供应商对账结算\nclass SettlementService {}\n",
  });

  const capturedCoordinatorPrompts: string[] = [];
  const sessionHistory: Array<{ id: string; role: "user" | "assistant"; content_md: string }> = [
    { id: "m-1", role: "user", content_md: "/code-search 预包装商品全链路" },
    { id: "m-2", role: "assistant", content_md: prevReport },
  ];

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url.startsWith("/api/repositories")) {
      return json(200, {
        items: [
          { id: "r-goods", alias: "supply-goods-ms", commit_compare_branch: "production" },
          { id: "r-fin", alias: "finance-ms", commit_compare_branch: "production" },
        ],
        total: 2,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && url === "/api/chats/s-multi") {
      return json(200, { id: "s-multi", title: "多轮代码检索", messages: sessionHistory });
    }
    if (req.method === "POST" && url === "/api/chats/s-multi/messages") {
      const parsed = JSON.parse(body) as { role: "user" | "assistant"; content_md: string };
      sessionHistory.push({ id: `m-${sessionHistory.length + 1}`, ...parsed });
      return json(201, { id: `m-${sessionHistory.length}`, ...parsed, action_cards: [] });
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  const llm = await startHttpServer((_req, body, res) => {
    const reqObj = JSON.parse(body) as { messages: Array<{ role: string; content: string }> };
    const userPrompt = reqObj.messages[1]?.content || "";
    capturedCoordinatorPrompts.push(userPrompt);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [{ message: { content: "已完成检索。" } }],
        usage: { prompt_tokens: 100, completion_tokens: 20 },
      }),
    );
  });

  writeState(
    {
      root: home,
      git: "git",
      tools: {},
      repositoryPaths: { "r-goods": goodsDir, "r-fin": financeDir },
      mounts: {},
      enabledSkills: ["code-search"],
      ai: { baseUrl: llm.origin, model: "mock-model", apiKey: "sk-test" },
    },
    home,
  );
  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  try {
    // Turn 2: completely different domain (finance) in same session
    const r2 = await fetch(`${address}/local/agent/sessions/s-multi/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "/code-search 供应商对账结算流程",
        mentions: [],
        skill: { id: "code-search" },
      }),
    });
    assert.equal(r2.status, 200);
    await r2.text();

    const turn2Prompt = JSON.parse(capturedCoordinatorPrompts[0]!) as {
      readyRepos: Array<{ alias: string }>;
      optionalPreviousTurnAnchor?: unknown;
    };
    assert.equal(turn2Prompt.optionalPreviousTurnAnchor, undefined);
    assert.ok(turn2Prompt.readyRepos.some((repo) => repo.alias === "finance-ms"));
    assert.ok(turn2Prompt.readyRepos.some((repo) => repo.alias === "supply-goods-ms"));
  } finally {
    await app.close();
    await backend.close();
    await llm.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("/code-search 长任务在 SSE 中断后继续后台落库，且无已克隆仓时零模型调用返回引导", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-code-search-bg-"));
  const repoDir = createTempGitRepo(home, "supply-goods-ms", {
    "src/App.java": "class App {}\n",
  });
  let llmCalls = 0;
  const persisted: Array<Record<string, unknown>> = [];

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url.startsWith("/api/repositories")) {
      return json(200, {
        items: [{ id: "r-1", alias: "supply-goods-ms", commit_compare_branch: "production" }],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && url.startsWith("/api/chats/")) {
      return json(200, { id: "s-bg", title: "新对话", messages: [] });
    }
    if (req.method === "PATCH" && url.startsWith("/api/chats/")) {
      return json(200, { id: "s-bg", title: "后台检索" });
    }
    if (req.method === "POST" && url.includes("/messages")) {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      if (parsed.role === "assistant") persisted.push(parsed);
      return json(201, { id: "m-bg", ...parsed, action_cards: [] });
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  const llm = await startHttpServer((_req, _body, res) => {
    llmCalls += 1;
    setTimeout(() => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "### 1. 全链路总览\n后台检索已完成。" } }],
          usage: { prompt_tokens: 90, completion_tokens: 30 },
        }),
      );
    }, 120);
  });

  // Case A: zero local clones -> immediate guidance without calling LLM
  writeState(
    {
      root: home,
      git: "git",
      tools: {},
      repositoryPaths: {},
      mounts: {},
      enabledSkills: ["code-search"],
      ai: { baseUrl: llm.origin, model: "mock-model", apiKey: "sk-test" },
    },
    home,
  );
  const appEmpty = await buildClient({ apiOrigin: backend.origin, home });
  const addrEmpty = await appEmpty.listen({ port: 0, host: "127.0.0.1" });
  try {
    const res = await fetch(`${addrEmpty}/local/agent/sessions/s-empty/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "/code-search 预包装商品流程",
        mentions: [],
        skill: { id: "code-search" },
      }),
    });
    assert.equal(res.status, 200);
    const sse = await res.text();
    assert.match(sse, /尚未发现可检索的已克隆仓库/);
    assert.match(sse, /\/repositories\/r-1/);
    assert.equal(llmCalls, 0);
  } finally {
    await appEmpty.close();
  }

  // Case B: cloned repo + client disconnects SSE early -> background job still finishes & persists
  persisted.length = 0;
  writeState(
    {
      root: home,
      git: "git",
      tools: {},
      repositoryPaths: { "r-1": repoDir },
      mounts: {},
      enabledSkills: ["code-search"],
      ai: { baseUrl: llm.origin, model: "mock-model", apiKey: "sk-test" },
    },
    home,
  );
  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  try {
    const abort = new AbortController();
    let jobId = "";
    try {
      const res = await fetch(`${address}/local/agent/sessions/s-bg/turns`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content: "/code-search 预包装商品流程",
          mentions: [],
          skill: { id: "code-search" },
        }),
        signal: abort.signal,
      });
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const m = buf.match(/"jobId":"([^"]+)"/);
        if (m) {
          jobId = m[1]!;
          abort.abort();
          break;
        }
      }
    } catch {
      // expected early client disconnect
    }

    assert.ok(jobId);
    const deadline = Date.now() + 3_000;
    let state = "";
    while (Date.now() < deadline) {
      const poll = await fetch(`${address}/local/skill-runs/${encodeURIComponent(jobId)}`);
      const job = (await poll.json()) as { state: string };
      state = job.state;
      if (state === "succeeded" || state === "failed") break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(state, "succeeded");
    assert.equal(persisted.length, 1);
    assert.match(String(persisted[0]?.content_md || ""), /后台检索已完成/);
  } finally {
    await app.close();
    await backend.close();
    await llm.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("仓级 Sub-Agent 触达 maxTokens 预算时优雅收口输出有效 JSON，且多仓初始目录启用精简模式", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-code-search-budget-"));
  const repoPaths: Record<string, string> = {};
  const repoDtos: Array<Record<string, unknown>> = [];
  for (let i = 1; i <= 10; i += 1) {
    const alias = `erp-mod-${i}`;
    const dir = createTempGitRepo(home, alias, {
      "src/EntryController.java": `@PostMapping("/api/mod-${i}/create")\nclass EntryController {}\n`,
    });
    repoPaths[`r-${i}`] = dir;
    repoDtos.push({
      id: `r-${i}`,
      alias,
      commit_compare_branch: "production",
      ai_summary_json: JSON.stringify({
        domain: `业务域${i}`,
        role: "domain-service",
        summary:
          "这是一段超过八十个字符的详细业务摘要，用来验证在多仓库模式下初始 prompt 会自动裁剪为精简摘要，避免每轮重复消耗大量 Token。".repeat(
            2,
          ),
        matchTerms: ["ShouldBeOmittedInCompactCatalog"],
        matchHints: { strong: ["建品", "商品"], weak: ["辅助词"] },
      }),
    });
  }

  let capturedCompactPrompt = "";
  let coordinatorTurns = 0;
  let workerCalls = 0;
  const persisted: Array<Record<string, unknown>> = [];

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url.startsWith("/api/repositories")) {
      return json(200, { items: repoDtos, total: repoDtos.length, page: 1, page_size: 100 });
    }
    if (req.method === "GET" && url === "/api/chats/s-budget") {
      return json(200, { id: "s-budget", title: "新对话", messages: [] });
    }
    if (req.method === "PATCH" && url === "/api/chats/s-budget") {
      return json(200, { id: "s-budget", title: "预算收口测试" });
    }
    if (req.method === "POST" && url === "/api/chats/s-budget/messages") {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      if (parsed.role === "assistant") persisted.push(parsed);
      return json(201, { id: "m-budget", ...parsed, action_cards: [] });
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  const llm = await startHttpServer((_req, body, res) => {
    const reqObj = JSON.parse(body) as {
      messages: Array<{ role: string; content: string }>;
      tools?: unknown[];
    };
    const sys = reqObj.messages[0]?.content || "";
    const user = reqObj.messages[1]?.content || "";
    const reply = (message: Record<string, unknown>, promptTokens = 100) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message }],
          usage: { prompt_tokens: promptTokens, completion_tokens: 40 },
        }),
      );
    };

    if (sys.includes("单仓库源码分析 Sub-Agent")) {
      workerCalls += 1;
      // Round 1: read file and intentionally report >120,000 prompt_tokens to trigger token budget
      if (reqObj.tools?.length) {
        return reply(
          {
            content: "",
            tool_calls: [
              {
                id: "w-read-1",
                function: {
                  name: "read_code_slice",
                  arguments: JSON.stringify({
                    path: "src/EntryController.java",
                    start_line: 1,
                    end_line: 10,
                  }),
                },
              },
            ],
          },
          130_000,
        );
      }
      // Graceful tool-free synthesis turn after hitting WORKER_MAX_TOKENS
      return reply({
        content: JSON.stringify({
          summary: "达预算后优雅收口：已定位建品入口 /api/mod-1/create",
          entrypoints: [{ name: "create", coordinate: "erp-mod-1:src/EntryController.java:L1-L2" }],
          steps: [],
          inboundContracts: [{ protocol: "http", target: "/api/mod-1/create", detail: "建品接口" }],
          outboundContracts: [],
          dataModels: [],
          openQuestions: [],
        }),
      });
    }

    coordinatorTurns += 1;
    if (coordinatorTurns === 1) {
      capturedCompactPrompt = user;
      return reply({
        content: "",
        tool_calls: [
          {
            id: "c-batch-1",
            function: {
              name: "analyze_repos",
              arguments: JSON.stringify({
                tasks: [{ repo: "erp-mod-1", objective: "定位建品入口" }],
              }),
            },
          },
        ],
      });
    }
    const toolRes = reqObj.messages[reqObj.messages.length - 1]?.content || "";
    assert.match(toolRes, /达预算后优雅收口/);
    assert.match(toolRes, /"status":"incomplete"/);
    return reply({
      content: "### 1. 建品入口\n已核实 `erp-mod-1:src/EntryController.java:L1-L2`。",
    });
  });

  writeState(
    {
      root: home,
      git: "git",
      tools: {},
      repositoryPaths: repoPaths,
      mounts: {},
      enabledSkills: ["code-search"],
      ai: { baseUrl: llm.origin, model: "mock-model", apiKey: "sk-test" },
    },
    home,
  );
  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  try {
    const res = await fetch(`${address}/local/agent/sessions/s-budget/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "/code-search 梳理现有的建品入口",
        mentions: [],
        skill: { id: "code-search" },
      }),
    });
    assert.equal(res.status, 200);
    const sse = await res.text();
    assert.match(sse, /达预算已收口/);
    assert.equal(workerCalls, 2, "Sub-Agent 应在触达 maxTokens 后执行 1 次无工具优雅收口");
    assert.equal(capturedCompactPrompt.includes("ShouldBeOmittedInCompactCatalog"), false);
    assert.match(String(persisted[0]?.content_md || ""), /报告坐标核验通过 1\/1 处/);
  } finally {
    await app.close();
    await backend.close();
    await llm.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("analyze_repos 按仓库维度防重复派发，即使 Wave 2 改写 objective 也不会重跑已完成仓库", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-code-search-dedupe-"));
  const goodsDir = createTempGitRepo(home, "supply-goods-ms", {
    "src/Goods.java": "public class Goods {}\n",
  });
  let workerInvocations = 0;
  let coordinatorTurn = 0;

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url.startsWith("/api/repositories")) {
      return json(200, {
        items: [{ id: "r-1", alias: "supply-goods-ms", commit_compare_branch: "production" }],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && url === "/api/chats/s-dedupe") {
      return json(200, { id: "s-dedupe", title: "新对话", messages: [] });
    }
    if (req.method === "PATCH" && url === "/api/chats/s-dedupe") {
      return json(200, { id: "s-dedupe", title: "去重测试" });
    }
    if (req.method === "POST" && url === "/api/chats/s-dedupe/messages") {
      return json(201, { id: "m-dedupe", ...JSON.parse(body), action_cards: [] });
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  let wave2ToolReply = "";
  const llm = await startHttpServer((_req, body, res) => {
    const reqObj = JSON.parse(body) as { messages: Array<{ role: string; content: string }> };
    const sys = reqObj.messages[0]?.content || "";
    const reply = (message: Record<string, unknown>) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message }],
          usage: { prompt_tokens: 80, completion_tokens: 30 },
        }),
      );
    };
    if (sys.includes("单仓库源码分析 Sub-Agent")) {
      workerInvocations += 1;
      return reply({
        content: JSON.stringify({
          summary: "已分析 supply-goods-ms",
          entrypoints: [],
          steps: [],
          inboundContracts: [],
          outboundContracts: [],
          dataModels: [],
          openQuestions: [],
        }),
      });
    }
    coordinatorTurn += 1;
    if (coordinatorTurn === 1) {
      return reply({
        content: "",
        tool_calls: [
          {
            id: "w1",
            function: {
              name: "analyze_repos",
              arguments: JSON.stringify({
                tasks: [{ repo: "supply-goods-ms", objective: "第一波分析建品入口" }],
              }),
            },
          },
        ],
      });
    }
    if (coordinatorTurn === 2) {
      return reply({
        content: "",
        tool_calls: [
          {
            id: "w2",
            function: {
              name: "analyze_repos",
              arguments: JSON.stringify({
                tasks: [{ repo: "supply-goods-ms", objective: "第二波换个说法再次核查建品闭环" }],
              }),
            },
          },
        ],
      });
    }
    wave2ToolReply = reqObj.messages[reqObj.messages.length - 1]?.content || "";
    return reply({ content: "### 1. 总结\n已去重完成。" });
  });

  writeState(
    {
      root: home,
      git: "git",
      tools: {},
      repositoryPaths: { "r-1": goodsDir },
      mounts: {},
      enabledSkills: ["code-search"],
      ai: { baseUrl: llm.origin, model: "mock-model", apiKey: "sk-test" },
    },
    home,
  );
  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  try {
    const res = await fetch(`${address}/local/agent/sessions/s-dedupe/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "/code-search 测试去重",
        mentions: [],
        skill: { id: "code-search" },
      }),
    });
    assert.equal(res.status, 200);
    await res.text();
    assert.equal(workerInvocations, 1, "同一仓库未显式 allow_revisit 时不得重复派发 Sub-Agent");
    assert.match(wave2ToolReply, /已分析过/);
  } finally {
    await app.close();
    await backend.close();
    await llm.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
