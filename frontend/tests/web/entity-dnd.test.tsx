import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { AppShell } from "../../src/components/AppShell.tsx";
import {
  resetChatDraftStore,
  setLastActiveSession,
  useChatWorkspaceState,
} from "../../src/lib/chat-draft-store.ts";
import { dispatchClientUiEffects, registerClientNavigator } from "../../src/lib/client-effects.ts";
import { ENTITY_DND_MIME, resetEntityDndStoreForTests } from "../../src/lib/entity-dnd.ts";
import { resetThemeStoreForTests } from "../../src/lib/theme-store.ts";
import { RequirementsPage } from "../../src/pages/requirements/RequirementsPage.tsx";
import { WorkbenchPage } from "../../src/pages/workbench/WorkbenchPage.tsx";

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

function json(body: unknown) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    json: async () => body,
  };
}

function ChatTargetProbe() {
  const location = useLocation();
  const state = location.state as {
    prefillInput?: string;
    prefillMentions?: Array<{ type: string; id: string; label: string }>;
    autoSend?: boolean;
  } | null;
  return (
    <div data-testid="chat-target-probe">
      <span data-testid="probe-path">{location.pathname}</span>
      <span data-testid="probe-input">{state?.prefillInput ?? ""}</span>
      <span data-testid="probe-auto">{String(Boolean(state?.autoSend))}</span>
      <span data-testid="probe-mentions">
        {(state?.prefillMentions ?? []).map((m) => `${m.type}:${m.id}:${m.label}`).join("|")}
      </span>
    </div>
  );
}

function createMockDataTransfer() {
  const map = new Map<string, string>();
  return {
    effectAllowed: "all",
    dropEffect: "none",
    get types() {
      return [...map.keys()];
    },
    setData: (type: string, value: string) => {
      map.set(type, value);
    },
    getData: (type: string) => map.get(type) ?? "",
    setDragImage: vi.fn(),
  };
}

test("dispatchClientUiEffects 支持实时切主题、关闭团队协作清缓存并按需安全导航", () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const nav = vi.fn();
  const unregister = registerClientNavigator(nav);
  client.setQueryData(["local-team"], { enabled: true, member: "jason", displayName: "Jason" });
  client.setQueryData(["handoffs"], { items: [{ id: "h1" }] });
  client.setQueryData(["members"], { items: [{ slug: "jason" }] });
  setLastActiveSession({ id: "sess-remote", title: "远端会话" });

  dispatchClientUiEffects(
    [
      { type: "set_theme", theme: "dark", message: "已切换为深色" },
      {
        type: "team_mode_changed",
        enabled: false,
        originChanged: true,
        message: "已关闭团队协作",
      },
    ],
    { queryClient: client, currentPathname: "/chat/sess-remote" },
  );

  expect(document.documentElement.dataset.theme).toBe("dark");
  expect((client.getQueryData(["local-team"]) as { enabled?: boolean })?.enabled).toBe(false);
  expect(client.getQueryData(["handoffs"])).toBeUndefined();
  expect(client.getQueryData(["members"])).toBeUndefined();
  expect(nav).toHaveBeenCalledWith("/chat", { replace: true });
  unregister();
});

test("离开活跃对话 A-Session 后，底浮命令坞微胶囊与 #05 叠牌首卡均可一键返回 A-Session", async () => {
  const session = { id: "session-alpha", title: "重构订单导出接口" };
  setLastActiveSession(session);

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const target = String(url);
      if (target.startsWith("/api/chats?") && target.includes("scope=active")) {
        return json({ items: [session], total: 1 });
      }
      if (target === "/local/team") {
        return json({ enabled: false, member: "", displayName: "" });
      }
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
      <MemoryRouter initialEntries={["/settings"]}>
        <Routes>
          <Route
            path="/settings"
            element={
              <AppShell>
                <div>设置页内容</div>
              </AppShell>
            }
          />
          <Route path="/chat/:id" element={<ChatTargetProbe />} />
          <Route path="/chat" element={<ChatTargetProbe />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  // 1. 底部命令坞上方出现图 2 风格会话胶囊标签
  const pillsNav = await screen.findByRole("navigation", { name: "场景上下文与对话快捷栏" });
  const returnBtn = await within(pillsNav).findByRole("button", { name: /重构订单导出接口/ });
  expect(returnBtn).toBeTruthy();

  // 2. #05 透视叠牌首卡同步升级为「继续对话」+ 紧凑「新建对话」
  fireEvent.click(screen.getByRole("button", { name: "打开叠层菜单" }));
  const dialog = await screen.findByRole("dialog", { name: "叠层导航菜单" });
  expect(within(dialog).getByRole("button", { name: /继续对话.*重构订单导出接口/ })).toBeTruthy();
  expect(within(dialog).getByRole("button", { name: "新建对话" })).toBeTruthy();

  // 3. 点击底部会话胶囊一键回到 A-Session
  fireEvent.click(returnBtn);
  await waitFor(() => {
    expect(screen.getByTestId("probe-path").textContent).toBe("/chat/session-alpha");
  });
});

test("支持从工作台拖拽实体到底部悬浮命令坞，原地后台发送不离开当前页并保留会话标签", async () => {
  const session = { id: "session-alpha", title: "需求联调会话" };
  setLastActiveSession(session);
  const sentTurns: Array<{ url: string; body: Record<string, unknown> }> = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const target = String(url);
      if (target.startsWith("/api/chats?") && target.includes("scope=active")) {
        return json({ items: [session], total: 1 });
      }
      if (target === "/local/agent/sessions/session-alpha/turns" && init?.method === "POST") {
        sentTurns.push({ url: target, body: JSON.parse(String(init.body || "{}")) });
        return json({ ok: true });
      }
      if (target === "/local/team") {
        return json({ enabled: false, member: "", displayName: "" });
      }
      if (target === "/local/settings") {
        return json({
          root: "/tmp/work",
          ai: { baseUrl: "https://llm.test", model: "m1", apiKeySet: true },
        });
      }
      if (target === "/local/mounts") {
        return json({ items: [] });
      }
      if (target === "/local/discovered-workspaces") {
        return json({ items: [] });
      }
      if (target.startsWith("/api/workspaces")) {
        return json({
          items: [
            {
              id: "ws-101",
              slug: "order-export-ws",
              description: "订单批量导出优化",
              kind: "virtual",
              requirement_id: "req-1001",
              archived_at: null,
              repositories: [],
              created_at: "2026-12-24T00:00:00Z",
              updated_at: "2026-12-24T00:00:00Z",
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (target.startsWith("/api/requirements")) {
        return json({
          items: [
            {
              id: "req-1001",
              key: "#1001",
              title: "订单批量导出性能优化",
              content_md: "",
              cancelled_at: null,
              acceptance_items: [],
              created_at: "2026-12-24T00:00:00Z",
              updated_at: "2026-12-24T00:00:00Z",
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

  function MentionsStateProbe() {
    const ws = useChatWorkspaceState();
    return <span data-testid="dock-mention-count">{ws.quickDockMentions.length}</span>;
  }

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { container } = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/workspaces"]}>
        <MentionsStateProbe />
        <Routes>
          <Route path="/workspaces" element={<WorkbenchPage />} />
          <Route path="/requirements" element={<RequirementsPage />} />
          <Route path="/chat/:id" element={<ChatTargetProbe />} />
          <Route path="/chat" element={<ChatTargetProbe />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  // 1. 等待工作台卡片加载并触发 dragstart
  const wsTitle = await screen.findByText("订单批量导出优化");
  const wsCard = wsTitle.closest(".wb-card") as HTMLElement;
  expect(wsCard).toBeTruthy();
  expect(wsCard.getAttribute("draggable")).toBe("true");

  const dt = createMockDataTransfer();
  fireEvent.dragStart(wsCard, { dataTransfer: dt });
  expect(dt.getData(ENTITY_DND_MIME)).toContain("ws-101");

  // 拖动时命令坞亮起磁吸光环和顶部状态条
  expect(await screen.findByText(/松开即可引用到对话框/)).toBeTruthy();
  expect(container.querySelector(".glass-command-dock.is-entity-drag-active")).toBeTruthy();

  // 2. 投放到悬浮快捷输入框
  const quickComposer = container.querySelector(".glass-quick-composer") as HTMLElement;
  fireEvent.dragOver(quickComposer, { dataTransfer: dt });
  fireEvent.drop(quickComposer, { dataTransfer: dt });

  // 出现行内 @引用 与实体专属快捷操作（不再在上方固定额外芯片栏）
  const quickTextarea = screen.getByLabelText("快捷对话输入框") as HTMLTextAreaElement;
  await waitFor(() => {
    expect(quickTextarea.value).toContain("@订单批量导出优化");
  });
  expect(screen.getByRole("button", { name: "检查代码改动与风险" })).toBeTruthy();
  expect(screen.getByTestId("dock-mention-count").textContent).toBe("1");

  // 3. 在行内引用后补充指令并回车，原地后台发送至 A-Session，不跳转离开工作台页面
  fireEvent.change(quickTextarea, {
    target: { value: "@订单批量导出优化 帮我检查这个工作台的代码风险" },
  });
  fireEvent.keyDown(quickTextarea, { key: "Enter" });

  await waitFor(() => {
    expect(sentTurns.length).toBe(1);
    expect(sentTurns[0]?.body.content).toBe("@订单批量导出优化 帮我检查这个工作台的代码风险");
    expect(sentTurns[0]?.body.mentions).toEqual([
      { type: "workspace", id: "ws-101", label: "订单批量导出优化" },
    ]);
  });
  // 停留在工作台页，且上方胶囊标签栏保留该会话
  expect(screen.queryByTestId("chat-target-probe")).toBeNull();
  const pillsNav = await screen.findByRole("navigation", { name: "场景上下文与对话快捷栏" });
  expect(await within(pillsNav).findByRole("button", { name: /需求联调会话/ })).toBeTruthy();
});
