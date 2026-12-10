import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { VersionDetailPage } from "../../src/pages/versions/VersionsPage.tsx";

test("管理需求可以解除关联并改挂到当前版本", async () => {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method || "GET"} ${url} ${init?.body || ""}`);
      const path = url.split("?")[0];
      if (path === "/api/releases") {
        return json({
          items: [
            {
              id: "rel-1",
              name: "V1",
              notes_md: "",
              release_date: "2026-12-08",
              archived_at: null,
              requirement_ids: ["req-1"],
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (path === "/api/requirements") {
        return json({
          items: [
            { id: "req-1", key: "#1", title: "已关联", content_md: "", cancelled_at: null },
            { id: "req-2", key: "#2", title: "未关联", content_md: "", cancelled_at: null },
          ],
          total: 2,
          page: 1,
          page_size: 100,
        });
      }
      if (path === "/local/releases/rel-1/audit") {
        return json({
          results: [
            {
              repositoryId: "repo-1",
              alias: "orders",
              status: "WARN",
              error: "",
              branches: [{ name: "feature/a", label: "未包含（abcdef0：fix orders）" }],
              outside: ["非版本内：hotfix / abcdef0：紧急修复 · 不在版本分支内"],
            },
          ],
          excluded: [{ alias: "billing", reason: "配置项目（已关闭参与版本审查）" }],
          uncovered: [{ id: "req-1", key: "#1" }],
        });
      }
      if (path === "/api/reviews") {
        return json({
          items: [
            {
              id: "review-1",
              release_id: "rel-1",
              result: "WARN",
              summary: "【版本审查】V1\n未覆盖需求：#1",
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (path === "/api/releases/rel-1/plan-preview") {
        return json({
          summary: "编号永久保留，后续版本继续顺延。 其他版本编号不变。",
          token: "plan-token",
          merged: false,
        });
      }
      if (path === "/api/releases/rel-1/archive-preview") {
        return json({
          name: "V1",
          archived: false,
          requirements: [
            {
              id: "req-1",
              key: "#1",
              title: "已关联",
              workspace_slug: "orders-ws",
              affected: true,
            },
          ],
          requirement_count: 1,
          workspace_count: 1,
          retained_count: 0,
        });
      }
      if (init?.method === "PUT") return json({ id: "rel-1", requirement_ids: ["req-2"] });
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/versions/rel-1"]}>
        <Routes>
          <Route path="/versions/:id" element={<VersionDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByRole("heading", { name: "2026-12-08" })).toBeTruthy();
  expect(screen.getAllByText("V1").length).toBeGreaterThan(0);
  expect(screen.getByText("未配置仓库")).toBeTruthy();
  expect(screen.getByText("审查不通过")).toBeTruthy();
  expect(screen.getByText("feature/a")).toBeTruthy();
  expect(screen.getByRole("img", { name: "版本内未包含（abcdef0：fix orders）" })).toBeTruthy();
  expect(screen.getByText("hotfix / abcdef0：紧急修复")).toBeTruthy();
  expect(screen.getByRole("img", { name: /非版本内：hotfix/ })).toBeTruthy();
  expect(screen.getByText("需求未配置仓库：#1")).toBeTruthy();
  expect(screen.getByText("billing")).toBeTruthy();
  expect(screen.getByText(/不参与审查/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "管理需求" }));
  expect(screen.getByText("已选 1 个需求")).toBeTruthy();
  fireEvent.click(screen.getByRole("checkbox", { name: /#1/ }));
  fireEvent.click(screen.getByRole("checkbox", { name: /#2/ }));
  fireEvent.click(screen.getByRole("button", { name: "保存关联" }));
  await waitFor(() => {
    const saved = calls.find((call) => call.startsWith("PUT /api/releases/rel-1/requirements"));
    expect(saved).toContain("req-2");
    expect(saved).not.toContain("req-1");
  });
  fireEvent.click(screen.getByRole("button", { name: "归档版本" }));
  expect(await screen.findByRole("dialog", { name: "归档版本" })).toBeTruthy();
  expect(screen.getByText(/归档后不可改期/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "预览变更" }));
  expect(await screen.findByRole("heading", { name: "归档确认" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "确认归档" }));
  await waitFor(() => {
    expect(calls.some((call) => call.startsWith("POST /api/releases/rel-1/archive"))).toBe(true);
  });
  expect(await screen.findByText("版本已归档，版本号已冻结")).toBeTruthy();
  vi.unstubAllGlobals();
});

test("版本仓库按 Workspace 计算，忽略被覆盖的需求映射", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = url.split("?")[0];
      if (path === "/api/releases") {
        return json({
          items: [
            {
              id: "rel-1",
              name: "V1",
              notes_md: "",
              release_date: "2026-12-08",
              archived_at: null,
              requirement_ids: ["req-1"],
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (path === "/api/requirements") {
        return json({
          items: [
            {
              id: "req-1",
              key: "#1",
              title: "工作区",
              content_md: "",
              cancelled_at: null,
              repositories: [{ repository_id: "repo-a", branch: "stale", mode: "worktree" }],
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
              slug: "orders-ws",
              description: "",
              kind: "virtual",
              requirement_id: "req-1",
              local_state: "not_created",
              archived_at: null,
              repositories: [{ repository_id: "repo-b", branch: "main", mode: "worktree" }],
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
              id: "repo-a",
              alias: "orders",
              remote_url: null,
              commit_compare_branch: "production",
            },
            {
              id: "repo-b",
              alias: "billing",
              remote_url: null,
              commit_compare_branch: "production",
            },
          ],
          total: 2,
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
      <MemoryRouter initialEntries={["/versions/rel-1"]}>
        <Routes>
          <Route path="/versions/:id" element={<VersionDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findAllByRole("link", { name: "billing" })).toHaveLength(1);
  expect(screen.getByRole("img", { name: "未审查" })).toBeTruthy();
  expect(screen.getByText("main")).toBeTruthy();
  expect(screen.queryByRole("link", { name: "orders" })).toBeNull();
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
