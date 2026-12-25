import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { SettingsPage } from "../../src/pages/settings/SettingsPage.tsx";
import {
  RequirementDetailPage,
  RequirementsPage,
} from "../../src/pages/requirements/RequirementsPage.tsx";
import { WorkspaceDetailPage } from "../../src/pages/workbench/WorkspaceDetailPage.tsx";
import { VersionDetailPage } from "../../src/pages/versions/VersionsPage.tsx";

function json(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => "application/json" },
    json: async () => body,
  };
}

test("设置页支持版本号开关、编辑开始版本号、全量预览，且通知保存失败展示错误提示", async () => {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const target = String(url);
      calls.push(`${init?.method || "GET"} ${target}`);
      if (target === "/local/settings") {
        return json({ root: "/tmp/work", git: "git", gitReady: true, tools: {}, ai: {} });
      }
      if (target === "/api/settings/version-numbering" && init?.method === "PUT") {
        const body = JSON.parse(String(init.body || "{}")) as {
          enabled?: boolean;
          start_version?: string;
        };
        return json({
          enabled: body.enabled !== false,
          baseline: "V1.9.12",
          start_version: body.start_version || "V1.9.26",
          latest: "V1.9.25",
          published_count: 1,
          items: [
            {
              id: "rel-old",
              release_date: "2026-12-11",
              current_name: "V1.9.25",
              next_name: body.enabled === false ? "2026-12-11" : "V1.9.25",
              status: "archived",
              frozen: true,
              changed: false,
            },
            {
              id: "rel-new",
              release_date: "2026-12-22",
              current_name: body.enabled === false ? "2026-12-22" : body.start_version || "V1.9.26",
              next_name: body.enabled === false ? "2026-12-22" : body.start_version || "V1.9.26",
              status: "planned",
              frozen: false,
              changed: false,
            },
          ],
        });
      }
      if (target === "/api/settings/version-numbering") {
        return json({
          enabled: true,
          baseline: "V1.9.12",
          start_version: "V1.9.26",
          latest: "V1.9.25",
          published_count: 1,
          items: [
            {
              id: "rel-old",
              release_date: "2026-12-11",
              current_name: "V1.9.25",
              next_name: "V1.9.25",
              status: "archived",
              frozen: true,
              changed: false,
            },
            {
              id: "rel-new",
              release_date: "2026-12-22",
              current_name: "V1.9.26",
              next_name: "V1.9.26",
              status: "planned",
              frozen: false,
              changed: false,
            },
          ],
        });
      }
      if (target.startsWith("/api/settings/version-numbering/preview")) {
        return json({
          enabled: true,
          start_version: "V2.0.0",
          summary: "开启版本号，未发布版本从 V2.0.0 起顺延。V1.9.26 → V2.0.0",
          token: "1:V2.0.0",
          merged: false,
          items: [
            {
              id: "rel-old",
              release_date: "2026-12-11",
              current_name: "V1.9.25",
              next_name: "V1.9.25",
              status: "archived",
              frozen: true,
              changed: false,
            },
            {
              id: "rel-new",
              release_date: "2026-12-22",
              current_name: "V1.9.26",
              next_name: "V2.0.0",
              status: "planned",
              frozen: false,
              changed: true,
            },
          ],
        });
      }
      if (target === "/api/settings/push-plan") {
        return json({ project_name: "", version_type: "" });
      }
      if (target === "/api/notifications" && init?.method === "PUT") {
        return json({ code: "WEBHOOK_INVALID", message: "请填写企业微信官方群机器人地址" }, 400);
      }
      if (target === "/api/notifications") return json([]);
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/settings#settings-version-numbering"]}>
        <Routes>
          <Route path="/settings" element={<SettingsPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  const toggle = await screen.findByRole("switch", { name: "开启版本号功能" });
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(screen.getByText("2026-12-11")).toBeTruthy();
  expect(screen.getByText("2026-12-22")).toBeTruthy();

  fireEvent.change(screen.getByLabelText("开始版本号"), { target: { value: "V2.0.0" } });
  expect(await screen.findByText("V2.0.0")).toBeTruthy();
  expect(screen.getByText("将变更 1 项")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "保存版本号设置" }));
  await waitFor(() => {
    expect(calls.some((call) => call === "PUT /api/settings/version-numbering")).toBe(true);
  });

  fireEvent.click(screen.getByRole("button", { name: /^通知配置/ }));
  fireEvent.change(screen.getAllByLabelText("Webhook")[0], {
    target: { value: "https://example.com/bad-hook" },
  });
  fireEvent.click(screen.getAllByRole("button", { name: "保存通知" })[0]);
  expect(await screen.findByText("请填写企业微信官方群机器人地址")).toBeTruthy();
  vi.unstubAllGlobals();
});

test("新建需求失败展示报错，且需求详情正确渲染 Markdown 正文", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const target = String(url);
      if (target === "/api/requirements" && init?.method === "POST") {
        return json({ code: "REQUIREMENT_KEY_TAKEN", message: "需求标识已存在" }, 409);
      }
      if (target.startsWith("/api/requirements")) {
        return json({
          items: [
            {
              id: "req-1",
              key: "#33019",
              title: "交易平台准入",
              content_md: "## 改造背景\n\n- 支持限价校验",
              cancelled_at: null,
              acceptance_items: [],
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
  const { unmount } = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/requirements"]}>
        <Routes>
          <Route path="/requirements" element={<RequirementsPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "新建需求" }));
  fireEvent.change(screen.getByLabelText("需求编号"), { target: { value: "#33019" } });
  fireEvent.change(screen.getByLabelText("标题"), { target: { value: "重复需求" } });
  fireEvent.click(screen.getByRole("button", { name: "创建" }));
  expect(await screen.findByText("需求标识已存在")).toBeTruthy();
  unmount();

  const client2 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client2}>
      <MemoryRouter initialEntries={["/requirements/req-1"]}>
        <Routes>
          <Route path="/requirements/:id" element={<RequirementDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByRole("heading", { level: 2, name: "改造背景" })).toBeTruthy();
  expect(screen.getByText("支持限价校验")).toBeTruthy();
  vi.unstubAllGlobals();
});

test("虚拟 Workspace 展示远端提交记录且删除走后端 DELETE 接口", async () => {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const target = String(url);
      calls.push(`${init?.method || "GET"} ${target}`);
      if (target.startsWith("/api/workspaces/ws-v1") && init?.method === "DELETE") {
        return { ok: true, status: 204, headers: { get: () => "" }, json: async () => undefined };
      }
      if (target.startsWith("/api/workspaces")) {
        return json({
          items: [
            {
              id: "ws-v1",
              slug: "ws-virtual-demo",
              description: "虚拟测试",
              kind: "virtual",
              requirement_id: null,
              archived_at: null,
              local_state: "not_created",
              repositories: [{ repository_id: "repo-1", branch: "feat/demo", mode: "worktree" }],
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (target.startsWith("/api/repositories")) {
        return json({
          items: [{ id: "repo-1", alias: "orders", commit_compare_branch: "production" }],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (target === "/local/mounts") return json({ items: [] });
      if (target.includes("/commits")) {
        return json({
          commits: [
            {
              hash: "abcdef1234567890",
              shortHash: "abcdef1",
              subject: "feat: remote commit",
              author: "Dev",
              authoredAt: "2026-12-09T00:00:00Z",
            },
          ],
          total: 1,
          hasMore: false,
          branch: "feat/demo",
          baseRef: "origin/production",
        });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/workspaces/ws-v1"]}>
        <Routes>
          <Route path="/workspaces/:id" element={<WorkspaceDetailPage />} />
          <Route path="/workspaces" element={<p>已返回列表</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("feat: remote commit")).toBeTruthy();
  expect(screen.queryByText(/创建人 未记录/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "更多工作区操作" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "删除" }));
  fireEvent.change(screen.getByLabelText("输入 ws-virtual-demo 确认"), {
    target: { value: "ws-virtual-demo" },
  });
  fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
  expect(await screen.findByText("已返回列表")).toBeTruthy();
  expect(calls).toContain("DELETE /api/workspaces/ws-v1");
  expect(calls.some((call) => call.includes("/local/workspaces/ws-v1/remove"))).toBe(false);
  vi.unstubAllGlobals();
});

test("版本详情展示中文审查结论与脚本变更未完成提示", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const target = String(url);
      if (target.startsWith("/api/releases")) {
        return json({
          items: [
            {
              id: "rel-1",
              name: "V1.9.14",
              release_date: "2026-12-20",
              notes_md: "版本说明",
              archived_at: null,
              published_at: null,
              requirement_ids: [],
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (target.startsWith("/api/reviews")) {
        return json({
          items: [{ id: "rev-1", release_id: "rel-1", result: "WARN", summary: "审查摘要" }],
          total: 1,
          page: 1,
          page_size: 20,
        });
      }
      if (target === "/local/releases/rel-1/audit") {
        return json({
          stale: false,
          results: [],
          excluded: [],
          uncovered: [],
          scriptChanges: { status: "incomplete", items: [] },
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
  expect(await screen.findByText("审查未通过")).toBeTruthy();
  expect(screen.queryByText("WARN")).toBeNull();
  expect(screen.getByText("脚本变更未完成检查")).toBeTruthy();
  vi.unstubAllGlobals();
});
