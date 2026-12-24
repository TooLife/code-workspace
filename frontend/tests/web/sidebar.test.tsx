import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { AppShell } from "../../src/components/AppShell.tsx";
import { SettingsPage } from "../../src/pages/settings/SettingsPage.tsx";
import {
  clearSessionRunning,
  markSessionRunning,
  resetChatDraftStore,
} from "../../src/lib/chat-draft-store.ts";
import { resetThemeStoreForTests } from "../../src/lib/theme-store.ts";

beforeEach(() => {
  resetChatDraftStore();
});

function json(body: unknown) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    json: async () => body,
  };
}

test("无边栏苹果毛玻璃外壳支持 #05 透视叠牌开关、业务计数、牌内历史搜索与浅深主题切换", async () => {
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
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const target = String(url);
      if (target.startsWith("/api/chats")) {
        const q = new URL(target, "http://local").searchParams.get("q") || "";
        const rows = [
          {
            id: "chat-1",
            title: "创建订单限流需求",
            pinned: false,
            last_message_at: "2026-12-09T06:00:00Z",
            created_at: "2026-12-09T06:00:00Z",
            updated_at: "2026-12-09T06:00:00Z",
          },
          {
            id: "chat-2",
            title: "V1.9.15 版本排期",
            pinned: false,
            last_message_at: "2026-12-09T05:00:00Z",
            created_at: "2026-12-09T05:00:00Z",
            updated_at: "2026-12-09T05:00:00Z",
          },
        ].filter((row) => (!q ? true : row.title.includes(q)));
        return json({ items: rows, total: rows.length, page: 1, page_size: 50 });
      }
      if (target === "/local/settings") {
        return json({
          root: "/tmp/work",
          ai: { baseUrl: "https://llm.test", model: "glm-5.3-flash", apiKeySet: true },
        });
      }
      if (target.startsWith("/api/repositories")) {
        return json({ items: [{ id: "r1", alias: "orders" }], total: 1, page: 1, page_size: 100 });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { container } = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/chat"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <AppShell>
                <div>主内容</div>
              </AppShell>
            }
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  // 无固定侧边栏与移动端顶栏
  expect(container.querySelector(".app-sidebar")).toBeNull();
  expect(container.querySelector(".mobile-bar")).toBeNull();
  expect(screen.queryByRole("dialog", { name: "叠层导航菜单" })).toBeNull();

  // 点击左侧 52px 叠层按钮展开 #05 透视叠牌
  fireEvent.click(screen.getByRole("button", { name: "打开叠层菜单" }));
  const stageDialog = await screen.findByRole("dialog", { name: "叠层导航菜单" });
  expect(await within(stageDialog).findByText("glm-5.3-flash")).toBeTruthy();
  const nav = within(stageDialog).getByRole("navigation", { name: "工作台" });
  expect(within(nav).getByRole("link", { name: /仓库/ }).textContent).toContain("1");

  // 牌内展开并搜索历史对话
  fireEvent.click(within(stageDialog).getByRole("button", { name: "搜索对话" }));
  expect(await within(stageDialog).findByText("创建订单限流需求")).toBeTruthy();
  fireEvent.change(within(stageDialog).getByLabelText("搜索历史对话"), {
    target: { value: "排期" },
  });
  await waitFor(() => {
    expect(within(stageDialog).queryByText("创建订单限流需求")).toBeNull();
    expect(within(stageDialog).getByText("V1.9.15 版本排期")).toBeTruthy();
  });

  // 切换深色/浅色苹果毛玻璃并持久化
  fireEvent.click(within(stageDialog).getByRole("button", { name: "切换深色毛玻璃" }));
  expect(document.documentElement.dataset.theme).toBe("dark");
  expect(localStorage.getItem("cwm.appearance.theme")).toBe("dark");

  fireEvent.click(within(stageDialog).getByRole("button", { name: "切换浅色毛玻璃" }));
  expect(document.documentElement.dataset.theme).toBe("light");
  expect(localStorage.getItem("cwm.appearance.theme")).toBe("light");

  // 按 Escape 收起，按 ⌘B 重新展开
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.queryByRole("dialog", { name: "叠层导航菜单" })).toBeNull();

  fireEvent.keyDown(window, { key: "b", metaKey: true });
  expect(screen.getByRole("dialog", { name: "叠层导航菜单" })).toBeTruthy();
  vi.unstubAllGlobals();
});

test("叠牌内历史对话在会话进行中（后台或前台流式）时展示 Beautiful UI 进行中标识", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const target = String(url);
      if (target === "/local/agent/active-sessions") {
        return json({
          items: [
            {
              sessionId: "chat-1",
              kind: "skill",
              skillId: "requirement-draft",
              startedAt: "2026-12-14T01:00:00Z",
            },
          ],
        });
      }
      if (target.startsWith("/api/chats")) {
        return json({
          items: [
            {
              id: "chat-1",
              title: "录入需求：新品准入的审核流程接入企微应用消息",
              pinned: false,
              last_message_at: "2026-12-14T01:00:00Z",
              created_at: "2026-12-14T01:00:00Z",
              updated_at: "2026-12-14T01:00:00Z",
            },
            {
              id: "chat-2",
              title: "V1.9.15 版本排期",
              pinned: false,
              last_message_at: "2026-12-14T00:50:00Z",
              created_at: "2026-12-14T00:50:00Z",
              updated_at: "2026-12-14T00:50:00Z",
            },
          ],
          total: 2,
          page: 1,
          page_size: 50,
        });
      }
      if (target === "/local/settings") {
        return json({
          root: "/tmp/work",
          ai: { baseUrl: "https://llm.test", model: "glm-5.3-flash", apiKeySet: true },
        });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/chat/chat-2"]}>
        <Routes>
          <Route
            path="/chat/:id"
            element={
              <AppShell>
                <div>主内容</div>
              </AppShell>
            }
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  fireEvent.click(screen.getByRole("button", { name: "打开叠层菜单" }));
  fireEvent.click(screen.getByRole("button", { name: /历史对话/ }));

  const row1Link = await screen.findByRole("link", {
    name: /录入需求：新品准入的审核流程接入企微应用消息/,
  });
  await waitFor(() => {
    const row1 = row1Link.closest(".sidebar-chat-row");
    expect(row1?.getAttribute("data-running")).toBe("true");
    expect(row1?.querySelector(".session-running-spinner")).toBeTruthy();
    expect(row1?.textContent).toContain("进行中");
  });

  const row2Link = screen.getByRole("link", { name: /V1\.9\.15 版本排期/ });
  expect(row2Link.closest(".sidebar-chat-row")?.getAttribute("data-running")).toBeNull();

  act(() => {
    markSessionRunning("chat-2");
  });
  await waitFor(() => {
    expect(row2Link.closest(".sidebar-chat-row")?.getAttribute("data-running")).toBe("true");
  });

  act(() => {
    clearSessionRunning("chat-2");
  });
  await waitFor(() => {
    expect(row2Link.closest(".sidebar-chat-row")?.getAttribute("data-running")).toBeNull();
  });

  vi.unstubAllGlobals();
});

test("聚焦底栏快捷输入框时叠层按钮无缝融入底栏左端，且设置页外观与毛玻璃支持三档切换", async () => {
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
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const target = String(url);
      if (target === "/local/settings") {
        return json({
          root: "/tmp/work",
          git: "git",
          tools: {},
          paths: { workspaces: "/tmp/work", reports: "/tmp/r", skills: "/tmp/s" },
          ai: { baseUrl: "https://llm.test", model: "glm-5.3-flash", apiKeySet: true },
          aiProfiles: [],
          aiRouting: {},
          mcpServers: [],
          disabledTools: [],
          disabledSkills: [],
        });
      }
      if (target === "/api/notifications") return json([]);
      if (target === "/api/settings/version-numbering") {
        return json({
          enabled: true,
          baseline: "V1.9.12",
          start_version: "V1.9.12",
          latest: "",
          published_count: 0,
          items: [],
        });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { container } = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/settings#settings-appearance"]}>
        <Routes>
          <Route path="/settings" element={<SettingsPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  // 静止态：外侧 52px 叠层按钮可见，未融入底栏
  expect(container.querySelector(".glass-dock-row.is-editing")).toBeNull();
  expect(container.querySelector(".glass-embedded-orb-btn")).toBeNull();

  // 聚焦底栏快捷输入框：外侧叠层收起，叠层按钮无缝融入底栏左端，且仍可一键打开 #05 叠牌
  const quickInput = await screen.findByLabelText("快捷对话输入框");
  fireEvent.focus(quickInput);
  expect(container.querySelector(".glass-dock-row.is-editing")).toBeTruthy();
  expect(container.querySelector(".glass-embedded-orb-btn")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "打开叠层菜单" }));
  expect(screen.getByRole("dialog", { name: "叠层导航菜单" })).toBeTruthy();
  fireEvent.keyDown(window, { key: "Escape" });

  // 按 Escape 收起快捷输入框后回到静止态
  fireEvent.keyDown(quickInput, { key: "Escape" });
  expect(container.querySelector(".glass-dock-row.is-editing")).toBeNull();

  // 设置页「外观与毛玻璃」三档切换
  const darkRadio = await screen.findByRole("radio", { name: /深色苹果毛玻璃/ });
  fireEvent.click(darkRadio);
  expect(document.documentElement.dataset.theme).toBe("dark");
  expect(localStorage.getItem("cwm.appearance.theme")).toBe("dark");

  const lightRadio = screen.getByRole("radio", { name: /浅色苹果毛玻璃/ });
  fireEvent.click(lightRadio);
  expect(document.documentElement.dataset.theme).toBe("light");
  expect(localStorage.getItem("cwm.appearance.theme")).toBe("light");

  vi.unstubAllGlobals();
});
