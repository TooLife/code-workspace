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
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { resetChatDraftStore } from "../../src/lib/chat-draft-store.ts";
import { ChatPage } from "../../src/pages/chat/ChatPage.tsx";
import { RepositoryDetailPage } from "../../src/pages/repositories/RepositoriesPage.tsx";
import {
  RequirementDetailPage,
  RequirementsPage,
} from "../../src/pages/requirements/RequirementsPage.tsx";
import { VersionsPage } from "../../src/pages/versions/VersionsPage.tsx";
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

test("仓库与 Workspace 详情页统一采用全宽标题头部，去掉冗余 REPOSITORY 眉题并明确主操作", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = String(url).split("?")[0];
      if (path === "/api/repositories") {
        return json({
          items: [
            {
              id: "repo-1",
              alias: "supply-goods-ms",
              remote_url: "git@example.com:team/supply-goods-ms.git",
              commit_compare_branch: "production",
              review_enabled: true,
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
              slug: "req-long-title",
              description: "超长中文工作台标题用于验证不再被右侧按钮组挤压或单行省略截断",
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
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  // 仓库详情：统一 vd-header、无 REPOSITORY 眉题、克隆到本机为主操作
  const repo = render(
    <QueryClientProvider client={makeClient()}>
      <MemoryRouter initialEntries={["/repositories/repo-1"]}>
        <Routes>
          <Route path="/repositories/:id" element={<RepositoryDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByRole("heading", { name: "supply-goods-ms" })).toBeTruthy();
  expect(screen.queryByText("REPOSITORY")).toBeNull();
  expect(repo.container.querySelector(".detail-hero")).toBeNull();
  expect(repo.container.querySelector("header.vd-header.repo-detail-header")).not.toBeNull();
  expect(screen.getByRole("button", { name: "克隆到本机" }).className).toContain("primary");
  repo.unmount();

  // Workspace 详情：采用统一两段头部（独立操作行不挤压长标题）
  const ws = render(
    <QueryClientProvider client={makeClient()}>
      <MemoryRouter initialEntries={["/workspaces/ws-1"]}>
        <Routes>
          <Route path="/workspaces/:id" element={<WorkspaceDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(
    await screen.findByRole("heading", {
      name: "超长中文工作台标题用于验证不再被右侧按钮组挤压或单行省略截断",
    }),
  ).toBeTruthy();
  expect(ws.container.querySelector("header.vd-header.workspace-detail-header")).not.toBeNull();
  expect(ws.container.querySelector(".workspace-detail-actions")).not.toBeNull();
  ws.unmount();

  vi.unstubAllGlobals();
});

test("版本列表卡片头去掉重复「详情」入口，工作台卡片页脚去掉重复仓库数", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = String(url).split("?")[0];
      if (path === "/api/releases") {
        return json({
          items: [
            {
              id: "rel-1",
              name: "V2.1.0",
              notes_md: "",
              release_date: "2026-12-25",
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
            { id: "req-1", key: "#501", title: "定价策略", content_md: "", cancelled_at: null },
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
              slug: "pricing-ws",
              description: "定价工作台",
              kind: "local",
              requirement_id: "req-1",
              archived_at: null,
              updated_at: "2026-12-13T10:00:00Z",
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
          items: [{ id: "repo-1", alias: "pricing-ms", remote_url: null }],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  // 版本列表：标题本身直达详情，不再重复渲染右侧「详情」按钮
  const ver = render(
    <QueryClientProvider client={makeClient()}>
      <MemoryRouter initialEntries={["/versions"]}>
        <VersionsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByRole("heading", { name: "V2.1.0" })).toBeTruthy();
  expect(ver.container.querySelector(".vr-enter-link")).toBeNull();
  expect(screen.getByRole("link", { name: /V2\.1\.0/ }).getAttribute("href")).toBe(
    "/versions/rel-1",
  );
  ver.unmount();

  // 工作台卡片：中部已显示 pricing-ms，页脚不再重复显示「1 个仓库」
  const wb = render(
    <QueryClientProvider client={makeClient()}>
      <MemoryRouter initialEntries={["/workspaces"]}>
        <WorkbenchPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByRole("heading", { name: "定价工作台" })).toBeTruthy();
  expect(screen.getByText("pricing-ms")).toBeTruthy();
  expect(wb.container.querySelector(".wb-card-foot-meta")?.textContent).not.toContain("个仓库");
  wb.unmount();

  vi.unstubAllGlobals();
});

test("新建与编辑需求弹窗去掉冗余解释文案并采用固定底栏可滚动表单结构", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = String(url).split("?")[0];
      if (path === "/api/requirements") {
        return json({
          items: [
            {
              id: "req-1",
              key: "#501",
              title: "定价策略",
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
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  // 新建需求弹窗
  const listView = render(
    <QueryClientProvider client={makeClient()}>
      <MemoryRouter initialEntries={["/requirements"]}>
        <RequirementsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "新建需求" }));
  const createDialog = screen.getByRole("dialog", { name: "创建需求" });
  expect(createDialog.className).toContain("req-form-dialog");
  expect(createDialog.querySelector(".req-form-body")).not.toBeNull();
  expect(screen.queryByText(/需求只管理编号、标题、正文与验收项/)).toBeNull();
  listView.unmount();

  // 编辑需求弹窗
  const detailView = render(
    <QueryClientProvider client={makeClient()}>
      <MemoryRouter initialEntries={["/requirements/req-1"]}>
        <Routes>
          <Route path="/requirements/:id" element={<RequirementDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "编辑需求" }));
  const editDialog = screen.getByRole("dialog", { name: "编辑需求" });
  expect(editDialog.className).toContain("req-form-dialog");
  expect(editDialog.querySelector(".req-form-body")).not.toBeNull();
  expect(screen.queryByText(/修改需求标题、Markdown 正文与验收项/)).toBeNull();
  detailView.unmount();

  vi.unstubAllGlobals();
});

test("对话欢迎页去掉重复品牌徽标与长说明段，保留核心标题与紧凑快捷入口", async () => {
  resetChatDraftStore();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (String(url) === "/local/settings") {
        return json({
          root: "/tmp/work",
          ai: { baseUrl: "https://llm.test", model: "demo", apiKeySet: true },
        });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  const { container } = render(
    <QueryClientProvider client={makeClient()}>
      <MemoryRouter initialEntries={["/chat"]}>
        <ChatPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );

  expect(
    await screen.findByRole("heading", { name: "用对话驱动需求、工作台与发布排期" }),
  ).toBeTruthy();
  expect(container.querySelector(".chat-welcome-badge")).toBeNull();
  expect(screen.queryByText(/描述你的研发任务或输入/)).toBeNull();
  // 快捷入口保留功能与标题，压缩为紧凑芯片形态（不再渲染双行副文案）
  const codeSearchBtn = screen.getByRole("button", { name: "全链路代码检索" });
  expect(codeSearchBtn.getAttribute("title")).toContain("跨本机仓库追踪");
  expect(container.querySelectorAll(".chat-starter-card > span")).toHaveLength(0);

  vi.unstubAllGlobals();
});
