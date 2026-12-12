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

function json(body: unknown) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    json: async () => body,
  };
}
