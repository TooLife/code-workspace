import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import type { ChatActionCard } from "../../src/api/chat.ts";
import { ChatActionCardView } from "../../src/pages/chat/ChatActionCard.tsx";
import { WorkspaceDetailPage } from "../../src/pages/workbench/WorkspaceDetailPage.tsx";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const SAMPLE_ARTIFACTS = {
  workspaceId: "ws-1",
  workspaceDirectory: "/tmp/cw-billing",
  scope: "working_tree",
  collectedAt: "2026-12-25T04:00:00.000Z",
  summary: {
    planCount: 1,
    adoptedPlanTitle: "账单改造方案",
    scannedRepos: 1,
    changedRepos: 1,
    changedFiles: 2,
    newFiles: 1,
    insertions: 28,
    deletions: 4,
    riskFilesCount: 1,
    containerFilesCount: 1,
    activeWorkersCount: 1,
    pendingDecisionsCount: 1,
    latestVerificationStatus: "passed",
  },
  repos: [
    {
      repositoryId: "repo-1",
      alias: "trade-api",
      folderPath: "/tmp/cw-billing/trade-api",
      branch: "feat/billing",
      baseRef: "origin/production",
      aheadCommitsCount: 1,
      changedFiles: 2,
      newFiles: 1,
      insertions: 28,
      deletions: 4,
      available: true,
    },
  ],
  plans: [
    {
      id: "plan-agy-1",
      title: "账单改造方案",
      source: "antigravity",
      toolLabel: "Antigravity",
      agentTool: "antigravity",
      role: "方案设计",
      repositoryAlias: "trade-api",
      status: "adopted",
      pinned: false,
      updatedAt: "2026-12-25T03:50:00.000Z",
      previewExcerpt: "调整 trade-api 计费计算逻辑并新增 DDL 脚本",
      contentKey: "agent-file:/tmp/brain/plan.md",
      filePath: "/tmp/brain/plan.md",
      reconciliation: {
        plannedFiles: ["trade-api:src/billing.ts", "trade-api:src/pending.ts"],
        matchedChanged: ["trade-api:src/billing.ts"],
        untouchedPlanned: ["trade-api:src/pending.ts"],
        unplannedChanged: ["trade-api:sql/20261225.sql"],
      },
    },
  ],
  diffs: [
    {
      id: "diff-1",
      repositoryId: "repo-1",
      repoAlias: "trade-api",
      path: "src/billing.ts",
      status: "M",
      insertions: 18,
      deletions: 4,
      binary: false,
      isNewFile: false,
      staged: false,
      unstaged: true,
      riskTags: [],
      attributedTo: { tool: "claude", label: "Claude Code", action: "edited" },
      contentKey: "diff:trade-api:src/billing.ts",
    },
    {
      id: "diff-2",
      repositoryId: "repo-1",
      repoAlias: "trade-api",
      path: "sql/20261225.sql",
      status: "??",
      insertions: 10,
      deletions: 0,
      binary: false,
      isNewFile: true,
      staged: false,
      unstaged: true,
      riskTags: ["ddl_or_script"],
      contentKey: "diff:trade-api:sql/20261225.sql",
    },
  ],
  newFiles: [
    {
      id: "diff-2",
      repositoryId: "repo-1",
      repoAlias: "trade-api",
      path: "sql/20261225.sql",
      status: "??",
      insertions: 10,
      deletions: 0,
      binary: false,
      isNewFile: true,
      staged: false,
      unstaged: true,
      riskTags: ["ddl_or_script"],
      contentKey: "diff:trade-api:sql/20261225.sql",
    },
  ],
  containerFiles: [
    {
      id: "cf-1",
      name: "demo-shot.png",
      relPath: "demo-shot.png",
      displayTitle: "demo-shot.png",
      category: "workspace_root",
      kind: "image",
      sizeBytes: 2048,
      updatedAt: "2026-12-25T03:55:00.000Z",
      contentKey: "container:demo-shot.png",
    },
    {
      id: "cf-brief",
      name: "dsp-w-1-brief.md",
      relPath: ".cwm/dispatches/dsp-w-1-brief.md",
      displayTitle: "后端开发 · 任务简报",
      category: "cwm_slot",
      kind: "markdown",
      sizeBytes: 1024,
      updatedAt: "2026-12-25T03:59:00.000Z",
      sourceTool: "claude",
      dispatchId: "w-1",
      role: "后端开发",
      repositoryAlias: "trade-api",
      attributedTo: {
        tool: "claude",
        label: "Claude Code CLI",
        dispatchId: "w-1",
        action: "created",
      },
      contentKey: "container:.cwm%2Fdispatches%2Fdsp-w-1-brief.md",
    },
  ],
  verifications: [
    {
      id: "ver-1",
      sourceTool: "claude",
      toolLabel: "Claude Code",
      command: "npm test",
      status: "passed",
      outputExcerpt: "42 passed",
      timestamp: "2026-12-25T03:58:00.000Z",
    },
  ],
  timeline: [
    {
      id: "tl-1",
      kind: "plan",
      title: "Antigravity · 账单改造方案",
      detail: "已采纳方案",
      timestamp: "2026-12-25T03:50:00.000Z",
      toolLabel: "Antigravity",
    },
  ],
};

const SAMPLE_BATCH = {
  batchId: "batch-1",
  workspaceId: "ws-1",
  workspaceSlug: "billing",
  title: "计费模块多仓编排",
  goal: "后端接口改造 + 单测验证",
  status: "waiting_decision",
  autoReviewPolicy: { enabled: true, maxRetriesPerWorker: 1 },
  createdAt: "2026-12-25T03:55:00.000Z",
  updatedAt: "2026-12-25T03:59:00.000Z",
  workers: [
    {
      dispatchId: "w-1",
      batchId: "batch-1",
      workspaceId: "ws-1",
      taskKey: "api",
      role: "后端开发",
      title: "修改 trade-api 计费接口",
      prompt: "实现计费接口改造",
      repositoryId: "repo-1",
      repositoryAlias: "trade-api",
      targetScope: "repository",
      isolationMode: "workspace",
      executionCwd: "/tmp/cw-billing/trade-api",
      tool: "claudecode-cli",
      permissionMode: "edit",
      dependsOn: [],
      status: "waiting_decision",
      attempt: 1,
      maxRetries: 1,
      cliRunIds: ["run-1"],
      reportedPlans: [],
      reviewHistory: [],
      workerSummary: {
        summary: [
          "### 路由与请求调研结论",
          "",
          "**1) 现有懒加载路由**",
          "",
          "```js",
          "const route = { path: '/performance', name: 'performance' };",
          "```",
        ].join("\n"),
        reportedAt: "2026-12-25T03:58:00.000Z",
      },
      updatedAt: "2026-12-25T03:59:00.000Z",
    },
  ],
  decisions: [
    {
      decisionId: "dec-1",
      batchId: "batch-1",
      dispatchId: "w-1",
      workspaceId: "ws-1",
      workerRole: "后端开发",
      workerTitle: "修改 trade-api 计费接口",
      tool: "claudecode-cli",
      question: "是否保留旧版费率字段？",
      options: ["保留兼容字段", "直接切换新字段"],
      recommendedOption: "保留兼容字段",
      blocking: true,
      status: "pending",
      createdAt: "2026-12-25T03:59:00.000Z",
    },
  ],
};

describe("Workspace 详情页三标签布局（仓库 / Agent 与产出 / Changes）", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("WorkspaceDetailPage 默认展示「仓库」，「Agent 与产出」合并编排/非代码产物/会话，「Changes」聚焦按仓折叠 Diff 树", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const u = String(url);
        calls.push(`${init?.method || "GET"} ${u}`);
        if (u.split("?")[0] === "/api/workspaces") {
          return jsonResponse({
            items: [
              {
                id: "ws-1",
                slug: "billing",
                description: "计费中心改造",
                kind: "local",
                local_state: "ready",
                archived_at: null,
                repositories: [
                  { repository_id: "repo-1", branch: "feat/billing", mode: "worktree" },
                ],
              },
            ],
            total: 1,
            page: 1,
            page_size: 100,
          });
        }
        if (u.split("?")[0] === "/api/repositories") {
          return jsonResponse({
            items: [{ id: "repo-1", alias: "trade-api", commit_compare_branch: "production" }],
            total: 1,
            page: 1,
            page_size: 100,
          });
        }
        if (u === "/local/mounts") {
          return jsonResponse({
            items: [
              {
                workspaceId: "ws-1",
                directory: "/tmp/cw-billing",
                workspaceFile: "/tmp/cw-billing/billing.code-workspace",
              },
            ],
          });
        }
        if (u.includes("/local/workspaces/ws-1/artifacts/content")) {
          if (u.includes("diff%3Atrade-api")) {
            return jsonResponse({
              contentKey: "diff:trade-api:src/billing.ts",
              format: "diff",
              title: "trade-api · src/billing.ts",
              content: "--- a/src/billing.ts\n+++ b/src/billing.ts\n@@ -1 +1 @@\n-old\n+new",
              binary: false,
              truncated: false,
            });
          }
          return jsonResponse({
            contentKey: "agent-file:/tmp/brain/plan.md",
            format: "markdown",
            title: "账单改造方案",
            content: "# 账单改造方案\n核心修改 `trade-api:src/billing.ts`",
            binary: false,
            truncated: false,
          });
        }
        if (u.includes("/local/workspaces/ws-1/artifacts/pin") && init?.method === "POST") {
          return jsonResponse({
            pinned: { id: "pinned:1", title: "账单改造方案", relPath: ".cwm/plans/plan.md" },
            absPath: "/tmp/cw-billing/.cwm/plans/plan.md",
          });
        }
        if (u.includes("/local/workspaces/ws-1/artifacts")) {
          return jsonResponse(SAMPLE_ARTIFACTS);
        }
        if (u === "/local/workspaces/ws-1/orchestrations") {
          return jsonResponse({ items: [SAMPLE_BATCH] });
        }
        if (u === "/local/orchestrations/decisions/dec-1/answer" && init?.method === "POST") {
          return jsonResponse({
            decision: { ...SAMPLE_BATCH.decisions[0], status: "answered", answer: "保留兼容字段" },
          });
        }
        if (u.includes("/agent-sessions")) {
          return jsonResponse({ sessions: [] });
        }
        if (u.includes("/folders")) {
          return jsonResponse({
            directory: "/tmp/cw-billing",
            folders: [{ repositoryId: "repo-1", exists: true }],
          });
        }
        return jsonResponse({ items: [], total: 0, page: 1, page_size: 20, tools: {} });
      }),
    );

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/workspaces/ws-1"]}>
          <Routes>
            <Route path="/workspaces/:id" element={<WorkspaceDetailPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    // 1. Tab 顺序：仓库（默认） / Agent 与产出 / Changes；无 KPI 墙与双层子标签
    expect(await screen.findByRole("heading", { name: /仓库挂载/ })).toBeTruthy();
    expect(container.querySelector(".ws-kpi-strip")).toBeNull();
    expect(container.querySelector(".wa-category-tabs")).toBeNull();
    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((t) => t.textContent?.trim())).toEqual([
      expect.stringMatching(/^仓库/),
      expect.stringMatching(/^Agent 与产出/),
      expect.stringMatching(/^Changes/),
    ]);
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByText(/本机外部 Coding Agent 会话/)).toBeNull();

    // 2. 跨 Tab 待拍板提示条一键跳转「Agent 与产出」，同屏呈现编排 + 非代码产物（Plan 对账与钉选）+ 会话
    fireEvent.click(await screen.findByRole("button", { name: /前往拍板/ }));
    expect(await screen.findByText("是否保留旧版费率字段？")).toBeTruthy();
    expect(container.querySelector(".wo-composer")).toBeNull();
    const reconcileBox = await screen.findByLabelText("Plan 与实际改动对账");
    expect(within(reconcileBox).getByText("Plan vs 实际 Diff 对账")).toBeTruthy();
    expect(within(reconcileBox).getByText("trade-api:src/billing.ts")).toBeTruthy();
    expect(within(reconcileBox).getByText("trade-api:src/pending.ts")).toBeTruthy();

    // 验证非代码产物显示友好标题与统一引擎徽章，不再只展示随机 dispatchId 路径
    const nonCodeList = screen.getByLabelText("非代码产物清单");
    expect(within(nonCodeList).getByText("后端开发 · 任务简报")).toBeTruthy();
    expect(within(nonCodeList).getByText("Claude").className).toContain("is-claude");
    expect(within(nonCodeList).getByText("Antigravity").className).toContain("is-antigravity");

    fireEvent.click(screen.getByRole("button", { name: /采纳并钉选/ }));
    await waitFor(() => {
      expect(calls.some((c) => c.startsWith("POST /local/workspaces/ws-1/artifacts/pin"))).toBe(
        true,
      );
    });

    const counts = screen.getByLabelText("任务状态统计");
    expect(within(counts).getByText("共 1 项")).toBeTruthy();
    expect(within(counts).getByText("待拍板 1")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "路由与请求调研结论" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "展开全文" }));
    const summaryHeading = await screen.findByRole("heading", { name: "路由与请求调研结论" });
    expect(summaryHeading.tagName).toBe("H3");
    expect(screen.getByText("1) 现有懒加载路由").tagName).toBe("STRONG");
    expect(screen.getByText("js")).toBeTruthy();
    expect(screen.queryByText(/```js/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "收起" }));
    expect(screen.queryByRole("heading", { name: "路由与请求调研结论" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /保留兼容字段/ }));
    await waitFor(() => {
      expect(
        calls.some((c) => c.startsWith("POST /local/orchestrations/decisions/dec-1/answer")),
      ).toBe(true);
    });

    // 3. 「Changes」标签聚焦纯粹的多仓代码 Diff：按仓库折叠文件树、「仅新增」筛选与 Diff 预览
    fireEvent.click(screen.getByRole("tab", { name: /Changes/ }));
    expect(await screen.findByText("+new")).toBeTruthy();
    expect(screen.queryByText("Plan vs 实际 Diff 对账")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /仅新增 1/ }));
    expect(screen.queryByText("billing.ts")).toBeNull();
    expect(screen.getByText("20261225.sql")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /仅新增 1/ }));
    const repoToggle = screen.getByRole("button", { name: /trade-api/ });
    expect(repoToggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(repoToggle);
    expect(repoToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("billing.ts")).toBeNull();

    // 4. 头部「···」溢出菜单收口低频操作
    fireEvent.click(screen.getByRole("button", { name: "更多工作区操作" }));
    expect(screen.getByRole("menuitem", { name: "编辑 Workspace" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "生成交接简报" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "移除本机副本" })).toBeTruthy();
  });

  test("ChatActionCardView 支持 dispatch_workers 待确认表单编辑与执行后实时编排进度卡片", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const u = String(url);
        if (u === "/local/orchestrations/batch-1") {
          return jsonResponse({ batch: SAMPLE_BATCH });
        }
        return jsonResponse({ items: [], tools: {} });
      }),
    );

    const pendingCard: ChatActionCard = {
      id: "card-dispatch-1",
      session_id: "sess-1",
      message_id: "msg-1",
      intent: "dispatch_workers",
      title: "启动多子 Agent 编排：计费中心改造",
      status: "pending",
      payload: {
        workspace_id: "ws-1",
        workspace_slug: "billing",
        title: "计费中心改造",
        goal: "完成接口与单测",
        auto_review_enabled: false,
        max_retries: 1,
        workers: [
          {
            task_key: "api",
            role: "后端开发",
            title: "改造计费接口",
            repository_id: "repo-1",
            repository_alias: "trade-api",
            tool: "claudecode-cli",
            permission_mode: "edit",
            prompt: "更新 billing.ts",
            depends_on: [],
          },
        ],
      },
      preview: {
        workspace_slug: "billing",
        available_repositories: [{ repository_id: "repo-1", alias: "trade-api" }],
      },
      result: {},
      error_message: "",
      created_at: "2026-12-25T04:00:00.000Z",
      updated_at: "2026-12-25T04:00:00.000Z",
    };

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <ChatActionCardView card={pendingCard} />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(screen.getByRole("button", { name: "确认启动编排" })).toBeTruthy();
    const autoReviewCheckbox = screen.getByRole("checkbox", {
      name: /允许主 Agent 完工后自动验收/,
    }) as HTMLInputElement;
    expect(autoReviewCheckbox.checked).toBe(false);
    fireEvent.click(autoReviewCheckbox);
    expect(autoReviewCheckbox.checked).toBe(true);
    expect(screen.getByLabelText("自动验收打回最大轮数")).toBeTruthy();

    // 切换为 succeeded 状态，原位展示实时多子 Agent 进度与 Decision Gate
    const succeededCard: ChatActionCard = {
      ...pendingCard,
      status: "succeeded",
      result: {
        batch_id: "batch-1",
        workspace_id: "ws-1",
        href: "/workspaces/ws-1?tab=agents",
        label: "查看编排进度",
      },
      updated_at: "2026-12-25T04:01:00.000Z",
    };

    rerender(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <ChatActionCardView card={succeededCard} />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findByText(/是否保留旧版费率字段？/)).toBeTruthy();
    expect(screen.getByText(/修改 trade-api 计费接口/)).toBeTruthy();
  });
});
