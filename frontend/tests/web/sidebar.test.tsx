import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { AppShell } from "../../src/components/AppShell.tsx";

function json(body: unknown) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    json: async () => body,
  };
}

test("左侧导航栏支持折叠展开持久化、展示业务计数与历史对话搜索", async () => {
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
  render(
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

  expect(await screen.findByText("创建订单限流需求")).toBeTruthy();
  expect(screen.getByText("glm-5.3-flash")).toBeTruthy();
  expect(
    screen.getByRole("navigation", { name: "工作台" }).textContent?.replace(/\s/g, ""),
  ).toContain("仓库1");

  fireEvent.click(screen.getByRole("button", { name: "搜索对话" }));
  fireEvent.change(screen.getByLabelText("搜索历史对话"), { target: { value: "排期" } });
  await waitFor(() => {
    expect(screen.queryByText("创建订单限流需求")).toBeNull();
    expect(screen.getByText("V1.9.15 版本排期")).toBeTruthy();
  });

  fireEvent.click(screen.getByRole("button", { name: "折叠侧边栏" }));
  expect(localStorage.getItem("cwm.sidebar.collapsed")).toBe("1");
  expect(screen.getByRole("button", { name: "展开侧边栏" })).toBeTruthy();
  expect(screen.queryByText("历史对话")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "展开侧边栏" }));
  expect(localStorage.getItem("cwm.sidebar.collapsed")).toBe("0");
  expect(await screen.findByText("历史对话")).toBeTruthy();
  vi.unstubAllGlobals();
});
