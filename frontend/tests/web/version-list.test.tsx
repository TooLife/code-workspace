import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { UnscheduledPage, VersionsPage } from "../../src/pages/versions/VersionsPage.tsx";
import { chooseUpcomingDay } from "./upcoming-day.ts";

test("版本按发布日期列出，归档版本不出现在计划里", async () => {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method || "GET"} ${url} ${init?.body || ""}`);
      if (url.split("?")[0] === "/api/releases" && init?.method === "POST") {
        return json({
          id: "rel-9",
          name: "1.1",
          notes_md: "说明",
          release_date: "2026-12-08",
          archived_at: null,
          requirement_ids: [],
        });
      }
      if (url.split("?")[0] === "/api/releases") {
        return json({
          items: [
            {
              id: "rel-1",
              name: "1.0",
              notes_md: "上线",
              release_date: "2026-12-06",
              archived_at: null,
              requirement_ids: ["req-1"],
            },
            {
              id: "rel-2",
              name: "0.9",
              notes_md: "",
              release_date: "2026-11-01",
              archived_at: "2026-11-02",
              requirement_ids: [],
            },
          ],
          total: 2,
          page: 1,
          page_size: 100,
        });
      }
      if (url.split("?")[0] === "/api/requirements") {
        return json({
          items: [
            { id: "req-1", key: "33019", title: "准入", content_md: "", cancelled_at: null },
            { id: "req-2", key: "REQ-2", title: "结算", content_md: "", cancelled_at: null },
          ],
          total: 2,
          page: 1,
          page_size: 100,
        });
      }
      if (url.split("?")[0] === "/api/releases/create-preview") {
        return json({
          summary: "2026-12-08 · V1.9.13。其他版本编号不变。",
          token: "create-token",
          merged: false,
        });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <VersionsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByRole("heading", { name: "1.0" })).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "0.9" })).toBeNull();
  expect(screen.getByText("待排期需求").parentElement?.textContent).toContain("1");
  expect(screen.getByText("最近已发布")).toBeTruthy();
  expect(screen.getByText("33019")).toBeTruthy();
  expect(screen.getByText("准入")).toBeTruthy();
  expect(screen.getByText("未关联")).toBeTruthy();
  expect(screen.getByText(/还有|已过|今天发布/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "新建发布版本" }));
  fireEvent.click(screen.getByLabelText("计划发布日期"));
  const releaseDate = chooseUpcomingDay();
  fireEvent.change(screen.getByLabelText("计划说明"), { target: { value: "说明" } });
  fireEvent.click(screen.getByRole("button", { name: "预览变更" }));
  expect(await screen.findByRole("heading", { name: "编号变更预览" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "确认创建" }));
  await waitFor(() => {
    const posted = calls.find((call) => call.startsWith("POST /api/releases"));
    expect(posted).toContain(releaseDate);
    expect(posted).toContain("说明");
    expect(posted).not.toContain('"name"');
  });
  vi.unstubAllGlobals();
});

test("待排期需求标出关联仓库数量", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (String(url).split("?")[0] === "/api/requirements") {
        return json({
          items: [
            {
              id: "req-2",
              key: "REQ-2",
              title: "结算",
              content_md: "",
              cancelled_at: null,
              repositories: [{ repository_id: "repo-1", branch: "main", mode: "checkout" }],
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (String(url).split("?")[0] === "/api/workspaces") {
        return json({
          items: [
            {
              id: "ws-1",
              slug: "billing",
              requirement_id: "req-2",
              repositories: [
                { repository_id: "repo-1", branch: "main", mode: "worktree" },
                { repository_id: "repo-2", branch: "main", mode: "worktree" },
              ],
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
      <MemoryRouter>
        <UnscheduledPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText(/Workspace · billing · 2 个仓库/)).toBeTruthy();
  vi.unstubAllGlobals();
});

test("待排期确认后提示已关联的版本", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url).split("?")[0];
      if (path === "/api/requirements") {
        return json({
          items: [
            {
              id: "req-2",
              key: "REQ-2",
              title: "结算",
              content_md: "",
              cancelled_at: null,
              repositories: [],
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (path === "/api/requirements/req-2/schedule-preview") {
        return json({
          summary: "2026-12-08 · V1.9.13。",
          token: "schedule-token",
          name: "V1.9.13",
          changes: [],
          merged: false,
        });
      }
      if (path === "/api/requirements/req-2/schedule" && init?.method === "POST") {
        return json({
          id: "rel-9",
          name: "V1.9.13",
          notes_md: "",
          release_date: "2026-12-08",
          archived_at: null,
          requirement_ids: ["req-2"],
        });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <UnscheduledPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "安排发布日期" }));
  fireEvent.click(screen.getByLabelText("计划发布日期"));
  chooseUpcomingDay();
  fireEvent.click(screen.getByRole("button", { name: "预览排期" }));
  fireEvent.click(await screen.findByRole("button", { name: "确认排期" }));
  expect(await screen.findByText("REQ-2 已关联 V1.9.13")).toBeTruthy();
  vi.unstubAllGlobals();
});

test("版本主页展示挂载仓库标签与 Agent 快捷入口，并支持搜索过滤", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = String(url).split("?")[0];
      if (path === "/api/releases") {
        return json({
          items: [
            {
              id: "rel-a",
              name: "2026-12-22",
              notes_md: "",
              release_date: "2026-12-22",
              archived_at: null,
              requirement_ids: ["req-a"],
            },
            {
              id: "rel-b",
              name: "2026-12-31",
              notes_md: "年底发版",
              release_date: "2026-12-31",
              archived_at: null,
              requirement_ids: ["req-b"],
            },
          ],
          total: 2,
          page: 1,
          page_size: 100,
        });
      }
      if (path === "/api/releases/numbering") {
        return json({
          enabled: false,
          baseline: "V1.9.0",
          start_version: "V1.9.1",
          latest: "V1.9.0",
          published_count: 0,
          items: [],
        });
      }
      if (path === "/api/requirements") {
        return json({
          items: [
            { id: "req-a", key: "D-016", title: "分商圈选品", content_md: "", cancelled_at: null },
            {
              id: "req-b",
              key: "#34453",
              title: "渠道果标导入",
              content_md: "",
              cancelled_at: null,
            },
          ],
          total: 2,
          page: 1,
          page_size: 100,
        });
      }
      if (path === "/api/workspaces") {
        return json({
          items: [
            {
              id: "ws-b",
              slug: "requirement-34453",
              requirement_id: "req-b",
              repositories: [{ repository_id: "repo-1", branch: "main", mode: "worktree" }],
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
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <VersionsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );

  expect(await screen.findByRole("heading", { name: "2026-12-22" })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "2026-12-31" })).toBeTruthy();
  expect(screen.getByText("supply-goods-ms")).toBeTruthy();
  expect(screen.getAllByText("/staging-review")).toHaveLength(2);
  expect(screen.getAllByText("/conflict-check")).toHaveLength(2);
  expect(screen.queryByText("/push-plan")).toBeNull();

  fireEvent.change(screen.getByLabelText("搜索版本"), { target: { value: "supply-goods-ms" } });
  expect(screen.getByRole("heading", { name: "2026-12-31" })).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "2026-12-22" })).toBeNull();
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
