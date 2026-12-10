import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import {
  RequirementDetailPage,
  RequirementsPage,
} from "../../src/pages/requirements/RequirementsPage.tsx";

test("需求详情可以把未关联的 Workspace 绑过来", async () => {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method || "GET"} ${url} ${init?.body || ""}`);
      if (String(url).split("?")[0] === "/api/requirements") {
        return json({
          items: [{ id: "req-1", key: "PAY-1", title: "支付", content_md: "", cancelled_at: null }],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (String(url).split("?")[0] === "/api/workspaces") {
        return json({
          items: [
            {
              id: "ws-free",
              slug: "billing",
              description: "",
              kind: "local",
              requirement_id: null,
              archived_at: null,
              repositories: [],
              local_state: "not_created",
            },
            {
              id: "ws-used",
              slug: "taken",
              description: "",
              kind: "local",
              requirement_id: "req-9",
              archived_at: null,
              repositories: [],
              local_state: "not_created",
            },
          ],
          total: 2,
          page: 1,
          page_size: 100,
        });
      }
      if (init?.method === "PATCH") {
        return json({ id: "ws-free", requirement_id: "req-1" });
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
  fireEvent.click(await screen.findByRole("button", { name: "关联 Workspace" }));
  expect(screen.queryByText("taken")).toBeNull();
  fireEvent.click(screen.getByRole("radio", { name: /billing/ }));
  fireEvent.click(screen.getByRole("button", { name: "确认关联" }));
  await waitFor(() => {
    const patched = calls.find((call) => call.startsWith("PATCH /api/workspaces/ws-free"));
    expect(patched).toContain("req-1");
  });
  vi.unstubAllGlobals();
});

test("需求页创建本地 Workspace 时在页面上显示进度", async () => {
  let finish = () => {};
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/materialize-log")) {
        return json({ state: "running", logs: ["创建 worktree：repo-1"], error: "" });
      }
      if ((init?.method || "GET") === "POST" && String(url).includes("/materialize")) {
        await gate;
        return json({ path: "/tmp/work/cw-billing" });
      }
      if (String(url).split("?")[0] === "/api/workspaces" && init?.method === "POST") {
        return json({ id: "ws-9", slug: "billing", kind: "local", repositories: [] });
      }
      if (String(url).split("?")[0] === "/api/requirements") {
        return json({
          items: [
            {
              id: "req-1",
              key: "PAY-1",
              title: "支付",
              content_md: "",
              cancelled_at: null,
              repositories: [{ repository_id: "repo-1", branch: "feature/pay", mode: "worktree" }],
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (String(url).includes("/api/repositories")) {
        return json({
          items: [
            {
              id: "repo-1",
              alias: "api",
              remote_url: "https://example.test/api.git",
              commit_compare_branch: "main",
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (String(url) === "/local/settings") return json({ root: "/tmp/work" });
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
  fireEvent.click(await screen.findByRole("button", { name: "关联 Workspace" }));
  fireEvent.click(screen.getByRole("button", { name: "新建" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "创建本地目录" }));
  expect(
    await screen.findByText("创建后自动关联当前需求。该需求已有 Workspace 时会再增加一个。"),
  ).toBeTruthy();
  expect(screen.queryByRole("button", { name: "选择需求" })).toBeNull();
  await waitFor(() => {
    expect(screen.getByRole("checkbox", { name: "挂载 api" })).toHaveProperty("checked", true);
    expect(screen.getByLabelText("目标分支")).toHaveProperty("value", "feature/pay");
  });
  const preview = screen.getByRole("region", { name: "已选择的仓库" });
  expect(preview.textContent).toContain("api");
  expect(preview.textContent).toContain("feature/pay");
  expect(preview.textContent).toContain("Worktree");
  expect(preview.textContent).toContain("From: main");
  fireEvent.change(screen.getByLabelText("Workspace 名称"), { target: { value: "billing" } });
  fireEvent.change(screen.getByLabelText("目标分支"), { target: { value: "feature/billing" } });
  fireEvent.click(screen.getByRole("button", { name: "创建 Workspace" }));
  expect(await screen.findByRole("heading", { name: "billing" })).toBeTruthy();
  expect(screen.getByText("创建中")).toBeTruthy();
  expect(screen.getByText("正在准备本地仓库与分支")).toBeTruthy();
  expect(await screen.findByText("创建 worktree：repo-1")).toBeTruthy();
  expect(screen.queryByLabelText("Workspace 名称")).toBeNull();
  finish();
  vi.unstubAllGlobals();
});

test("取消需求后回到需求列表", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (String(url).includes("/cancel")) return json({ id: "req-1", cancelled_at: "2026-12-09" });
      if (String(url).split("?")[0] === "/api/requirements") {
        return json({
          items: [{ id: "req-1", key: "PAY-1", title: "支付", content_md: "", cancelled_at: null }],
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
          <Route path="/requirements" element={<RequirementsPage />} />
          <Route path="/requirements/:id" element={<RequirementDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "取消需求" }));
  fireEvent.change(screen.getByLabelText("输入 PAY-1 确认"), { target: { value: "PAY-1" } });
  fireEvent.click(screen.getByRole("button", { name: "确认取消需求" }));
  expect(await screen.findByRole("button", { name: "新建需求" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "确认取消需求" })).toBeNull();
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
