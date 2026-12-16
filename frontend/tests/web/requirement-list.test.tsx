import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import {
  RequirementDetailPage,
  RequirementsPage,
} from "../../src/pages/requirements/RequirementsPage.tsx";
import { chooseUpcomingDay } from "./upcoming-day.ts";

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <RequirementsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

test("需求列表按编号和标题展示，并能新建", async () => {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method || "GET"} ${url} ${init?.body || ""}`);
      if (url === "/api/requirements/import" && init?.method === "POST") {
        return json({ created: 1, updated: 0, skipped: 0 });
      }
      if (url.split("?")[0] === "/api/requirements" && init?.method === "POST") {
        return json({
          id: "req-9",
          key: "REQ-105",
          title: "工作台",
          content_md: "说明",
          cancelled_at: null,
        });
      }
      if (String(url).includes("/acceptance-items")) {
        return json({
          id: "req-9",
          key: "REQ-105",
          title: "工作台",
          content_md: "说明",
          cancelled_at: null,
        });
      }
      if (url.split("?")[0] === "/api/requirements") {
        return json({
          items: [
            { id: "req-1", key: "33019", title: "准入", content_md: "", cancelled_at: null },
            {
              id: "req-2",
              key: "REQ-2",
              title: "结算",
              content_md: "",
              cancelled_at: "2026-01-01",
            },
            {
              id: "req-3",
              key: "REQ-3",
              title: "已随版本归档",
              content_md: "",
              cancelled_at: null,
            },
          ],
          total: 2,
          page: 1,
          page_size: 100,
        });
      }
      if (url.split("?")[0] === "/api/releases") {
        return json({
          items: [
            {
              id: "rel-9",
              name: "V9",
              notes_md: "",
              archived_at: "2026-12-01",
              requirement_ids: ["req-3"],
            },
            {
              id: "rel-open",
              name: "V1.9.20",
              notes_md: "",
              release_date: "2026-12-20",
              archived_at: null,
              requirement_ids: ["req-1"],
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );
  renderPage();
  expect(await screen.findByRole("link", { name: "33019" })).toBeTruthy();
  expect(screen.queryByText("已取消")).toBeNull();
  expect(screen.queryByText("结算")).toBeNull();
  expect(screen.getByRole("button", { name: "未关联，点击快速绑定" })).toBeTruthy();
  expect(screen.getByRole("button", { name: /2026-12-20/ })).toBeTruthy();
  expect(screen.queryByText("已随版本归档")).toBeNull();
  fireEvent.change(screen.getByLabelText("搜索需求"), { target: { value: "不存在关键词" } });
  expect(screen.queryByRole("link", { name: "33019" })).toBeNull();
  fireEvent.change(screen.getByLabelText("搜索需求"), { target: { value: "2026-12-20" } });
  expect(screen.getByRole("link", { name: "33019" })).toBeTruthy();
  fireEvent.change(screen.getByLabelText("搜索需求"), { target: { value: "" } });
  expect(screen.queryByRole("button", { name: "批量导入" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "新建需求" }));
  fireEvent.change(screen.getByLabelText("需求编号"), { target: { value: "REQ-105" } });
  fireEvent.change(screen.getByLabelText("标题"), { target: { value: "工作台" } });
  fireEvent.change(screen.getByLabelText("需求内容"), { target: { value: "说明" } });
  fireEvent.change(screen.getByLabelText("验收项"), { target: { value: "可以打开" } });
  fireEvent.click(screen.getByRole("button", { name: "创建" }));
  await waitFor(() => {
    expect(
      calls.some(
        (call) =>
          call.startsWith("POST /api/requirements ") &&
          call.includes("REQ-105") &&
          call.includes("说明"),
      ),
    ).toBe(true);
    expect(
      calls.some((call) => call.includes("/acceptance-items") && call.includes("可以打开")),
    ).toBe(true);
  });
  vi.unstubAllGlobals();
});

test("调整发布日期后提示需求排期已更新", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url).split("?")[0];
      if (path === "/api/requirements/req-1/schedule-preview") {
        return json({ summary: "将安排至 2026-12-08", token: "schedule-token" });
      }
      if (path === "/api/requirements/req-1/schedule" && init?.method === "POST") {
        return json({
          id: "rel-open",
          name: "V1.9.20",
          release_date: "2026-12-08",
          requirement_ids: ["req-1"],
        });
      }
      if (path === "/api/requirements") {
        return json({
          items: [{ id: "req-1", key: "33019", title: "准入", content_md: "", cancelled_at: null }],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (path === "/api/releases") {
        return json({
          items: [
            {
              id: "rel-open",
              name: "V1.9.20",
              notes_md: "",
              release_date: "2026-12-20",
              archived_at: null,
              requirement_ids: ["req-1"],
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: /2026-12-20/ }));
  fireEvent.click(screen.getByLabelText("计划发布日期"));
  chooseUpcomingDay();
  fireEvent.click(screen.getByRole("button", { name: "预览排期" }));
  fireEvent.click(await screen.findByRole("button", { name: "确认排期" }));
  expect(await screen.findByText("需求排期已更新")).toBeTruthy();
  vi.unstubAllGlobals();
});

test("需求详情支持编辑并保存标题、正文与验收项", async () => {
  const calls: string[] = [];
  let title = "旧标题";
  let contentMd = "旧正文";
  let acceptance = [{ id: "acc-1", content: "初始验收项", checked_at: null, sort_order: 0 }];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method || "GET"} ${url} ${init?.body || ""}`);
      const path = String(url).split("?")[0];
      if (path === "/api/requirements/req-1" && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body || "{}")) as {
          title?: string;
          content_md?: string;
          acceptance_items?: string[];
        };
        if (body.title !== undefined) title = body.title;
        if (body.content_md !== undefined) contentMd = body.content_md;
        if (body.acceptance_items !== undefined) {
          acceptance = body.acceptance_items.map((item, idx) => ({
            id: `acc-${idx + 1}`,
            content: item,
            checked_at: null,
            sort_order: idx,
          }));
        }
        return json({
          id: "req-1",
          key: "D-024",
          title,
          content_md: contentMd,
          cancelled_at: null,
          acceptance_items: acceptance,
          repositories: [],
        });
      }
      if (path === "/api/requirements") {
        return json({
          items: [
            {
              id: "req-1",
              key: "D-024",
              title,
              content_md: contentMd,
              cancelled_at: null,
              acceptance_items: acceptance,
              repositories: [],
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/requirements/req-1"]}>
        <Routes>
          <Route path="/requirements/:id" element={<RequirementDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  expect(await screen.findByRole("heading", { name: "旧标题" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "编辑需求" }));
  fireEvent.change(screen.getByLabelText("需求标题"), { target: { value: "果标结果导入优化" } });
  fireEvent.change(screen.getByLabelText("需求内容"), {
    target: { value: "## 方案\n- 支持增量导入" },
  });
  fireEvent.change(screen.getByLabelText("验收项"), {
    target: { value: "支持 Excel 模板\n错误行给出明确提示" },
  });
  fireEvent.click(screen.getByRole("button", { name: "保存修改" }));

  await waitFor(() => {
    const patched = calls.find((call) => call.startsWith("PATCH /api/requirements/req-1"));
    expect(patched).toContain("果标结果导入优化");
    expect(patched).toContain("支持 Excel 模板");
    expect(patched).toContain("错误行给出明确提示");
  });
  expect(await screen.findByRole("heading", { name: "果标结果导入优化" })).toBeTruthy();
  expect(screen.getByText("支持增量导入")).toBeTruthy();
  expect(screen.getByText("错误行给出明确提示")).toBeTruthy();
  vi.unstubAllGlobals();
});

test("需求主页支持分段筛选、按仓库名检索，并透出挂载仓库芯片与对话入口", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = String(url).split("?")[0];
      if (path === "/api/requirements") {
        return json({
          items: [
            {
              id: "req-1",
              key: "#34453",
              title: "渠道果标导入",
              content_md: "",
              cancelled_at: null,
              acceptance_items: [
                { id: "a1", content: "通过导入", checked_at: null, sort_order: 0 },
              ],
            },
            {
              id: "req-2",
              key: "D-016",
              title: "分商圈选品优化",
              content_md: "",
              cancelled_at: null,
              acceptance_items: [],
            },
          ],
          total: 2,
          page: 1,
          page_size: 100,
        });
      }
      if (path === "/api/releases") {
        return json({
          items: [
            {
              id: "rel-1",
              name: "2026-12-31",
              notes_md: "",
              release_date: "2026-12-31",
              archived_at: null,
              requirement_ids: ["req-1"],
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (path === "/api/workspaces") {
        return json({
          items: [
            {
              id: "ws-1",
              slug: "requirement-34453",
              description: "渠道果标导入",
              kind: "local",
              requirement_id: "req-1",
              archived_at: null,
              repositories: [{ repository_id: "repo-1", branch: "feat/a", mode: "worktree" }],
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (path === "/api/repositories") {
        return json({
          items: [
            {
              id: "repo-1",
              alias: "supply-goods-ms",
              remote_url: null,
              commit_compare_branch: "production",
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (path === "/local/mounts") {
        return json({
          items: [{ workspaceId: "ws-1", directory: "/tmp/cw-34453", workspaceFile: "/tmp/a" }],
        });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  renderPage();
  expect(await screen.findByRole("link", { name: "#34453" })).toBeTruthy();
  expect(screen.getByText("supply-goods-ms")).toBeTruthy();
  expect(screen.getByText("0/1")).toBeTruthy();
  expect(screen.getAllByText("对话")).toHaveLength(2);

  fireEvent.click(screen.getByRole("tab", { name: /待排期/ }));
  expect(screen.queryByRole("link", { name: "#34453" })).toBeNull();
  expect(screen.getByRole("link", { name: "D-016" })).toBeTruthy();

  fireEvent.click(screen.getByRole("tab", { name: /临时编号/ }));
  expect(screen.getByRole("link", { name: "D-016" })).toBeTruthy();
  expect(screen.queryByRole("link", { name: "#34453" })).toBeNull();

  fireEvent.click(screen.getByRole("tab", { name: /全部/ }));
  fireEvent.change(screen.getByLabelText("搜索需求"), { target: { value: "supply-goods-ms" } });
  expect(screen.getByRole("link", { name: "#34453" })).toBeTruthy();
  expect(screen.queryByRole("link", { name: "D-016" })).toBeNull();
  vi.unstubAllGlobals();
});

test("新建需求弹窗支持多选仓库、实时展示同仓碰撞预检，并联动建 Workspace 与触发后台前置分析", async () => {
  const calls: Array<{ method: string; url: string; body: string }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method || "GET";
      const body = typeof init?.body === "string" ? init.body : "";
      const path = url.split("?")[0];
      calls.push({ method, url, body });

      if (path === "/local/skills") {
        return json({
          items: [
            {
              id: "impact-analysis",
              name: "需求影响面分析",
              description: "",
              mode: "isolated",
              targetEntity: "requirement",
              longRunning: true,
              triggers: [],
              tools: [],
              promptTokens: 100,
              source: "builtin",
            },
            {
              id: "requirement-draft",
              name: "基于代码录入需求",
              description: "",
              mode: "isolated",
              targetEntity: "repository",
              longRunning: true,
              triggers: [],
              tools: [],
              promptTokens: 100,
              source: "builtin",
            },
          ],
        });
      }
      if (path === "/api/requirements" && method === "POST") {
        return json({
          id: "req-new",
          key: "#35100",
          title: "多仓导出升级",
          content_md: "跨仓改造",
          cancelled_at: null,
          acceptance_items: [],
        });
      }
      if (path === "/api/workspaces" && method === "POST") {
        return json({
          id: "ws-new",
          slug: "requirement-35100",
          description: "多仓导出升级",
          kind: "virtual",
          requirement_id: "req-new",
          archived_at: null,
        });
      }
      if (path === "/local/requirements/req-new/predev-analysis" && method === "POST") {
        return json({
          jobId: "job-1",
          alreadyRunning: false,
          job: {
            id: "job-1",
            skillId: "impact-analysis",
            state: "running",
            steps: [],
            markdown: "",
            usageTokens: 0,
            error: "",
            startedAt: "2026-12-13T14:00:00Z",
          },
        });
      }
      if (path === "/api/requirements/collisions") {
        return json({
          repository_ids: ["repo-1"],
          repository_aliases: ["erp-order"],
          items: [
            {
              requirement_id: "req-peer",
              requirement_key: "#35088",
              requirement_title: "订单详情重构",
              shared_repository_aliases: ["erp-order"],
              release_name: "V2.1.0",
            },
          ],
        });
      }
      if (path === "/api/repositories") {
        return json({
          items: [
            {
              id: "repo-1",
              alias: "erp-order",
              remote_url: null,
              commit_compare_branch: "production",
            },
            {
              id: "repo-2",
              alias: "erp-web",
              remote_url: null,
              commit_compare_branch: "main",
            },
          ],
          total: 2,
          page: 1,
          page_size: 100,
        });
      }
      if (path === "/api/repository-groups") {
        return json({
          items: [
            {
              id: "grp-1",
              name: "订单模块",
              description: "订单核心服务",
              sort_order: 0,
              primary_count: 2,
              total_count: 2,
              members: [
                {
                  repository_id: "repo-1",
                  alias: "erp-order",
                  remote_url: null,
                  commit_compare_branch: "production",
                  review_enabled: true,
                  is_primary: true,
                  sort_order: 0,
                },
                {
                  repository_id: "repo-2",
                  alias: "erp-web",
                  remote_url: null,
                  commit_compare_branch: "main",
                  review_enabled: true,
                  is_primary: true,
                  sort_order: 1,
                },
              ],
            },
          ],
        });
      }
      if (path === "/api/requirements") {
        return json({ items: [], total: 0, page: 1, page_size: 100 });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: "新建需求" }));
  fireEvent.change(screen.getByLabelText("需求编号"), { target: { value: "#35100" } });
  fireEvent.change(screen.getByLabelText("标题"), { target: { value: "多仓导出升级" } });
  fireEvent.change(screen.getByLabelText("需求内容"), { target: { value: "跨仓改造" } });

  // 按业务分组快捷选入两个仓库
  fireEvent.click(await screen.findByRole("button", { name: "+ 订单模块" }));
  expect(await screen.findByText(/同仓活跃需求碰撞预检：发现 1 条并行需求共用仓库/)).toBeTruthy();
  expect(screen.getByText(/订单详情重构/)).toBeTruthy();
  expect(await screen.findByText(/创建后自动后台运行前置研发分析/)).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "创建" }));

  await waitFor(() => {
    expect(calls.some((c) => c.method === "POST" && c.url === "/api/workspaces")).toBe(true);
    expect(
      calls.some(
        (c) => c.method === "POST" && c.url === "/local/requirements/req-new/predev-analysis",
      ),
    ).toBe(true);
  });
  const wsCall = calls.find((c) => c.method === "POST" && c.url === "/api/workspaces");
  expect(wsCall?.body).toContain("repo-1");
  expect(wsCall?.body).toContain("repo-2");
  expect(wsCall?.body).toContain("feat/35100");
  vi.unstubAllGlobals();
});

test("默认停用 impact-analysis 与 requirement-draft 时，新建需求弹窗隐藏相关入口且不触发前置分析", async () => {
  const calls: Array<{ method: string; url: string }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method || "GET";
      const path = url.split("?")[0];
      calls.push({ method, url });
      if (path === "/local/skills") {
        return json({ items: [] });
      }
      if (path === "/api/requirements" && method === "POST") {
        return json({
          id: "req-disabled",
          key: "#35101",
          title: "普通需求",
          content_md: "内容",
          cancelled_at: null,
          acceptance_items: [],
        });
      }
      if (path === "/api/workspaces" && method === "POST") {
        return json({
          id: "ws-disabled",
          slug: "requirement-35101",
          description: "普通需求",
          kind: "virtual",
          requirement_id: "req-disabled",
          archived_at: null,
        });
      }
      if (path === "/api/repositories") {
        return json({
          items: [
            {
              id: "repo-1",
              alias: "erp-order",
              remote_url: null,
              commit_compare_branch: "production",
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: "新建需求" }));
  fireEvent.change(screen.getByLabelText("标题"), { target: { value: "普通需求" } });
  fireEvent.click(await screen.findByRole("button", { name: "erp-order" }));

  expect(screen.queryByText(/AI 查代码起草完整需求/)).toBeNull();
  expect(screen.queryByText(/创建后自动后台运行前置研发分析/)).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "创建" }));
  await waitFor(() => {
    expect(calls.some((c) => c.method === "POST" && c.url === "/api/workspaces")).toBe(true);
  });
  expect(calls.some((c) => c.url.includes("/predev-analysis"))).toBe(false);
  vi.unstubAllGlobals();
});

test("需求详情页展示同仓碰撞预警与已沉淀前置分析，并支持一键采纳验收项草案", async () => {
  let patchedAcceptance: string[] | null = null;
  const structuredJson = JSON.stringify({
    version: 1,
    mode: "anchored",
    specified_repos: ["erp-order"],
    impacted_repos: ["erp-order"],
    suggested_extra_repos: [{ alias: "erp-web", reason: "前端增加导出按钮" }],
    unneeded_repos: [],
    clarification_questions: ["单次导出上限是否固定为 5 万行？"],
    acceptance_drafts: ["原有验收项", "异步导出完成后支持下载 CSV"],
    code_anchors: ["erp-order:src/ExportService.java:L15-L60"],
    contracts_and_order: ["先发 erp-order 接口再发 erp-web"],
    risk_alerts: ["大表查询需走只读从库"],
    collision_warnings: [],
    verification: { touched_repos: 1, touched_files: 2, verified_refs: 1, total_refs: 1 },
  });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.split("?")[0];
      if (path === "/api/requirements/req-predev" && init?.method === "PATCH") {
        const payload = JSON.parse(String(init.body || "{}")) as { acceptance_items?: string[] };
        patchedAcceptance = payload.acceptance_items ?? null;
        return json({
          id: "req-predev",
          key: "#35200",
          title: "订单异步导出",
          content_md: "说明",
          predev_analysis_md: "## 完整报告\n- 详情内容",
          predev_analysis_json: structuredJson,
          predev_analysis_updated_at: "2026-12-13T14:30:00Z",
          cancelled_at: null,
          acceptance_items: (patchedAcceptance ?? []).map((c, idx) => ({
            id: `acc-${idx}`,
            content: c,
            checked_at: null,
          })),
        });
      }
      if (path === "/api/requirements") {
        return json({
          items: [
            {
              id: "req-predev",
              key: "#35200",
              title: "订单异步导出",
              content_md: "说明",
              predev_analysis_md: "## 完整报告\n- 详情内容",
              predev_analysis_json: structuredJson,
              predev_analysis_updated_at: "2026-12-13T14:30:00Z",
              cancelled_at: null,
              acceptance_items: [{ id: "acc-0", content: "原有验收项", checked_at: null }],
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (path === "/api/workspaces") {
        return json({
          items: [
            {
              id: "ws-predev",
              slug: "requirement-35200",
              description: "订单异步导出",
              kind: "virtual",
              requirement_id: "req-predev",
              archived_at: null,
              repositories: [{ repository_id: "repo-1", branch: "feat/35200" }],
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (path === "/api/repositories") {
        return json({
          items: [
            {
              id: "repo-1",
              alias: "erp-order",
              remote_url: null,
              commit_compare_branch: "production",
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (path === "/api/requirements/collisions") {
        return json({
          repository_ids: ["repo-1"],
          repository_aliases: ["erp-order"],
          items: [
            {
              requirement_id: "req-other",
              requirement_key: "#35199",
              requirement_title: "同仓订单并行需求",
              shared_repository_aliases: ["erp-order"],
              release_name: "V2.1.0",
              overlapping_code_anchors: ["erp-order:src/ExportService.java"],
            },
          ],
        });
      }
      if (path === "/local/requirements/req-predev/predev-analysis/job") {
        return json({ job: null });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/requirements/req-predev"]}>
        <Routes>
          <Route path="/requirements/:id" element={<RequirementDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  expect(await screen.findByText(/同仓活跃需求碰撞预警（1 条并行需求共用仓库）/)).toBeTruthy();
  expect(screen.getByText("同仓订单并行需求")).toBeTruthy();
  expect(screen.getByText(/预测重叠文件 1 处/)).toBeTruthy();
  expect(screen.getByText(/疑似漏仓：erp-web/)).toBeTruthy();
  expect(screen.getByText("单次导出上限是否固定为 5 万行？")).toBeTruthy();
  expect(screen.getByText("erp-order:src/ExportService.java:L15-L60")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: /一键采纳全部（1 条）/ }));
  await waitFor(() => {
    expect(patchedAcceptance).toEqual(["原有验收项", "异步导出完成后支持下载 CSV"]);
  });
  vi.unstubAllGlobals();
});

function json(body: unknown) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    json: async () => body,
  };
}
