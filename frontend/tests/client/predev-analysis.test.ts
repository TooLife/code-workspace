import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildClient } from "../../client/server.ts";
import {
  buildWorkspaceHandoffBrief,
  deriveFallbackDraftTitle,
  extractPredevAnalysisFromMarkdown,
  extractRequirementDraftFromMarkdown,
  parsePredevAnalysisJson,
} from "../../client/runtime/index.ts";
import { writeState } from "../../client/state.ts";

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

test("extractPredevAnalysisFromMarkdown 解析 predev-meta 注释块并支持 Markdown 章节兜底提取", () => {
  const rawWithMeta = [
    "## 1. 仓库范围核验与角色分工",
    "- `order-api`: 主业务改造",
    "## 2. 核心代码入口与跨模块契约",
    "- `order-api:src/order/service.ts:L12-L48`",
    "<!-- impacted-repos: order-api, order-web -->",
    '<!-- predev-meta: {"suggestedExtraRepos":[{"alias":"bff-gateway","reason":"透传导出状态字段"}],"unneededRepos":[],"clarificationQuestions":["大批量导出超时阈值是多少？"],"acceptanceDrafts":["异步导出任务完成后支持下载"],"contractsAndOrder":["先改 order-api 再改 order-web"],"riskAlerts":["新增导出状态索引需评估表锁"]} -->',
  ].join("\n");

  const extracted = extractPredevAnalysisFromMarkdown({
    markdown: rawWithMeta,
    mode: "anchored",
    specifiedRepos: ["order-api", "order-web"],
    impactedRepos: ["order-api", "order-web"],
    knownRepoAliases: ["order-api", "order-web", "bff-gateway"],
    verifiedCodeAnchors: ["order-api:src/order/service.ts:L12-L48"],
    collisions: [],
    verification: { touched_repos: 1, touched_files: 1, verified_refs: 1, total_refs: 1 },
  });

  assert.equal(extracted.cleanedMarkdown.includes("predev-meta"), false);
  assert.equal(extracted.cleanedMarkdown.includes("impacted-repos"), false);
  assert.equal(extracted.structured.mode, "anchored");
  assert.deepEqual(extracted.structured.suggested_extra_repos, [
    { alias: "bff-gateway", reason: "透传导出状态字段" },
  ]);
  assert.deepEqual(extracted.structured.clarification_questions, ["大批量导出超时阈值是多少？"]);
  assert.deepEqual(extracted.structured.acceptance_drafts, ["异步导出任务完成后支持下载"]);
  assert.ok(extracted.structured.code_anchors.includes("order-api:src/order/service.ts:L12-L48"));

  // 无隐藏注释块时，自动从章节兜底提取
  const rawFallback = [
    "## 3. 需求歧义与待澄清清单",
    "- 历史存量订单是否需要补刷默认状态？",
    "## 4. 建议验收项草案",
    "- [ ] 导出按钮在任务进行中禁用防重复提交",
    "## 5. 数据模型、并行碰撞与开发顺序",
    "- 先执行 DDL 迁移再发布后端服务",
  ].join("\n");

  const fallback = extractPredevAnalysisFromMarkdown({
    markdown: rawFallback,
    mode: "discovery",
    specifiedRepos: [],
    impactedRepos: ["order-api"],
    knownRepoAliases: ["order-api"],
    verifiedCodeAnchors: [],
    collisions: [],
  });
  assert.deepEqual(fallback.structured.clarification_questions, [
    "历史存量订单是否需要补刷默认状态？",
  ]);
  assert.deepEqual(fallback.structured.acceptance_drafts, ["导出按钮在任务进行中禁用防重复提交"]);
});

test("POST /local/requirements/:id/predev-analysis 锚定多仓深挖、注入同仓碰撞并自动沉淀，随后 .cwm-handoff.md 自动消费", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-predev-e2e-"));
  const repoDir = path.join(home, "repos", "order-api");
  const wsDir = path.join(home, "cw-requirement-501");
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, "src", "export.ts"),
    "export function exportOrders(orgId: string) {\n  return orgId;\n}\n",
    "utf8",
  );

  const captured: {
    savedPredevPayload: { markdown?: string; analysis_json?: string } | null;
    llmUserPrompt: string;
  } = {
    savedPredevPayload: null,
    llmUserPrompt: "",
  };

  const llmServer = await startHttpServer((req, body, res) => {
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      const parsed = JSON.parse(body) as {
        stream?: boolean;
        messages?: Array<{ role: string; content: string }>;
      };
      const userMsg = parsed.messages?.find((m) => m.role === "user")?.content || "";
      if (!captured.llmUserPrompt && userMsg.includes("analysisMode")) {
        captured.llmUserPrompt = userMsg;
      }
      const replyText = [
        "## 1. 仓库范围核验与角色分工",
        "- `order-api`: 新增异步订单导出接口（已锚定）",
        "## 2. 核心代码入口与跨模块契约",
        "- `order-api:src/export.ts:L1-L3`",
        "## 3. 需求歧义与待澄清清单",
        "- 单次导出最大行数限制是多少？",
        "## 4. 建议验收项草案",
        "- 提交导出后返回任务 ID 并可轮询下载文件",
        "## 5. 数据模型、并行碰撞与开发顺序",
        "- 注意与同仓活跃需求 `#502` 协调 `order-api` 合入顺序",
        "<!-- impacted-repos: order-api -->",
        '<!-- predev-meta: {"suggestedExtraRepos":[{"alias":"order-web","reason":"前端增加导出任务下载入口"}],"unneededRepos":[],"clarificationQuestions":["单次导出最大行数限制是多少？"],"acceptanceDrafts":["提交导出后返回任务 ID 并可轮询下载文件"],"contractsAndOrder":["先改 order-api 契约再改 order-web"],"riskAlerts":["高并发导出需限流"]} -->',
      ].join("\n");

      if (parsed.stream) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: replyText }, finish_reason: "stop" }],
            usage: { prompt_tokens: 120, completion_tokens: 90, total_tokens: 210 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: replyText }, finish_reason: "stop" }],
          usage: { prompt_tokens: 100, completion_tokens: 60, total_tokens: 160 },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const pathname = url.split("?")[0];
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };

    if (req.method === "GET" && pathname === "/api/requirements/req-501") {
      return json(200, {
        id: "req-501",
        key: "#501",
        title: "订单异步导出",
        content_md: "大批量订单改异步导出",
        predev_analysis_md: captured.savedPredevPayload?.markdown || "",
        predev_analysis_json: captured.savedPredevPayload?.analysis_json || "",
        predev_analysis_updated_at: captured.savedPredevPayload ? "2026-12-13T14:30:00Z" : null,
        cancelled_at: null,
        acceptance_items: [],
      });
    }
    if (req.method === "PUT" && pathname === "/api/requirements/req-501/predev-analysis") {
      captured.savedPredevPayload = JSON.parse(body) as {
        markdown?: string;
        analysis_json?: string;
      };
      return json(200, {
        id: "req-501",
        key: "#501",
        title: "订单异步导出",
        content_md: "大批量订单改异步导出",
        predev_analysis_md: captured.savedPredevPayload.markdown || "",
        predev_analysis_json: captured.savedPredevPayload.analysis_json || "",
        predev_analysis_updated_at: "2026-12-13T14:30:00Z",
        cancelled_at: null,
        acceptance_items: [],
      });
    }
    if (req.method === "GET" && pathname === "/api/requirements/collisions") {
      return json(200, {
        repository_ids: ["repo-order-api"],
        repository_aliases: ["order-api"],
        items: [
          {
            requirement_id: "req-502",
            requirement_key: "#502",
            requirement_title: "订单退款审批改造",
            shared_repository_ids: ["repo-order-api"],
            shared_repository_aliases: ["order-api"],
            workspace_slugs: ["requirement-502"],
            release_name: "V2.1.0",
            has_predev_analysis: true,
            overlapping_code_anchors: ["order-api:src/export.ts"],
          },
        ],
      });
    }
    if (req.method === "GET" && pathname === "/api/requirements") {
      return json(200, {
        items: [
          {
            id: "req-501",
            key: "#501",
            title: "订单异步导出",
            content_md: "大批量订单改异步导出",
            cancelled_at: null,
            acceptance_items: [],
          },
        ],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && pathname === "/api/workspaces/ws-501") {
      return json(200, {
        id: "ws-501",
        slug: "requirement-501",
        description: "订单异步导出",
        kind: "local",
        requirement_id: "req-501",
        archived_at: null,
        repositories: [
          {
            repository_id: "repo-order-api",
            branch: "feat/501",
            mode: "worktree",
          },
        ],
      });
    }
    if (req.method === "GET" && pathname === "/api/workspaces") {
      return json(200, {
        items: [
          {
            id: "ws-501",
            slug: "requirement-501",
            requirement_id: "req-501",
            archived_at: null,
            repositories: [{ repository_id: "repo-order-api", branch: "feat/501" }],
          },
        ],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && pathname === "/api/repositories/repo-order-api") {
      return json(200, {
        id: "repo-order-api",
        alias: "order-api",
        remote_url: "https://example.com/order-api.git",
        commit_compare_branch: "production",
        ai_summary_json: "",
      });
    }
    if (req.method === "GET" && pathname === "/api/repositories") {
      return json(200, {
        items: [
          {
            id: "repo-order-api",
            alias: "order-api",
            remote_url: "https://example.com/order-api.git",
            commit_compare_branch: "production",
          },
          {
            id: "repo-order-web",
            alias: "order-web",
            remote_url: "https://example.com/order-web.git",
            commit_compare_branch: "production",
          },
        ],
        total: 2,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && pathname === "/api/repository-groups") {
      return json(200, { items: [] });
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  writeState(
    {
      root: home,
      git: "git",
      tools: {},
      repositoryPaths: { "repo-order-api": repoDir },
      mounts: {
        "ws-501": {
          directory: wsDir,
          workspaceFile: path.join(wsDir, "cw-requirement-501.code-workspace"),
        },
      },
      ai: {
        baseUrl: llmServer.origin,
        model: "mock-predev-model",
        apiKey: "sk-predev-test",
      },
    },
    home,
  );

  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });

  try {
    // 0. 默认停用时拒绝启动前置研发分析，启用后正常执行
    const blockedRes = await fetch(`${address}/local/requirements/req-501/predev-analysis`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repositories: ["order-api"] }),
    });
    assert.equal(blockedRes.status, 400);
    assert.equal(
      (
        await fetch(`${address}/local/skills/impact-analysis/enabled`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled: true }),
        })
      ).status,
      200,
    );

    // 1. 触发本机前置研发分析后台任务
    const triggerRes = await fetch(`${address}/local/requirements/req-501/predev-analysis`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repositories: ["order-api"] }),
    });
    assert.equal(triggerRes.status, 200);
    const triggerData = (await triggerRes.json()) as { jobId: string; alreadyRunning: boolean };
    assert.ok(triggerData.jobId);
    assert.equal(triggerData.alreadyRunning, false);

    // 2. 轮询直到任务完成
    let jobState = "";
    for (let i = 0; i < 60; i += 1) {
      const jobRes = await fetch(`${address}/local/requirements/req-501/predev-analysis/job`);
      const jobBody = (await jobRes.json()) as { job: { state: string; error?: string } | null };
      jobState = jobBody.job?.state || "";
      if (jobState === "succeeded" || jobState === "failed") break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(jobState, "succeeded");

    // 验证锚定模式与同仓碰撞已进入 LLM 上下文
    const promptObj = JSON.parse(captured.llmUserPrompt) as {
      analysisMode: string;
      specifiedRepos: Array<{ alias: string }>;
      collisionWarnings: Array<{ requirement_key: string }>;
    };
    assert.equal(promptObj.analysisMode, "anchored");
    assert.deepEqual(
      promptObj.specifiedRepos.map((r) => r.alias),
      ["order-api"],
    );
    assert.equal(promptObj.collisionWarnings[0]?.requirement_key, "#502");

    // 验证已自动持久化回后端
    assert.ok(captured.savedPredevPayload?.markdown?.includes("仓库范围核验"));
    const persistedStructured = parsePredevAnalysisJson(captured.savedPredevPayload?.analysis_json);
    assert.ok(persistedStructured);
    assert.equal(persistedStructured.mode, "anchored");
    assert.deepEqual(persistedStructured.suggested_extra_repos, [
      { alias: "order-web", reason: "前端增加导出任务下载入口" },
    ]);
    assert.deepEqual(persistedStructured.clarification_questions, ["单次导出最大行数限制是多少？"]);
    assert.deepEqual(persistedStructured.acceptance_drafts, [
      "提交导出后返回任务 ID 并可轮询下载文件",
    ]);

    // 3. 生成 .cwm-handoff.md，验证自动消费已沉淀前置分析 + 实时同仓碰撞
    const handoffRes = await fetch(`${address}/local/workspaces/ws-501/handoff-brief`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(handoffRes.status, 200);
    const handoff = (await handoffRes.json()) as {
      path: string;
      markdown: string;
      launchPrompt: string;
    };
    assert.ok(fs.existsSync(handoff.path));
    assert.match(handoff.markdown, /## 前置研发分析与碰撞锚点/);
    assert.match(handoff.markdown, /order-api:src\/export\.ts/);
    assert.match(handoff.markdown, /疑似漏选上下游仓.*order-web/);
    assert.match(handoff.markdown, /单次导出最大行数限制是多少/);
    assert.match(handoff.markdown, /同仓并行活跃需求碰撞预警/);
    assert.match(handoff.markdown, /#502 订单退款审批改造/);
    assert.match(handoff.launchPrompt, /前置代码入口坐标/);
  } finally {
    await app.close();
    await backend.close();
    await llmServer.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("buildWorkspaceHandoffBrief 无前置分析时保持精简，有前置分析时渲染锚点与碰撞区块", () => {
  const plain = buildWorkspaceHandoffBrief({
    workspaceSlug: "ws-plain",
    workspaceDirectory: "/tmp/cw-ws-plain",
    requirement: { key: "#100", title: "简单文案调整" },
    repositories: [{ alias: "web-app", branch: "feat/100" }],
  });
  assert.equal(plain.markdown.includes("前置研发分析与碰撞锚点"), false);

  const enriched = buildWorkspaceHandoffBrief({
    workspaceSlug: "ws-rich",
    workspaceDirectory: "/tmp/cw-ws-rich",
    requirement: {
      key: "#101",
      title: "跨仓字段改造",
      liveCollisions: [
        {
          requirement_id: "r2",
          requirement_key: "#102",
          requirement_title: "同仓并行需求",
          shared_repository_aliases: ["api-svc"],
          release_name: "V2.0",
          overlapping_code_anchors: ["api-svc:src/a.ts"],
        },
      ],
    },
    repositories: [{ alias: "api-svc", branch: "feat/101" }],
  });
  assert.match(enriched.markdown, /## 前置研发分析与碰撞锚点/);
  assert.match(enriched.markdown, /#102 同仓并行需求/);
  assert.match(enriched.markdown, /预测重叠文件：`api-svc:src\/a\.ts`/);
});

test("extractRequirementDraftFromMarkdown 拆解背景/目标/内容/实现方案正文与验收标准数组", () => {
  assert.equal(
    deriveFallbackDraftTitle(
      "录入需求：新品准入的审核流程接入企微应用消息，关联仓库： @supply-goods-ms",
    ),
    "新品准入的审核流程接入企微应用消息",
  );

  const rawDraft = [
    "## 背景",
    "新品准入审核目前仅在系统内流转，缺少企微应用消息触达。",
    "## 目标",
    "在提交审批、审批通过与驳回节点接入企微应用消息通知。",
    "## 需求内容",
    "- 提交新品准入单后向当前审批人发送企微卡片消息。",
    "## 实现方案",
    "### 现状",
    "- `supply-goods-ms:src/audit/NewProductAuditService.java:L1-L6` 处理审批状态变更。",
    "### 预计方案",
    "- 复用 `supply-goods-ms:src/notify/WecomAppMessageClient.java:L1-L5` 异步推送。",
    "### 改动文件",
    "- `supply-goods-ms:src/audit/NewProductAuditService.java`：审批节点触发事件",
    "## 验收标准",
    "- 提交新品准入单后审批人收到企微应用消息",
    "- 审批驳回后申请人收到带驳回原因的消息",
    "## 待澄清问题",
    "- 企微消息跳转详情页链接是否区分 PC 与移动端？",
    '<!-- requirement-draft: {"title":"新品准入审核流程接入企微应用消息","key":"","acceptanceItems":["提交新品准入单后审批人收到企微应用消息","审批驳回后申请人收到带驳回原因的消息"],"impactedRepos":["supply-goods-ms"],"suggestedExtraRepos":[],"unneededRepos":[],"clarificationQuestions":["企微消息跳转详情页链接是否区分 PC 与移动端？"],"contractsAndOrder":["复用现有企微客户端异步发送"],"riskAlerts":["消息失败不得回滚审批主事务"]} -->',
  ].join("\n");

  const extracted = extractRequirementDraftFromMarkdown({
    markdown: rawDraft,
    fallbackTitle: "新品准入审核",
    fallbackKey: "D-012",
    mode: "anchored",
    specifiedRepos: ["supply-goods-ms"],
    knownRepoAliases: ["supply-goods-ms"],
    verifiedCodeAnchors: [
      "supply-goods-ms:src/audit/NewProductAuditService.java:L1-L6",
      "supply-goods-ms:src/notify/WecomAppMessageClient.java:L1-L5",
    ],
    collisions: [],
  });

  assert.equal(extracted.title, "新品准入审核流程接入企微应用消息");
  assert.equal(extracted.key, "D-012");
  assert.match(extracted.requirementContentMd, /## 背景/);
  assert.match(extracted.requirementContentMd, /## 目标/);
  assert.match(extracted.requirementContentMd, /## 需求内容/);
  assert.match(extracted.requirementContentMd, /### 现状/);
  assert.match(extracted.requirementContentMd, /### 预计方案/);
  assert.match(extracted.requirementContentMd, /### 改动文件/);
  assert.equal(extracted.requirementContentMd.includes("## 验收标准"), false);
  assert.equal(extracted.requirementContentMd.includes("requirement-draft:"), false);
  assert.deepEqual(extracted.acceptanceItems, [
    "提交新品准入单后审批人收到企微应用消息",
    "审批驳回后申请人收到带驳回原因的消息",
  ]);
  assert.deepEqual(extracted.structured.clarification_questions, [
    "企微消息跳转详情页链接是否区分 PC 与移动端？",
  ]);
});

test("/requirement-draft 先查本机真实源码再生成代码校验版需求、验收标准与 2 步确认卡片，确认后同步沉淀前置分析", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-req-draft-e2e-"));
  const repoDir = path.join(home, "repos", "supply-goods-ms");
  fs.mkdirSync(path.join(repoDir, "src", "audit"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "src", "notify"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, "src", "audit", "NewProductAuditService.java"),
    [
      "public class NewProductAuditService {",
      "  public void approve(Long applyId) {",
      "    // update audit status to APPROVED",
      "  }",
      "}",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    path.join(repoDir, "src", "notify", "WecomAppMessageClient.java"),
    [
      "public class WecomAppMessageClient {",
      "  public void sendCard(String userId, String title, String url) {}",
      "}",
    ].join("\n"),
    "utf8",
  );

  const recorded: {
    actionCard?: Record<string, unknown>;
    createdReqBody?: Record<string, unknown>;
    addedAcceptances: string[];
    savedPredevBody?: Record<string, unknown>;
    createdWsBody?: Record<string, unknown>;
  } = { addedAcceptances: [] };

  let llmStep = 0;
  const llmServer = await startHttpServer((req, body, res) => {
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
      res.writeHead(404);
      res.end();
      return;
    }
    llmStep += 1;
    const parsed = JSON.parse(body) as {
      stream?: boolean;
      messages?: Array<{ role: string; content: string }>;
    };
    const hasToolReply = (parsed.messages ?? []).some((m) => m.role === "tool");

    if (!hasToolReply) {
      const toolCalls = [
        {
          id: `tc-${llmStep}-1`,
          type: "function",
          function: {
            name: "read_code_slice",
            arguments: JSON.stringify({
              repo: "supply-goods-ms",
              path: "src/audit/NewProductAuditService.java",
              start_line: 1,
              end_line: 5,
            }),
          },
        },
        {
          id: `tc-${llmStep}-2`,
          type: "function",
          function: {
            name: "read_code_slice",
            arguments: JSON.stringify({
              repo: "supply-goods-ms",
              path: "src/notify/WecomAppMessageClient.java",
              start_line: 1,
              end_line: 3,
            }),
          },
        },
      ];
      if (parsed.stream) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        toolCalls.forEach((tc, index) => {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index,
                        id: tc.id,
                        type: "function",
                        function: tc.function,
                      },
                    ],
                  },
                  finish_reason: index === toolCalls.length - 1 ? "tool_calls" : null,
                },
              ],
            })}\n\n`,
          );
        });
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "", tool_calls: toolCalls } }],
          usage: { prompt_tokens: 120, completion_tokens: 40 },
        }),
      );
      return;
    }

    const draftReply = [
      "## 背景",
      "新品准入审批目前未推送企微应用消息，导致审批响应慢。",
      "## 目标",
      "在新品准入审核提交、通过、驳回节点接入企微应用消息提醒。",
      "## 需求内容",
      "- 新品准入审批提交/通过/驳回时，异步向对应处理人推送企微应用卡片消息。",
      "## 实现方案",
      "### 现状",
      "- `supply-goods-ms:src/audit/NewProductAuditService.java:L1-L5` 负责新品准入审批流转。",
      "- 仓库已内置 `supply-goods-ms:src/notify/WecomAppMessageClient.java:L1-L3` 企微卡片推送能力。",
      "### 预计方案",
      "- 在 `NewProductAuditService.approve` 事务提交后监听事件，复用 `WecomAppMessageClient.sendCard` 异步推送。",
      "### 改动文件",
      "- `supply-goods-ms:src/audit/NewProductAuditService.java`：发布审批变更事件",
      "- `supply-goods-ms:src/notify/NewProductAuditNotifyListener.java`（预计新增）：监听事件发送企微消息",
      "## 验收标准",
      "- 审批通过后目标用户收到企微应用卡片消息",
      "- 企微消息发送失败不影响新品准入审批主事务提交",
      "## 待澄清问题",
      "- 驳回场景是否需要抄送采购负责人？",
      '<!-- requirement-draft: {"title":"新品准入审核流程接入企微应用消息","key":"","acceptanceItems":["审批通过后目标用户收到企微应用卡片消息","企微消息发送失败不影响新品准入审批主事务提交"],"impactedRepos":["supply-goods-ms"],"suggestedExtraRepos":[],"unneededRepos":[],"clarificationQuestions":["驳回场景是否需要抄送采购负责人？"],"contractsAndOrder":["在事务提交后异步发送企微消息"],"riskAlerts":["外部企微接口超时需异步降级"]} -->',
    ].join("\n");

    if (parsed.stream) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: draftReply }, finish_reason: "stop" }],
          usage: { prompt_tokens: 200, completion_tokens: 140, total_tokens: 340 },
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [{ message: { role: "assistant", content: draftReply }, finish_reason: "stop" }],
        usage: { prompt_tokens: 180, completion_tokens: 100 },
      }),
    );
  });

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const pathname = url.split("?")[0];
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };

    if (req.method === "GET" && pathname === "/api/chats/s-draft") {
      return json(200, { id: "s-draft", title: "新对话", messages: [] });
    }
    if (req.method === "PATCH" && pathname === "/api/chats/s-draft") {
      return json(200, { id: "s-draft", title: "录入需求" });
    }
    if (req.method === "POST" && pathname === "/api/chats/s-draft/messages") {
      const msg = JSON.parse(body) as { action_cards?: Array<Record<string, unknown>> };
      if (msg.action_cards?.[0]) {
        recorded.actionCard = {
          id: "card-draft-1",
          session_id: "s-draft",
          message_id: "msg-draft-2",
          status: "pending",
          ...msg.action_cards[0],
        };
      }
      return json(201, {
        id: "msg-draft-2",
        ...msg,
        action_cards: recorded.actionCard ? [recorded.actionCard] : [],
      });
    }
    if (req.method === "GET" && pathname === "/api/chats/actions/card-draft-1") {
      return json(200, recorded.actionCard ?? {});
    }
    if (req.method === "PATCH" && pathname === "/api/chats/actions/card-draft-1") {
      const patch = JSON.parse(body) as Record<string, unknown>;
      recorded.actionCard = { ...(recorded.actionCard ?? {}), ...patch };
      return json(200, recorded.actionCard);
    }
    if (req.method === "GET" && pathname === "/api/requirements/next-draft-key") {
      return json(200, { key: "D-021", next_number: 21 });
    }
    if (req.method === "GET" && pathname === "/api/requirements/collisions") {
      return json(200, {
        repository_ids: ["repo-sg"],
        repository_aliases: ["supply-goods-ms"],
        items: [],
      });
    }
    if (req.method === "POST" && pathname === "/api/requirements") {
      recorded.createdReqBody = JSON.parse(body) as Record<string, unknown>;
      return json(201, {
        id: "req-created-21",
        key: recorded.createdReqBody.key || "D-021",
        title: recorded.createdReqBody.title,
        content_md: recorded.createdReqBody.content_md,
        cancelled_at: null,
        acceptance_items: [],
      });
    }
    if (req.method === "POST" && pathname === "/api/requirements/req-created-21/acceptance-items") {
      const item = JSON.parse(body) as { content: string };
      recorded.addedAcceptances.push(item.content);
      return json(200, { id: "req-created-21" });
    }
    if (req.method === "PUT" && pathname === "/api/requirements/req-created-21/predev-analysis") {
      recorded.savedPredevBody = JSON.parse(body) as Record<string, unknown>;
      return json(200, { id: "req-created-21" });
    }
    if (req.method === "POST" && pathname === "/api/workspaces") {
      recorded.createdWsBody = JSON.parse(body) as Record<string, unknown>;
      return json(201, {
        id: "ws-created-21",
        slug: recorded.createdWsBody.slug,
        kind: recorded.createdWsBody.kind,
        requirement_id: recorded.createdWsBody.requirement_id,
      });
    }
    if (req.method === "GET" && pathname === "/api/repositories") {
      return json(200, {
        items: [
          {
            id: "repo-sg",
            alias: "supply-goods-ms",
            remote_url: "https://example.com/supply-goods-ms.git",
            commit_compare_branch: "production",
          },
        ],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && pathname === "/api/repository-groups") {
      return json(200, { items: [] });
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  writeState(
    {
      root: home,
      git: "git",
      tools: {},
      repositoryPaths: { "repo-sg": repoDir },
      mounts: {},
      ai: { baseUrl: llmServer.origin, model: "mock-draft", apiKey: "sk-draft" },
    },
    home,
  );

  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });

  try {
    const blockedTurn = await fetch(`${address}/local/agent/sessions/s-draft/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "录入需求：新品准入的审核流程接入企微应用消息，关联仓库： @supply-goods-ms",
        mentions: [{ type: "repository", id: "repo-sg", label: "supply-goods-ms" }],
        skill: { id: "requirement-draft" },
      }),
    });
    assert.match(await blockedTurn.text(), /已在设置中停用/);
    assert.equal(
      (
        await fetch(`${address}/local/skills/requirement-draft/enabled`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled: true }),
        })
      ).status,
      200,
    );

    const turnRes = await fetch(`${address}/local/agent/sessions/s-draft/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "录入需求：新品准入的审核流程接入企微应用消息，关联仓库： @supply-goods-ms",
        mentions: [{ type: "repository", id: "repo-sg", label: "supply-goods-ms" }],
        skill: { id: "requirement-draft" },
      }),
    });
    assert.equal(turnRes.status, 200);
    const sse = await turnRes.text();
    assert.match(sse, /NewProductAuditService\.java/);
    assert.match(sse, /WecomAppMessageClient\.java/);
    assert.match(sse, /坐标核验通过 2\/2/);
    assert.match(sse, /event: action_card/);

    assert.ok(recorded.actionCard);
    assert.equal(recorded.actionCard.intent, "task_plan");

    // 用户确认执行生成的 2 步任务计划卡片 -> 一次性落库需求正文 + 验收项 + 前置分析 + 虚拟 Workspace
    const execRes = await fetch(`${address}/local/agent/actions/card-draft-1/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(execRes.status, 200);
    const execCard = (await execRes.json()) as { status: string };
    assert.equal(execCard.status, "succeeded");

    assert.equal(recorded.createdReqBody?.key, "D-021");
    assert.equal(recorded.createdReqBody?.title, "新品准入审核流程接入企微应用消息");
    assert.match(String(recorded.createdReqBody?.content_md || ""), /## 背景/);
    assert.match(String(recorded.createdReqBody?.content_md || ""), /### 现状/);
    assert.match(String(recorded.createdReqBody?.content_md || ""), /### 预计方案/);
    assert.match(String(recorded.createdReqBody?.content_md || ""), /### 改动文件/);
    assert.deepEqual(recorded.addedAcceptances, [
      "审批通过后目标用户收到企微应用卡片消息",
      "企微消息发送失败不影响新品准入审批主事务提交",
    ]);
    assert.ok(recorded.savedPredevBody);
    const savedStructured = parsePredevAnalysisJson(
      String(recorded.savedPredevBody.analysis_json || ""),
    );
    assert.ok(savedStructured);
    assert.ok(
      savedStructured.code_anchors.some((a) =>
        a.includes("supply-goods-ms:src/audit/NewProductAuditService.java"),
      ),
    );
    assert.equal(recorded.createdWsBody?.requirement_id, "req-created-21");
    assert.equal(recorded.createdWsBody?.kind, "virtual");
  } finally {
    await app.close();
    await backend.close();
    await llmServer.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
