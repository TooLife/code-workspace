import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { AppShell } from "../../src/components/AppShell.tsx";
import {
  markSessionUnreadCompleted,
  resetChatDraftStore,
  setLastActiveSession,
} from "../../src/lib/chat-draft-store.ts";
import { resetEntityDndStoreForTests } from "../../src/lib/entity-dnd.ts";
import { resetThemeStoreForTests } from "../../src/lib/theme-store.ts";
import { ChatPage } from "../../src/pages/chat/ChatPage.tsx";
import { RequirementDetailPage } from "../../src/pages/requirements/RequirementsPage.tsx";
import { WorkspaceDetailPage } from "../../src/pages/workbench/WorkspaceDetailPage.tsx";

const MOCK_WORKER_CATALOG = {
  agents: [
    {
      agentId: "claude",
      displayName: "Claude Code",
      shortLabel: "Claude",
      available: true,
      activeTransport: "acp",
      transports: [{ kind: "acp", available: true, note: "官方 ACP" }],
      capabilities: {
        streaming: true,
        nativePlanStream: true,
        interactivePermissions: true,
        mcpInjection: true,
        multiTurnPersistent: true,
      },
    },
    {
      agentId: "grok",
      displayName: "Grok",
      shortLabel: "Grok",
      available: true,
      activeTransport: "desktop_handoff",
      transports: [{ kind: "desktop_handoff", available: true, note: "Grok Build App" }],
      capabilities: {
        streaming: false,
        nativePlanStream: false,
        interactivePermissions: false,
        mcpInjection: false,
        multiTurnPersistent: false,
      },
    },
    {
      agentId: "codex",
      displayName: "Codex",
      shortLabel: "Codex",
      available: true,
      activeTransport: "acp",
      transports: [{ kind: "acp", available: true, note: "官方 ACP" }],
      capabilities: {
        streaming: true,
        nativePlanStream: true,
        interactivePermissions: true,
        mcpInjection: true,
        multiTurnPersistent: true,
      },
    },
    {
      agentId: "antigravity",
      displayName: "Antigravity",
      shortLabel: "Antigravity",
      available: false,
      activeTransport: null,
      transports: [],
      capabilities: {
        streaming: false,
        nativePlanStream: false,
        interactivePermissions: false,
        mcpInjection: false,
        multiTurnPersistent: false,
      },
      installHint: "请安装 agy CLI 或 Antigravity App",
    },
  ],
  overrides: {},
};

function json(body: unknown) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    json: async () => body,
  };
}

function PathProbe() {
  const location = useLocation();
  return <span data-testid="current-path">{location.pathname}</span>;
}

beforeEach(() => {
  resetChatDraftStore();
  resetEntityDndStoreForTests();
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => store.clear(),
  });
  resetThemeStoreForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

test("点击「带入对话」不跳转页面，原地注入底部浮窗；发送时原地后台运行并在上方显示图 2 会话胶囊", async () => {
  const turnPayloads: Array<{ url: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const target = String(url);
      if (target === "/local/worker-agents/catalog") return json(MOCK_WORKER_CATALOG);
      if (target === "/local/team") return json({ enabled: false, member: "", displayName: "" });
      if (target === "/local/settings") {
        return json({
          root: "/tmp/work",
          ai: { baseUrl: "https://llm.test", model: "m1", apiKeySet: true },
        });
      }
      if (target === "/local/mounts") return json({ items: [] });
      if (target.startsWith("/api/chats?") && turnPayloads.length > 0) {
        return json({ items: [{ id: "sess-bg-1", title: "分析订单限流" }], total: 1 });
      }
      if (target === "/api/chats" && init?.method === "POST") {
        return json({
          id: "sess-bg-1",
          title: "分析订单限流",
          pinned: false,
          last_message_at: null,
          created_at: "2026-12-25T00:00:00Z",
          updated_at: "2026-12-25T00:00:00Z",
        });
      }
      if (target === "/local/agent/sessions/sess-bg-1/turns" && init?.method === "POST") {
        turnPayloads.push({ url: target, body: JSON.parse(String(init.body || "{}")) });
        return json({ ok: true });
      }
      if (target.startsWith("/api/requirements")) {
        return json({
          items: [
            {
              id: "req-41",
              key: "D-041",
              title: "渠道商品固定税率改造",
              content_md: "税率说明",
              cancelled_at: null,
              acceptance_items: [],
              created_at: "2026-12-25T00:00:00Z",
              updated_at: "2026-12-25T00:00:00Z",
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (target.startsWith("/api/workspaces")) {
        return json({ items: [], total: 0, page: 1, page_size: 100 });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/requirements/req-41"]}>
        <PathProbe />
        <Routes>
          <Route path="/requirements/:id" element={<RequirementDetailPage />} />
          <Route path="/chat/:id" element={<div>进入完整对话页</div>} />
          <Route path="/chat" element={<div>进入新对话页</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  expect(await screen.findByRole("heading", { name: "渠道商品固定税率改造" })).toBeTruthy();

  // 1. 点击「带入对话」，停留在当前需求页，底部浮窗在输入框行内插入 @引用并展开
  fireEvent.click(screen.getByRole("button", { name: "带入对话" }));
  expect(screen.getByTestId("current-path").textContent).toBe("/requirements/req-41");
  const dockInput = screen.getByLabelText("快捷对话输入框") as HTMLTextAreaElement;
  expect(dockInput.value).toContain("@D-041 渠道商品固定税率改造");

  // 2. 在底部浮窗选择 Claude + Codex 作为 Worker 引擎
  fireEvent.click(screen.getByRole("button", { name: "选择 Worker 执行引擎" }));
  const workerDialog = await screen.findByRole("dialog", { name: "选择 Worker 执行引擎" });
  expect(within(workerDialog).getByText("Claude")).toBeTruthy();
  expect(within(workerDialog).getByText("Grok")).toBeTruthy();
  expect(within(workerDialog).getByText("Codex")).toBeTruthy();
  expect(within(workerDialog).getByText("Antigravity")).toBeTruthy();
  // 未安装的 Antigravity 禁用
  expect(
    within(workerDialog)
      .getByRole("checkbox", { name: /Antigravity/ })
      .hasAttribute("disabled"),
  ).toBe(true);
  fireEvent.click(within(workerDialog).getByRole("checkbox", { name: /Claude/ }));
  fireEvent.click(within(workerDialog).getByRole("checkbox", { name: /Codex/ }));

  // 3. 在行内 @引用后补充指令并回车发送：留在当前页面 + 带上 worker_routing 与 page_context + 上方出现图 2 会话胶囊
  fireEvent.change(dockInput, {
    target: { value: `${dockInput.value}用 Claude 和 Codex 拆解税率改造` },
  });
  fireEvent.keyDown(dockInput, { key: "Enter" });

  await waitFor(() => {
    expect(turnPayloads.length).toBe(1);
  });
  expect(screen.getByTestId("current-path").textContent).toBe("/requirements/req-41");
  expect(turnPayloads[0]?.body.worker_routing).toEqual({
    agents: ["claude", "codex"],
    permission_mode: "edit",
    auto_dispatch: false,
  });
  expect(turnPayloads[0]?.body.page_context).toEqual({
    path: "/requirements/req-41",
    requirement_id: "req-41",
  });

  // 4. 底部浮窗上方出现图 2 风格会话胶囊，点击可进入完整对话页
  const pillsNav = await screen.findByRole("navigation", { name: "场景上下文与对话快捷栏" });
  const pillBtn = await within(pillsNav).findByRole("button", { name: /分析订单限流/ });
  fireEvent.click(pillBtn);
  expect(await screen.findByText("进入完整对话页")).toBeTruthy();
  expect(screen.getByTestId("current-path").textContent).toBe("/chat/sess-bg-1");
});

test("图 2 会话标签栏支持超过 4 个会话时折叠为「更多 +N」下拉并展示已完成未读红点", async () => {
  const sessions = [
    { id: "s6", title: "第六条隐藏会话" },
    { id: "s5", title: "香港交通统计" },
    { id: "s4", title: "新能源项目核查" },
    { id: "s3", title: "税率改造方案" },
    { id: "s2", title: "古籍原文与释义" },
    { id: "s1", title: "通用问答" },
  ];
  setLastActiveSession(sessions[5]);
  markSessionUnreadCompleted("s2");

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const target = String(url);
      if (target.startsWith("/api/chats?") && target.includes("scope=active")) {
        return json({ items: sessions, total: sessions.length });
      }
      if (target === "/local/worker-agents/catalog") return json(MOCK_WORKER_CATALOG);
      if (target === "/local/team") return json({ enabled: false, member: "", displayName: "" });
      if (target === "/local/settings") return json({ root: "/tmp/work" });
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/settings"]}>
        <Routes>
          <Route
            path="/settings"
            element={
              <AppShell>
                <div>设置页</div>
              </AppShell>
            }
          />
          <Route path="/chat/:id" element={<PathProbe />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  const pillsNav = await screen.findByRole("navigation", { name: "场景上下文与对话快捷栏" });
  expect(await within(pillsNav).findByLabelText("已完成未读")).toBeTruthy();
  const moreBtn = within(pillsNav).getByRole("button", { name: /更多 \+3/ });
  fireEvent.click(moreBtn);
  const menu = await screen.findByRole("menu", { name: "更多相关对话" });
  expect(within(menu).getByRole("menuitem", { name: /税率改造方案/ })).toBeTruthy();
  fireEvent.click(within(menu).getByRole("menuitem", { name: /税率改造方案/ }));
  await waitFor(() => {
    expect(screen.getByTestId("current-path").textContent).toBe("/chat/s3");
  });
});

test("Workspace 详情页点击「带入对话」不跳转，且 ChatPage 输入框支持选择多引擎与权限护栏提示", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const target = String(url);
      if (target === "/local/worker-agents/catalog") return json(MOCK_WORKER_CATALOG);
      if (target === "/local/team") return json({ enabled: false, member: "", displayName: "" });
      if (target === "/local/settings") {
        return json({
          root: "/tmp/work",
          ai: { baseUrl: "https://llm.test", model: "m1", apiKeySet: true },
        });
      }
      if (target === "/local/mounts") return json({ items: [] });
      if (target.startsWith("/api/workspaces")) {
        return json({
          items: [
            {
              id: "ws-d41",
              slug: "requirement-d-041",
              description: "税率改造工作台",
              kind: "virtual",
              requirement_id: null,
              archived_at: null,
              repositories: [],
              created_at: "2026-12-25T00:00:00Z",
              updated_at: "2026-12-25T00:00:00Z",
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
  const wsView = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/workspaces/ws-d41"]}>
        <PathProbe />
        <Routes>
          <Route path="/workspaces/:id" element={<WorkspaceDetailPage />} />
          <Route path="/chat" element={<ChatPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  expect(await screen.findByRole("heading", { name: "税率改造工作台" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "带入对话" }));
  expect(screen.getByTestId("current-path").textContent).toBe("/workspaces/ws-d41");
  const wsDockInput = screen.getByLabelText("快捷对话输入框") as HTMLTextAreaElement;
  expect(wsDockInput.value).toContain("@requirement-d-041");
  wsView.unmount();

  // ChatPage 中测试 ComposerWorkerSelector 选引擎 + auto 权限护栏提示
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/chat"]}>
        <Routes>
          <Route path="/chat" element={<ChatPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  const textarea = await screen.findByLabelText("对话输入框");
  fireEvent.focus(textarea);
  fireEvent.click(screen.getByRole("button", { name: "选择 Worker 执行引擎" }));
  const dlg = await screen.findByRole("dialog", { name: "选择 Worker 执行引擎" });
  fireEvent.click(within(dlg).getByRole("checkbox", { name: /Claude/ }));
  fireEvent.click(within(dlg).getByRole("radio", { name: "全自动" }));
  expect(within(dlg).getByText(/全自动权限始终强制保留人工确认卡/)).toBeTruthy();
});

test("非对话页面底部浮窗支持就地输入 @ 与点击「引用」/「Skills」弹出候选列表并完成选择，不跳离当前页", async () => {
  const sentTurns: Array<{ url: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const target = String(url);
      if (target === "/local/worker-agents/catalog") return json(MOCK_WORKER_CATALOG);
      if (target === "/local/team") return json({ enabled: false, member: "", displayName: "" });
      if (target === "/local/settings") {
        return json({
          root: "/tmp/work",
          ai: { baseUrl: "https://llm.test", model: "m1", apiKeySet: true },
        });
      }
      if (target === "/local/mounts") return json({ items: [] });
      if (target === "/local/skills") {
        return json({
          items: [
            {
              id: "code-search",
              name: "代码检索",
              description: "跨仓检索调用链",
              mode: "isolated",
              longRunning: true,
              targetEntity: "repository",
              tools: [],
              triggers: [],
              source: "builtin",
              promptTokens: 100,
            },
          ],
        });
      }
      if (target.startsWith("/api/requirements")) {
        return json({
          items: [
            {
              id: "req-99",
              key: "D-099",
              title: "渠道商品税率自动校验",
              content_md: "",
              cancelled_at: null,
              acceptance_items: [],
              created_at: "2026-12-25T00:00:00Z",
              updated_at: "2026-12-25T00:00:00Z",
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (target.startsWith("/api/repositories")) {
        return json({
          items: [
            {
              id: "repo-1",
              alias: "supply-goods-ms",
              commit_compare_branch: "production",
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (target.startsWith("/api/workspaces")) {
        return json({
          items: [
            {
              id: "ws-d99",
              slug: "requirement-d-099",
              description: "税率校验工作台",
              kind: "virtual",
              requirement_id: "req-99",
              archived_at: null,
              repositories: [],
              created_at: "2026-12-25T00:00:00Z",
              updated_at: "2026-12-25T00:00:00Z",
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (target === "/api/chats" && init?.method === "POST") {
        return json({
          id: "sess-at-1",
          title: "税率引用测试",
          pinned: false,
          last_message_at: null,
          created_at: "2026-12-25T00:00:00Z",
          updated_at: "2026-12-25T00:00:00Z",
        });
      }
      if (target === "/local/agent/sessions/sess-at-1/turns" && init?.method === "POST") {
        sentTurns.push({ url: target, body: JSON.parse(String(init.body || "{}")) });
        return json({ ok: true });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/workspaces/ws-d99"]}>
        <PathProbe />
        <Routes>
          <Route path="/workspaces/:id" element={<WorkspaceDetailPage />} />
          <Route path="/chat" element={<div>跳走了</div>} />
          <Route path="/chat/:id" element={<div>跳走了</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  expect(await screen.findByRole("heading", { name: "税率校验工作台" })).toBeTruthy();

  // 1. 聚焦底部浮窗并直接键入 @ 触发引用候选弹层，且停留在当前工作台页
  const dockInput = screen.getByLabelText("快捷对话输入框") as HTMLTextAreaElement;
  fireEvent.focus(dockInput);
  fireEvent.change(dockInput, { target: { value: "@supply", selectionStart: 7 } });
  const mentionList = await screen.findByRole("listbox", { name: "引用实体" });
  const repoOpt = await within(mentionList).findByRole("option", { name: /supply-goods-ms/ });
  fireEvent.mouseDown(repoOpt);

  expect(screen.getByTestId("current-path").textContent).toBe("/workspaces/ws-d99");
  expect(dockInput.value).toContain("@supply-goods-ms");

  // 2. 点击工具栏「引用」按钮也不跳离当前页，原地弹出引用列表并可选中需求（以行内 @标签 形式插入）
  fireEvent.click(screen.getByRole("button", { name: "引用" }));
  const mentionList2 = await screen.findByRole("listbox", { name: "引用实体" });
  const reqOpt = await within(mentionList2).findByRole("option", {
    name: /D-099 渠道商品税率自动校验/,
  });
  fireEvent.mouseDown(reqOpt);
  expect(screen.getByTestId("current-path").textContent).toBe("/workspaces/ws-d99");
  expect(dockInput.value).toContain("@supply-goods-ms");
  expect(dockInput.value).toContain("@D-099 渠道商品税率自动校验");

  // 3. 点击工具栏「Skills」按钮原地弹出 Skill 选择列表，选中后不跳离当前页
  fireEvent.click(screen.getByRole("button", { name: "Skills" }));
  const skillList = await screen.findByRole("listbox", { name: "选择应用内 Skill" });
  const skillOpt = await within(skillList).findByRole("option", { name: /code-search/ });
  fireEvent.mouseDown(skillOpt);
  expect(screen.getByTestId("current-path").textContent).toBe("/workspaces/ws-d99");
  const modeBar = await screen.findByRole("list", { name: "已选对话模式" });
  expect(within(modeBar).getByText("/code-search")).toBeTruthy();

  // 4. 回车发送，带上选中的 mentions 与 skill，且不离开当前页面
  fireEvent.keyDown(dockInput, { key: "Enter" });
  await waitFor(() => {
    expect(sentTurns.length).toBe(1);
  });
  expect(screen.getByTestId("current-path").textContent).toBe("/workspaces/ws-d99");
  expect(sentTurns[0]?.body.skill).toEqual({ id: "code-search" });
  expect(sentTurns[0]?.body.mentions).toEqual([
    { type: "repository", id: "repo-1", label: "supply-goods-ms" },
    { type: "requirement", id: "req-99", label: "D-099 渠道商品税率自动校验" },
  ]);
});

test("行内 @ 引用删除同步、语义摘要标题与单行紧凑胶囊栏", async () => {
  const createdTitles: string[] = [];
  const sentTurns: Array<{ url: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const target = String(url);
      if (target === "/local/worker-agents/catalog") return json(MOCK_WORKER_CATALOG);
      if (target === "/local/team") return json({ enabled: false, member: "", displayName: "" });
      if (target === "/local/settings") {
        return json({
          root: "/tmp/work",
          ai: { baseUrl: "https://llm.test", model: "m1", apiKeySet: true },
        });
      }
      if (target === "/local/mounts") return json({ items: [] });
      if (target.startsWith("/api/workspaces")) {
        return json({
          items: [
            {
              id: "ws-d41",
              slug: "requirement-d-041",
              description: "税率改造工作台",
              kind: "virtual",
              requirement_id: null,
              archived_at: null,
              repositories: [],
              created_at: "2026-12-25T00:00:00Z",
              updated_at: "2026-12-25T00:00:00Z",
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (target === "/api/chats" && init?.method === "POST") {
        const body = JSON.parse(String(init.body || "{}")) as { title?: string };
        createdTitles.push(String(body.title || ""));
        return json({
          id: "sess-sched-1",
          title: body.title || "新对话",
          pinned: false,
          last_message_at: null,
          created_at: "2026-12-25T00:00:00Z",
          updated_at: "2026-12-25T00:00:00Z",
        });
      }
      if (target === "/local/agent/sessions/sess-sched-1/turns" && init?.method === "POST") {
        sentTurns.push({ url: target, body: JSON.parse(String(init.body || "{}")) });
        return json({ ok: true });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { container } = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/workspaces/ws-d41"]}>
        <Routes>
          <Route path="/workspaces/:id" element={<WorkspaceDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  expect(await screen.findByRole("heading", { name: "税率改造工作台" })).toBeTruthy();

  // 1. 点击「带入对话」将 @requirement-d-041 直接放入输入框行内，不在上方固定额外芯片栏
  fireEvent.click(screen.getByRole("button", { name: "带入对话" }));
  const dockInput = screen.getByLabelText("快捷对话输入框") as HTMLTextAreaElement;
  expect(dockInput.value).toContain("@requirement-d-041");
  expect(container.querySelector(".glass-dock-mention-chip")).toBeNull();

  // 2. 清空输入框内容后，引用状态同步清空（不再残留快捷建议或旧引用）
  fireEvent.change(dockInput, { target: { value: "", selectionStart: 0 } });
  expect(container.querySelector(".glass-dock-suggestions")).toBeNull();

  // 3. 输入排期指令发送，自动摘要出简洁语义标题「2026-12-24版本排期」，且旧引用不会混入 mentions
  fireEvent.change(dockInput, {
    target: { value: "加到2026-12-24的版本中，之后再把2026-12-24归档", selectionStart: 25 },
  });
  fireEvent.keyDown(dockInput, { key: "Enter" });

  await waitFor(() => {
    expect(sentTurns.length).toBe(1);
  });
  expect(createdTitles[0]).toBe("2026-12-24版本排期");
  expect(sentTurns[0]?.body.mentions).toEqual([]);
});

test("底部浮窗输入框多行输入与行内 @引用时自动弹高，超出上限再滚动，清空后回落", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const target = String(url);
      if (target === "/local/worker-agents/catalog") return json(MOCK_WORKER_CATALOG);
      if (target === "/local/team") return json({ enabled: false, member: "", displayName: "" });
      if (target === "/local/settings") return json({ root: "/tmp/work" });
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/settings"]}>
        <Routes>
          <Route
            path="/settings"
            element={
              <AppShell>
                <div>设置页</div>
              </AppShell>
            }
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  const dockInput = (await screen.findByLabelText("快捷对话输入框")) as HTMLTextAreaElement;
  let mockScrollHeight = 29;
  Object.defineProperty(dockInput, "scrollHeight", {
    configurable: true,
    get: () => mockScrollHeight,
  });

  // 1. 多行输入（84px，未超 180px 上限）自动弹高且不显示滚动条
  mockScrollHeight = 84;
  fireEvent.focus(dockInput);
  fireEvent.change(dockInput, {
    target: {
      value:
        "@D-039 库销比预警-移动端 generate workspace, related repos: @application-platform-h5 @application-serverless @supply-goods-ms",
      selectionStart: 100,
    },
  });
  expect(dockInput.style.height).toBe("84px");
  expect(dockInput.style.overflowY).toBe("hidden");

  // 2. 超出最大高度（240px > 180px）封顶并开启内部滚动
  mockScrollHeight = 240;
  fireEvent.change(dockInput, {
    target: { value: "line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9" },
  });
  expect(dockInput.style.height).toBe("180px");
  expect(dockInput.style.overflowY).toBe("auto");

  // 3. 清空后自动回落到编辑态最小高度且隐藏滚动条
  mockScrollHeight = 29;
  fireEvent.change(dockInput, { target: { value: "", selectionStart: 0 } });
  expect(dockInput.style.height).toBe("36px");
  expect(dockInput.style.overflowY).toBe("hidden");
});

test("执行引擎弹层通过 Portal 挂载到 body 脱离 overflow:hidden 容器，且按锚点坐标定位与点外关闭正常", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const target = String(url);
      if (target === "/local/worker-agents/catalog") return json(MOCK_WORKER_CATALOG);
      if (target === "/local/team") return json({ enabled: false, member: "", displayName: "" });
      if (target === "/local/settings") {
        return json({
          root: "/tmp/work",
          ai: { baseUrl: "https://llm.test", model: "m1", apiKeySet: true },
        });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/chat"]}>
        <Routes>
          <Route path="/chat" element={<ChatPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  const textarea = await screen.findByLabelText("对话输入框");
  fireEvent.focus(textarea);
  const trigger = screen.getByRole("button", { name: "选择 Worker 执行引擎" });
  vi.spyOn(trigger.parentElement!, "getBoundingClientRect").mockReturnValue({
    x: 120,
    y: 620,
    top: 620,
    left: 120,
    bottom: 648,
    right: 210,
    width: 90,
    height: 28,
    toJSON: () => ({}),
  });

  fireEvent.click(trigger);
  const dialog = await screen.findByRole("dialog", { name: "选择 Worker 执行引擎" });

  // 关键断言：弹层必须通过 Portal 直接挂到 document.body，不得困在 .chat-composer-bar-inner 的 overflow:hidden 内部
  expect(dialog.parentElement).toBe(document.body);
  expect(dialog.closest(".chat-composer-bar-inner")).toBeNull();
  expect(dialog.style.left).toBe("120px");
  expect(dialog.style.bottom).not.toBe("");

  // 点击弹层内部勾选 Claude 不应关闭弹层，也不应折叠编辑器
  fireEvent.click(within(dialog).getByRole("checkbox", { name: /Claude/ }));
  expect(screen.getByRole("dialog", { name: "选择 Worker 执行引擎" })).toBeTruthy();

  // 点击外部关闭弹层
  fireEvent.mouseDown(document.body);
  await waitFor(() => {
    expect(screen.queryByRole("dialog", { name: "选择 Worker 执行引擎" })).toBeNull();
  });
});
