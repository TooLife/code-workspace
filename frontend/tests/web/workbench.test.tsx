import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { WorkspaceDetailPage } from "../../src/pages/workbench/WorkspaceDetailPage.tsx";
import { WorkbenchPage } from "../../src/pages/workbench/WorkbenchPage.tsx";

function renderWorkbench(path = "/") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <WorkbenchPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

test("工作台用卡片列出 Workspace", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => ({
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      json: async () => {
        if (url.split("?")[0] === "/api/repositories") {
          return {
            items: [
              {
                id: "repo-1",
                alias: "trade-api",
                remote_url: null,
                commit_compare_branch: "main",
              },
            ],
            total: 1,
            page: 1,
            page_size: 20,
          };
        }
        if (url.split("?")[0] === "/api/requirements") {
          return {
            items: [
              { id: "req-1", key: "33019", title: "准入", content_md: "", cancelled_at: null },
            ],
            total: 1,
            page: 1,
            page_size: 20,
          };
        }
        return {
          items: [
            {
              id: "ws-1",
              slug: "requirement-33019",
              description: "交易平台-新产品准入",
              kind: "local",
              requirement_id: "req-1",
              local_state: "not_created",
              archived_at: null,
              created_at: "2026-12-02T02:56:00.000Z",
              repositories: [{ repository_id: "repo-1" }],
            },
            {
              id: "ws-2",
              slug: "zhhcs",
              description: "",
              kind: "virtual",
              requirement_id: null,
              local_state: "not_created",
              archived_at: "2026-12-04T00:00:00.000Z",
              created_at: "2026-12-02T03:32:00.000Z",
              repositories: [],
            },
          ],
          total: 2,
          page: 1,
          page_size: 20,
        };
      },
    })),
  );
  renderWorkbench();
  expect(await screen.findByRole("heading", { name: "交易平台-新产品准入" })).toBeTruthy();
  expect(screen.getByText("requirement-33019")).toBeTruthy();
  expect(
    screen.getByRole("navigation", { name: "工作台" }).textContent?.replace(/\s/g, ""),
  ).toContain("工作台1");
  expect(screen.getByText("已关联 · 33019")).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "zhhcs" })).toBeNull();
  await waitFor(() => {
    expect(
      screen.getByRole("navigation", { name: "工作台" }).textContent?.replace(/\s/g, ""),
    ).toContain("仓库1");
  });
  fireEvent.change(screen.getByLabelText("搜索"), { target: { value: "trade-api" } });
  expect(screen.getByRole("heading", { name: "交易平台-新产品准入" })).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "zhhcs" })).toBeNull();
  fireEvent.change(screen.getByLabelText("搜索"), { target: { value: "zhhcs" } });
  expect(screen.queryByRole("heading", { name: "requirement-33019" })).toBeNull();
  expect(screen.queryByRole("heading", { name: "zhhcs" })).toBeNull();
  vi.unstubAllGlobals();
});

test("超过一页的 Workspace 会继续取完", async () => {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      calls.push(url);
      const page = new URL(url, "http://local").searchParams.get("page") ?? "1";
      if (url.split("?")[0] === "/api/workspaces") {
        return json({
          items: [
            {
              id: page === "2" ? "ws-2" : "ws-1",
              slug: page === "2" ? "second" : "first",
              description: "",
              kind: "local",
              local_state: "not_created",
              archived_at: null,
              repositories: [],
            },
          ],
          total: 2,
          page: Number(page),
          page_size: 1,
        });
      }
      return json({ items: [], total: 0, page: 1, page_size: 1 });
    }),
  );
  renderWorkbench();
  expect(await screen.findByRole("heading", { name: "first" })).toBeTruthy();
  expect(await screen.findByRole("heading", { name: "second" })).toBeTruthy();
  expect(calls.some((url) => url.includes("/api/workspaces") && url.includes("page=2"))).toBe(true);
  vi.unstubAllGlobals();
});

test("创建本地 Workspace 先写入定义，再交给客户端", async () => {
  const calls: string[] = [];
  let created = false;
  let finish = () => {};
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method || "GET"} ${url} ${init?.body || ""}`);
      if (String(url).endsWith("/materialize-log")) {
        return json({ state: "running", logs: ["创建 worktree：repo-1"], error: "" });
      }
      if ((init?.method || "GET") === "POST" && String(url).includes("/materialize")) {
        await gate;
        return json({ path: "/tmp/work/cw-billing" });
      }
      if (url.split("?")[0] === "/api/repositories") {
        return json({
          items: [{ id: "repo-1", alias: "api", remote_url: null, commit_compare_branch: "main" }],
          total: 1,
          page: 1,
          page_size: 20,
        });
      }
      if (url.split("?")[0] === "/api/workspaces" && init?.method === "POST") {
        created = true;
        return json({
          id: "ws-9",
          slug: "billing",
          description: "",
          kind: "local",
          local_state: "not_created",
          archived_at: null,
          repositories: [],
        });
      }
      if (url.split("?")[0] === "/api/workspaces") {
        return json({
          items: created
            ? [
                {
                  id: "ws-9",
                  slug: "billing",
                  description: "",
                  kind: "local",
                  local_state: "not_created",
                  archived_at: null,
                  repositories: [],
                },
              ]
            : [],
          total: created ? 1 : 0,
          page: 1,
          page_size: 20,
        });
      }
      return json({ path: "/tmp/work/cw-billing", items: [], total: 0, page: 1, page_size: 20 });
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/workspaces"]}>
        <Routes>
          <Route path="/workspaces" element={<WorkbenchPage />} />
          <Route path="/workspaces/:id" element={<WorkspaceDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "创建 Workspace" }));
  fireEvent.click(screen.getByRole("button", { name: "新增" }));
  expect(await screen.findByRole("heading", { name: "新增仓库" })).toBeTruthy();
  expect(screen.getByLabelText("Workspace 名称")).toBeTruthy();
  fireEvent.click(screen.getAllByRole("button", { name: "取消" }).at(-1)!);
  expect(screen.queryByRole("heading", { name: "新增仓库" })).toBeNull();
  fireEvent.change(screen.getByLabelText("Workspace 名称"), { target: { value: "billing" } });
  fireEvent.click(await screen.findByRole("checkbox", { name: /api/ }));
  fireEvent.change(screen.getByLabelText("目标分支"), { target: { value: "feature/billing" } });
  const submit = screen.getAllByRole("button", { name: "创建 Workspace" }).at(-1);
  if (!submit) throw new Error("缺少创建按钮");
  fireEvent.click(submit);
  await waitFor(() => {
    const posted = calls.find((call) => call.startsWith("POST /api/workspaces"));
    expect(posted).toContain('"repository_id":"repo-1"');
    expect(posted).toContain('"mode":"worktree"');
    expect(calls.some((call) => call.startsWith("POST /local/workspaces/ws-9/materialize"))).toBe(
      true,
    );
  });
  expect(calls.some((call) => call.includes("/api/workspaces/ws-9/materialize"))).toBe(false);
  expect(await screen.findByText("创建中")).toBeTruthy();
  expect(screen.getByText("正在准备本地仓库与分支")).toBeTruthy();
  expect(screen.queryByLabelText("Workspace 名称")).toBeNull();
  expect(await screen.findByText("创建 worktree：repo-1")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /查看日志/ }));
  expect(screen.getByRole("button", { name: /收起日志/ })).toBeTruthy();
  finish();
  expect(await screen.findByText("操作已完成")).toBeTruthy();
  expect(screen.getByRole("heading", { name: "billing" })).toBeTruthy();
  vi.unstubAllGlobals();
});

test("工作目录由客户端选择，不交给持久化接口", async () => {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method || "GET"} ${url}`);
      if (url === "/local/directories/select") return json({ path: "/tmp/work" });
      if (url === "/local/settings" && init?.method === "PATCH") return json({ root: "/tmp/work" });
      return json({ items: [], total: 0, page: 1, page_size: 20, root: "" });
    }),
  );
  renderWorkbench();
  fireEvent.click(await screen.findByRole("button", { name: "创建 Workspace" }));
  fireEvent.click(await screen.findByRole("button", { name: "选择工作目录" }));
  await waitFor(() => {
    expect(calls).toContain("POST /local/directories/select");
    expect(calls).toContain("PATCH /local/settings");
  });
  expect(calls.some((call) => call.includes("/api/dialogs"))).toBe(false);
  vi.unstubAllGlobals();
});

test("未挂载的 Workspace 从详情挂载到本机", async () => {
  const calls: string[] = [];
  let finish = () => {};
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method || "GET"} ${url}`);
      if (String(url).endsWith("/materialize-log")) {
        return json({ state: "running", logs: ["创建 worktree：repo-1"], error: "" });
      }
      if ((init?.method || "GET") === "POST" && String(url).includes("/materialize")) {
        await gate;
        return json({ path: "/tmp/billing" });
      }
      if (url.split("?")[0] === "/api/workspaces") {
        return json({
          items: [
            {
              id: "ws-1",
              slug: "billing",
              description: "",
              kind: "virtual",
              local_state: "not_created",
              archived_at: null,
              repositories: [],
            },
          ],
          total: 1,
          page: 1,
          page_size: 20,
        });
      }
      return json({ path: "/tmp/billing", items: [], total: 0, page: 1, page_size: 20 });
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/workspaces/ws-1"]}>
        <Routes>
          <Route path="/workspaces/:id" element={<WorkspaceDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "挂载到本机" }));
  expect(await screen.findByRole("dialog", { name: "挂载到本机" })).toBeTruthy();
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.getByRole("dialog", { name: "挂载到本机" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "挂载进行中…" })).toHaveProperty("disabled", true);
  expect(await screen.findByText("创建 worktree：repo-1")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /查看日志/ }));
  expect(screen.getByText("收起日志")).toBeTruthy();
  finish();
  await waitFor(() => {
    expect(calls.some((call) => call.startsWith("POST /local/workspaces/ws-1/materialize"))).toBe(
      true,
    );
  });
  vi.unstubAllGlobals();
});

test("本机缺仓库时可以补齐", async () => {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method || "GET"} ${url}`);
      if (url.split("?")[0] === "/api/workspaces") {
        return json({
          items: [
            {
              id: "ws-1",
              slug: "billing",
              description: "",
              kind: "local",
              local_state: "ready",
              archived_at: null,
              repositories: [{ repository_id: "repo-1", branch: "main", mode: "worktree" }],
            },
          ],
          total: 1,
          page: 1,
          page_size: 20,
        });
      }
      if (String(url) === "/local/mounts") {
        return json({
          items: [
            {
              workspaceId: "ws-1",
              directory: "/tmp/billing",
              workspaceFile: "/tmp/billing/billing.code-workspace",
            },
          ],
        });
      }
      if (String(url).endsWith("/folders")) {
        return json({ folders: [{ repositoryId: "repo-1", exists: false }] });
      }
      return json({
        path: "/tmp/billing",
        items: [],
        sessions: [],
        total: 0,
        page: 1,
        page_size: 20,
      });
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/workspaces/ws-1"]}>
        <Routes>
          <Route path="/workspaces/:id" element={<WorkspaceDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("1 个仓库未在本机就绪")).toBeTruthy();
  expect(document.querySelector(".workspace-actions")?.textContent || "").not.toContain("打开");
  fireEvent.click(screen.getByRole("button", { name: "补齐本机仓库" }));
  await waitFor(() => {
    expect(calls.some((call) => call.startsWith("POST /local/workspaces/ws-1/materialize"))).toBe(
      true,
    );
  });
  vi.unstubAllGlobals();
});

test("定义变化后可以同步本机副本", async () => {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method || "GET"} ${url}`);
      if (url.split("?")[0] === "/api/workspaces") {
        return json({
          items: [
            {
              id: "ws-1",
              slug: "billing",
              description: "",
              kind: "local",
              local_state: "ready",
              archived_at: null,
              repositories: [],
            },
          ],
          total: 1,
          page: 1,
          page_size: 20,
        });
      }
      if (String(url) === "/local/mounts") {
        return json({
          items: [
            {
              workspaceId: "ws-1",
              directory: "/tmp/billing",
              workspaceFile: "/tmp/billing/billing.code-workspace",
            },
          ],
        });
      }
      if (String(url).endsWith("/folders")) {
        return json({ needsSync: true, directory: "/tmp/billing", folders: [] });
      }
      return json({
        path: "/tmp/billing",
        items: [],
        sessions: [],
        total: 0,
        page: 1,
        page_size: 20,
      });
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/workspaces/ws-1"]}>
        <Routes>
          <Route path="/workspaces/:id" element={<WorkspaceDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("本机副本需要同步")).toBeTruthy();
  expect(screen.getByText("/tmp/billing")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "同步本机副本" }));
  await waitFor(() => {
    expect(calls.some((call) => call.startsWith("POST /local/workspaces/ws-1/materialize"))).toBe(
      true,
    );
  });
  vi.unstubAllGlobals();
});

test("打开工具和读取会话走客户端", async () => {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method || "GET"} ${url} ${init?.body || ""}`);
      if (url.split("?")[0] === "/api/workspaces") {
        return json({
          items: [
            {
              id: "ws-1",
              slug: "billing",
              description: "",
              kind: "local",
              local_state: "ready",
              archived_at: null,
              repositories: [],
            },
          ],
          total: 1,
          page: 1,
          page_size: 20,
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
          page_size: 20,
        });
      }
      if (String(url) === "/local/mounts") {
        return json({
          items: [
            {
              workspaceId: "ws-1",
              directory: "/tmp/billing",
              workspaceFile: "/tmp/billing/billing.code-workspace",
            },
          ],
        });
      }
      if (String(url).includes("/agent-sessions")) {
        return json({
          sessions: [
            {
              id: "s1",
              title: "结算会话",
              tool: "cursor",
              status: "completed",
              target: "cursor://anysphere.cursor-deeplink/agent?id=s1",
            },
          ],
        });
      }
      return json({ opened: true, items: [], total: 0, page: 1, page_size: 20, root: "" });
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/workspaces/ws-1"]}>
        <Routes>
          <Route path="/workspaces/:id" element={<WorkspaceDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  const openTrigger = await screen.findByRole("button", { name: "V 打开" });
  expect(screen.queryByRole("button", { name: "选择打开方式" })).toBeNull();
  expect(screen.queryByRole("button", { name: /合入 test|合入 staging/ })).toBeNull();
  fireEvent.click(openTrigger);
  fireEvent.click(screen.getByRole("button", { name: /VS Code/ }));
  expect(await screen.findByRole("button", { name: /结算会话/ })).toBeTruthy();
  await waitFor(() => {
    expect(calls.some((call) => call.includes('"ide":"vscode"'))).toBe(true);
    expect(openTrigger).toHaveProperty("disabled", false);
  });
  fireEvent.click(openTrigger);
  fireEvent.click(screen.getByRole("button", { name: /Cursor Agent/ }));
  await waitFor(() => {
    expect(calls.some((call) => call.includes('"ide":"cursor-agent"'))).toBe(true);
    expect(openTrigger).toHaveProperty("disabled", false);
  });
  fireEvent.click(openTrigger);
  fireEvent.click(screen.getByRole("button", { name: "GB Grok Build" }));
  await waitFor(() => {
    expect(calls.some((call) => call.includes('"ide":"grok-build"'))).toBe(true);
    expect(openTrigger).toHaveProperty("disabled", false);
  });
  fireEvent.click(openTrigger);
  fireEvent.click(screen.getByRole("button", { name: ">_ Grok Build 终端" }));
  await waitFor(() => {
    expect(calls.some((call) => call.includes('"ide":"grok-cli"'))).toBe(true);
  });
  fireEvent.click(screen.getByRole("button", { name: /结算会话/ }));
  expect(calls.some((call) => call.startsWith("POST /local/tools/launch"))).toBe(true);
  expect(calls.some((call) => call.includes('"ide":"vscode"'))).toBe(true);
  expect(calls.some((call) => call.includes('"ide":"cursor-agent"'))).toBe(true);
  expect(calls.some((call) => call.includes('"ide":"grok-build"'))).toBe(true);
  expect(calls.some((call) => call.includes('"ide":"grok-cli"'))).toBe(true);
  expect(
    calls.some(
      (call) => call.startsWith("GET ") && call.includes("/local/workspaces/ws-1/agent-sessions"),
    ),
  ).toBe(true);
  await waitFor(() => {
    expect(
      calls.some(
        (call) =>
          call.startsWith("POST /local/workspaces/ws-1/agent-sessions/open") &&
          call.includes("cursor://"),
      ),
    ).toBe(true);
  });
  expect(calls.some((call) => call.includes("/api/launches"))).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "移除本机副本" }));
  fireEvent.change(screen.getByLabelText("输入 billing 确认"), { target: { value: "billing" } });
  fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
  await waitFor(() => {
    expect(
      calls.some(
        (call) =>
          call.startsWith("POST /local/workspaces/ws-1/remove") &&
          call.includes('"discardChanges":false'),
      ),
    ).toBe(true);
  });
  expect(calls.some((call) => call.includes("/api/workspaces/ws-1/remove"))).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "编辑 Workspace" }));
  expect(screen.getByRole("region", { name: "已选择的仓库" }).textContent).toContain(
    "尚未选择仓库",
  );
  expect(screen.getByRole("button", { name: "新增" })).toBeTruthy();
  fireEvent.change(screen.getByLabelText("描述"), { target: { value: "新说明" } });
  fireEvent.click(screen.getByRole("button", { name: "保存修改" }));
  await waitFor(() => {
    expect(
      calls.some(
        (call) => call.startsWith("PATCH /api/workspaces/ws-1") && call.includes("新说明"),
      ),
    ).toBe(true);
    expect(calls.some((call) => call.startsWith("POST /local/workspaces/ws-1/apply"))).toBe(true);
  });
  fireEvent.click(screen.getByRole("button", { name: "归档 Workspace" }));
  fireEvent.click(screen.getByRole("button", { name: "确认归档" }));
  await waitFor(() => {
    expect(calls.some((call) => call.startsWith("POST /api/workspaces/ws-1/archive"))).toBe(true);
  });
  expect(calls.some((call) => call.includes("/local/workspaces/ws-1/archive"))).toBe(false);
  vi.unstubAllGlobals();
});

test("另一台电脑的挂载回执不会当成这台电脑已就绪", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (String(url).split("?")[0] === "/api/workspaces") {
        return json({
          items: [
            {
              id: "ws-1",
              slug: "billing",
              description: "",
              kind: "local",
              local_state: "ready",
              archived_at: null,
              repositories: [],
            },
          ],
          total: 1,
          page: 1,
          page_size: 20,
        });
      }
      if (String(url) === "/local/mounts") return json({ items: [] });
      return json({ items: [], total: 0, page: 1, page_size: 20, folders: [], sessions: [] });
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/workspaces/ws-1"]}>
        <Routes>
          <Route path="/workspaces/:id" element={<WorkspaceDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByRole("button", { name: "挂载到本机" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "V 打开" })).toBeNull();
  vi.unstubAllGlobals();
});

test("编辑时标出挂载方式转换和新分支来源", async () => {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method || "GET"} ${url} ${init?.body || ""}`);
      if (String(url).split("?")[0] === "/api/workspaces") {
        return json({
          items: [
            {
              id: "ws-1",
              slug: "billing",
              description: "",
              kind: "local",
              local_state: "ready",
              archived_at: null,
              repositories: [
                {
                  repository_id: "repo-1",
                  branch: "feature/pay",
                  from_ref: "main",
                  mode: "worktree",
                  subpath: "",
                },
              ],
            },
          ],
          total: 1,
          page: 1,
          page_size: 20,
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
          page_size: 20,
        });
      }
      return json({ items: [], total: 0, page: 1, page_size: 20, folders: [], sessions: [] });
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/workspaces/ws-1"]}>
        <Routes>
          <Route path="/workspaces/:id" element={<WorkspaceDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "编辑 Workspace" }));
  const preview = screen.getByRole("region", { name: "已选择的仓库" });
  expect(preview.textContent).toContain("feature/pay");
  expect(preview.textContent).not.toContain("From:");
  fireEvent.change(screen.getByLabelText("挂载方式"), { target: { value: "checkout" } });
  expect(preview.textContent).toContain("转换");
  fireEvent.change(screen.getByLabelText("分支操作"), { target: { value: "create" } });
  expect(preview.textContent).toContain("From: main");
  fireEvent.change(screen.getByLabelText("Subpath"), { target: { value: "services/api" } });
  fireEvent.click(screen.getByRole("button", { name: "保存修改" }));
  await waitFor(() => {
    const saved = calls.find((call) => call.startsWith("PATCH /api/workspaces/ws-1"));
    expect(saved).toContain('"subpath":"services/api"');
  });
  vi.unstubAllGlobals();
});

test("服务端记录为 virtual 但当前电脑已挂载本机目录时，列表与详情均按本地展示并支持读取 Agent 会话", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const target = String(url).split("?")[0];
      if (target === "/api/workspaces") {
        return json({
          items: [
            {
              id: "ws-mounted",
              slug: "mounted-from-virtual",
              description: "本机已挂载的旧虚拟定义",
              kind: "virtual",
              requirement_id: null,
              local_state: "mounted",
              archived_at: null,
              repositories: [],
            },
            {
              id: "ws-remote-only",
              slug: "remote-only-virtual",
              description: "本机未挂载",
              kind: "virtual",
              requirement_id: null,
              local_state: "not_created",
              archived_at: null,
              repositories: [],
            },
          ],
          total: 2,
          page: 1,
          page_size: 20,
        });
      }
      if (target === "/local/mounts") {
        return json({
          items: [
            {
              workspaceId: "ws-mounted",
              directory: "/Users/demo/code-workspace/cw-mounted-from-virtual",
              workspaceFile:
                "/Users/demo/code-workspace/cw-mounted-from-virtual/cw-mounted-from-virtual.code-workspace",
            },
          ],
        });
      }
      if (target === "/local/workspaces/ws-mounted/agent-sessions") {
        return json({
          sessions: [
            {
              id: "sess-1",
              tool: "cursor",
              title: "排查库存同步",
              status: "completed",
              target: "cursor://session/1",
            },
          ],
        });
      }
      if (target === "/local/workspaces/ws-mounted/folders") {
        return json({
          directory: "/Users/demo/code-workspace/cw-mounted-from-virtual",
          needsSync: false,
          folders: [],
        });
      }
      return json({ items: [], total: 0, page: 1, page_size: 20 });
    }),
  );

  // 1. 列表页：以描述为主标题、slug 为副标；已挂载的显示「本地」，未挂载的显示「虚拟」
  const listView = renderWorkbench("/workspaces");
  const mountedHeading = await screen.findByRole("heading", { name: "本机已挂载的旧虚拟定义" });
  const remoteHeading = await screen.findByRole("heading", { name: "本机未挂载" });
  expect(screen.getByText("mounted-from-virtual")).toBeTruthy();
  expect(screen.getByText("remote-only-virtual")).toBeTruthy();
  await waitFor(() => {
    expect(mountedHeading.closest("a")?.querySelector(".workspace-kind-badge")?.textContent).toBe(
      "本地",
    );
    expect(remoteHeading.closest("a")?.querySelector(".workspace-kind-badge")?.textContent).toBe(
      "虚拟",
    );
  });
  listView.unmount();

  // 2. 详情页：显示「本地 Workspace」并加载真实 Agent 会话
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/workspaces/ws-mounted"]}>
        <Routes>
          <Route path="/workspaces/:id" element={<WorkspaceDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("本地 Workspace")).toBeTruthy();
  expect(await screen.findByText("排查库存同步")).toBeTruthy();
  expect(screen.queryByText(/虚拟 Workspace 没有本地目录/)).toBeNull();
  vi.unstubAllGlobals();
});

test("工作台支持按状态/关联筛选以及卡片与列表视图切换", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const target = String(url).split("?")[0];
      if (target === "/api/workspaces") {
        return json({
          items: [
            {
              id: "ws-local",
              slug: "requirement-34453",
              description: "渠道果标导入",
              kind: "local",
              requirement_id: "req-1",
              local_state: "ready",
              archived_at: null,
              repositories: [{ repository_id: "repo-1" }],
            },
            {
              id: "ws-virtual",
              slug: "zhhcs",
              description: "测试使用",
              kind: "virtual",
              requirement_id: null,
              local_state: "not_created",
              archived_at: null,
              repositories: [],
            },
          ],
          total: 2,
          page: 1,
          page_size: 20,
        });
      }
      if (target === "/api/requirements") {
        return json({
          items: [{ id: "req-1", key: "#34453", title: "渠道果标导入", cancelled_at: null }],
          total: 1,
          page: 1,
          page_size: 20,
        });
      }
      if (target === "/api/repositories") {
        return json({
          items: [{ id: "repo-1", alias: "supply-goods-ms", remote_url: null }],
          total: 1,
          page: 1,
          page_size: 20,
        });
      }
      if (target === "/local/mounts") {
        return json({
          items: [
            {
              workspaceId: "ws-local",
              directory: "/Users/demo/cw-34453",
              workspaceFile: "/Users/demo/cw-34453/cw-34453.code-workspace",
            },
          ],
        });
      }
      return json({ items: [], total: 0, page: 1, page_size: 20 });
    }),
  );

  renderWorkbench("/workspaces");
  expect(await screen.findByRole("heading", { name: "渠道果标导入" })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "测试使用" })).toBeTruthy();
  expect(screen.getByText("supply-goods-ms")).toBeTruthy();

  fireEvent.click(screen.getByRole("tab", { name: /虚拟/ }));
  expect(screen.queryByRole("heading", { name: "渠道果标导入" })).toBeNull();
  expect(screen.getByRole("heading", { name: "测试使用" })).toBeTruthy();

  fireEvent.click(screen.getByRole("tab", { name: /已关联需求/ }));
  expect(screen.getByRole("heading", { name: "渠道果标导入" })).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "测试使用" })).toBeNull();

  fireEvent.click(screen.getByRole("tab", { name: /全部/ }));
  fireEvent.click(screen.getByRole("button", { name: "列表" }));
  expect(screen.getByText("需求 / 排期")).toBeTruthy();
  expect(screen.getByText("挂载仓库")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "卡片" }));
  expect(screen.getByRole("heading", { name: "渠道果标导入" })).toBeTruthy();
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
