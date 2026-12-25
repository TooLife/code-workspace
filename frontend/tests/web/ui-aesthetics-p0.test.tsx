Object.defineProperty(window, "matchMedia", {
  writable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }),
});

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import {
  RepositoriesPage,
  RepositoryDetailPage,
} from "../../src/pages/repositories/RepositoriesPage.tsx";
import {
  RequirementDetailPage,
  RequirementsPage,
} from "../../src/pages/requirements/RequirementsPage.tsx";
import { SettingsPage } from "../../src/pages/settings/SettingsPage.tsx";
import { ArchiveCenterPage } from "../../src/pages/versions/ArchiveCenterPage.tsx";
import { UnscheduledPage, VersionsPage } from "../../src/pages/versions/VersionsPage.tsx";
import { WorkbenchPage } from "../../src/pages/workbench/WorkbenchPage.tsx";
import { WorkspaceDetailPage } from "../../src/pages/workbench/WorkspaceDetailPage.tsx";

function json(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => "application/json" },
    json: async () => body,
  };
}

function makeClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

test("设置页移除重复顶部概览条、冗余副标题与子面板重复标题，同时保留全部功能入口", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const target = String(url);
      if (target === "/local/mcp/servers") return json({ items: [] });
      if (target === "/local/agent/tools") {
        return json({
          items: [],
          disabledTools: [],
          summary: {
            total: 0,
            chatTools: 0,
            skillTools: 0,
            enabledCount: 0,
            disabledCount: 0,
            totalTokens: 0,
          },
        });
      }
      if (target === "/local/skills/catalog") {
        return json({ items: [], declarativeTools: [], userSkillsDir: "/tmp/.cwm-client/skills" });
      }
      return json({
        root: "/tmp/work",
        git: "git",
        gitReady: true,
        tools: {},
        ai: { baseUrl: "https://example.test", model: "demo", apiKeySet: true },
      });
    }),
  );

  const { container } = render(
    <QueryClientProvider client={makeClient()}>
      <MemoryRouter initialEntries={["/settings"]}>
        <SettingsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );

  expect(await screen.findByRole("heading", { name: "AI 与路由" })).toBeTruthy();
  expect(container.querySelector(".settings-telemetry-strip")).toBeNull();
  expect(screen.queryByText("Agent 控制面 · 本机运行时与工作台配置")).toBeNull();

  // 切到 MCP 服务器：不再重复子面板标题
  fireEvent.click(screen.getByRole("button", { name: /^MCP 服务器/ }));
  expect(screen.getByRole("heading", { name: "MCP 服务器" })).toBeTruthy();
  expect(screen.queryByText(/已挂载本机 MCP 服务器/)).toBeNull();
  expect(screen.getByRole("button", { name: "新增 MCP 服务器" })).toBeTruthy();

  // 切到 Agent Tools：不再重复子面板标题
  fireEvent.click(screen.getByRole("button", { name: /^Agent Tools/ }));
  expect(screen.getByRole("heading", { name: "Agent Tools" })).toBeTruthy();
  expect(screen.queryByText(/系统内置 Agent Tools/)).toBeNull();

  // 切到 Skills 管理：不再重复子面板标题
  fireEvent.click(screen.getByRole("button", { name: /^Skills 管理/ }));
  expect(screen.getByRole("heading", { name: "Skills 管理" })).toBeTruthy();
  expect(screen.queryByText(/系统内置与自定义 Skills/)).toBeNull();
  expect(screen.getByRole("button", { name: "新建自定义 Skill" })).toBeTruthy();

  vi.unstubAllGlobals();
});

test("列表页接口失败时只展示可重试错误态，不渲染矛盾空态", async () => {
  let workspacesAttempt = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = String(url).split("?")[0];
      if (path === "/api/workspaces") {
        workspacesAttempt += 1;
        if (workspacesAttempt === 1) {
          return json({ code: "DB_DOWN", message: "数据库连接失败" }, 503);
        }
        return json({ items: [], total: 0, page: 1, page_size: 100 });
      }
      if (path === "/api/requirements") {
        return json({ code: "REQ_ERR", message: "需求服务不可用" }, 500);
      }
      if (path === "/api/releases") {
        return json({ code: "REL_ERR", message: "版本服务不可用" }, 500);
      }
      if (path === "/api/repositories") {
        return json({ code: "REPO_ERR", message: "仓库服务不可用" }, 500);
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  // 工作台：报错时不应出现「还没有 Workspace」，点击重新加载可恢复
  const wb = render(
    <QueryClientProvider client={makeClient()}>
      <MemoryRouter initialEntries={["/workspaces"]}>
        <WorkbenchPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("工作台加载失败")).toBeTruthy();
  expect(screen.getByText("数据库连接失败")).toBeTruthy();
  expect(screen.queryByText("还没有 Workspace")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
  expect(await screen.findByText("还没有 Workspace")).toBeTruthy();
  wb.unmount();

  // 需求列表：报错时不应出现「还没有需求」
  const req = render(
    <QueryClientProvider client={makeClient()}>
      <MemoryRouter initialEntries={["/requirements"]}>
        <RequirementsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("需求列表加载失败")).toBeTruthy();
  expect(screen.getByText("需求服务不可用")).toBeTruthy();
  expect(screen.queryByText("还没有需求")).toBeNull();
  req.unmount();

  // 版本列表：报错时不应出现「从一个发布日期开始」
  const ver = render(
    <QueryClientProvider client={makeClient()}>
      <MemoryRouter initialEntries={["/versions"]}>
        <VersionsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("版本列表加载失败")).toBeTruthy();
  expect(screen.getByText("版本服务不可用")).toBeTruthy();
  expect(screen.queryByText("从一个发布日期开始")).toBeNull();
  ver.unmount();

  // 仓库列表：报错时不应出现「还没有仓库」
  const repo = render(
    <QueryClientProvider client={makeClient()}>
      <MemoryRouter initialEntries={["/repositories"]}>
        <RepositoriesPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("仓库列表加载失败")).toBeTruthy();
  expect(screen.getByText("仓库服务不可用")).toBeTruthy();
  expect(screen.queryByText("还没有仓库")).toBeNull();
  repo.unmount();

  vi.unstubAllGlobals();
});

test("详情页找不到实体时展示明确说明与返回列表入口", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => json({ items: [], total: 0, page: 1, page_size: 100 })),
  );

  const ws = render(
    <QueryClientProvider client={makeClient()}>
      <MemoryRouter initialEntries={["/workspaces/missing-id"]}>
        <Routes>
          <Route path="/workspaces/:id" element={<WorkspaceDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("找不到该 Workspace")).toBeTruthy();
  expect(screen.getByRole("link", { name: "返回工作台" })).toBeTruthy();
  ws.unmount();

  const repo = render(
    <QueryClientProvider client={makeClient()}>
      <MemoryRouter initialEntries={["/repositories/missing-id"]}>
        <Routes>
          <Route path="/repositories/:id" element={<RepositoryDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("找不到该仓库")).toBeTruthy();
  expect(screen.getByRole("link", { name: "返回仓库列表" })).toBeTruthy();
  repo.unmount();

  vi.unstubAllGlobals();
});

test("清除无意义占位文案，并收敛待排期、需求详情与归档中心的重复结构", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = String(url).split("?")[0];
      if (path === "/api/workspaces") {
        return json({
          items: [
            {
              id: "ws-1",
              slug: "demo-ws",
              description: "",
              kind: "virtual",
              requirement_id: null,
              archived_at: null,
              repositories: [],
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
              key: "#101",
              title: "订单限流",
              content_md: "内容",
              cancelled_at: null,
              acceptance_items: [],
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (path === "/api/archive/requirements") {
        return json({
          items: [
            {
              id: "req-arch",
              key: "#99",
              title: "历史需求",
              content_md: "",
              cancelled_at: null,
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (path === "/api/releases") {
        return json({
          items: [
            {
              id: "rel-arch",
              name: "V1.0.0",
              notes_md: "",
              release_date: "2026-11-01",
              archived_at: "2026-11-02",
              requirement_ids: ["req-arch"],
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

  // 工作台无描述时不渲染「未添加说明」
  const wb = render(
    <QueryClientProvider client={makeClient()}>
      <MemoryRouter initialEntries={["/workspaces"]}>
        <WorkbenchPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("demo-ws")).toBeTruthy();
  expect(screen.queryByText("未添加说明")).toBeNull();
  wb.unmount();

  // 待排期页不重复渲染二级「待排期需求」面板标题
  const unscheduled = render(
    <QueryClientProvider client={makeClient()}>
      <MemoryRouter initialEntries={["/versions/unscheduled"]}>
        <UnscheduledPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("订单限流")).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "待排期需求" })).toBeNull();
  unscheduled.unmount();

  // 需求详情页移除与面板标题重复的统计命令栏
  const reqDetail = render(
    <QueryClientProvider client={makeClient()}>
      <MemoryRouter initialEntries={["/requirements/req-1"]}>
        <Routes>
          <Route path="/requirements/:id" element={<RequirementDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByRole("heading", { name: "订单限流" })).toBeTruthy();
  expect(reqDetail.container.querySelector(".vd-command-bar")).toBeNull();
  expect(screen.getByRole("button", { name: "带入对话" })).toBeTruthy();
  reqDetail.unmount();

  // 归档中心去掉异构总数胶囊、统一 Search 组件，且无说明版本不渲染「未添加版本说明」
  const arch = render(
    <QueryClientProvider client={makeClient()}>
      <MemoryRouter initialEntries={["/versions/archives"]}>
        <ArchiveCenterPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByRole("heading", { name: "V1.0.0" })).toBeTruthy();
  expect(screen.queryByText("未添加版本说明")).toBeNull();
  expect(arch.container.querySelector(".agent-page-header .agent-count-pill")).toBeNull();
  expect(arch.container.querySelector(".agent-page-header .search")).not.toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /需求/ }));
  await waitFor(() => {
    expect(screen.getByText("历史需求")).toBeTruthy();
  });
  expect(arch.container.querySelector(".archive-group-hint")).toBeNull();
  arch.unmount();

  vi.unstubAllGlobals();
});
