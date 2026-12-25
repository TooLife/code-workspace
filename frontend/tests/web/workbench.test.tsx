import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
  expect(screen.getByText("已关联 · 33019")).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "zhhcs" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "打开叠层菜单" }));
  const nav = screen.getByRole("navigation", { name: "工作台" });
  expect(within(nav).getByRole("link", { name: /工作台/ }).textContent).toContain("1");
  await waitFor(() => {
    expect(within(nav).getByRole("link", { name: /仓库/ }).textContent).toContain("1");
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
  await waitFor(() => {
    expect(calls.some((call) => call.includes('"ide":"vscode"'))).toBe(true);
    expect(openTrigger).toHaveProperty("disabled", false);
  });
  fireEvent.click(openTrigger);
  fireEvent.click(screen.getByRole("button", { name: "CA Cursor Agent" }));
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
  // 本机外部 Agent 会话唯一收敛在「Agent 与产出」标签页
  fireEvent.click(screen.getByRole("tab", { name: /Agent 与产出/ }));
  fireEvent.click(await screen.findByRole("button", { name: /结算会话/ }));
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
  fireEvent.click(screen.getByRole("button", { name: "更多工作区操作" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "移除本机副本" }));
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
  fireEvent.click(screen.getByRole("button", { name: "更多工作区操作" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "编辑 Workspace" }));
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
  fireEvent.click(screen.getByRole("button", { name: "更多工作区操作" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "归档 Workspace" }));
  fireEvent.click(screen.getByRole("button", { name: "确认归档" }));
  await waitFor(() => {
    expect(calls.some((call) => call.startsWith("POST /api/workspaces/ws-1/archive"))).toBe(true);
  });
  expect(calls.some((call) => call.includes("/local/workspaces/ws-1/archive"))).toBe(false);
  vi.unstubAllGlobals();
});

test("本机未安装的打开工具默认置灰不可点击，可用工具排在前面", async () => {
  const launchCalls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes("/local/tools/launch")) {
        launchCalls.push(String(init?.body || ""));
        return json({ opened: true });
      }
      if (String(url).includes("/api/workspaces")) {
        return json({
          items: [
            {
              id: "ws-avail",
              slug: "billing",
              kind: "local",
              description: "",
              revision: 1,
              repositories: [],
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (String(url).includes("/local/mounts")) {
        return json({
          items: [
            {
              workspaceId: "ws-avail",
              directory: "/tmp/billing",
              workspaceFile: "/tmp/billing/billing.code-workspace",
            },
          ],
        });
      }
      if (String(url).includes("/local/settings")) {
        return json({
          root: "/tmp",
          tools: {},
          toolAvailability: {
            vscode: true,
            "cursor-agent": true,
            idea: true,
            claude: true,
            opencode: true,
            antigravity: true,
            "grok-build": false,
            "grok-cli": false,
            codex: false,
          },
        });
      }
      if (String(url).includes("/agent-sessions")) {
        return json({ sessions: [] });
      }
      return json({ items: [], total: 0, page: 1, page_size: 20, root: "" });
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/workspaces/ws-avail"]}>
        <Routes>
          <Route path="/workspaces/:id" element={<WorkspaceDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  const openTrigger = await screen.findByRole("button", { name: "V 打开" });
  fireEvent.click(openTrigger);

  await waitFor(() => {
    expect(screen.getAllByText("未安装").length).toBe(3);
  });

  const popover = screen.getByLabelText("打开方式");
  const buttons = Array.from(
    popover.querySelectorAll("button.open-menu-item"),
  ) as HTMLButtonElement[];
  const labels = buttons.map(
    (btn) => btn.querySelector(".open-menu-label")?.textContent?.trim() || "",
  );
  expect(labels).toEqual([
    "VS Code",
    "Cursor Agent",
    "IntelliJ IDEA",
    "Claude Code App",
    "OpenCode App",
    "Antigravity Agent",
    "Grok Build",
    "Grok Build 终端",
    "Codex",
  ]);

  // 前 6 个可用工具可点击，后 3 个未安装工具置灰且 disabled
  for (const btn of buttons.slice(0, 6)) {
    expect(btn.disabled).toBe(false);
    expect(btn.classList.contains("is-unavailable")).toBe(false);
  }
  for (const btn of buttons.slice(6)) {
    expect(btn.disabled).toBe(true);
    expect(btn.classList.contains("is-unavailable")).toBe(true);
    expect(btn.textContent).toContain("未安装");
  }

  // 点击置灰工具不会触发启动请求
  fireEvent.click(buttons[6]);
  expect(launchCalls).toHaveLength(0);

  // 点击可用的 Cursor Agent 正常触发启动
  fireEvent.click(buttons[1]);
  await waitFor(() => {
    expect(launchCalls.some((body) => body.includes('"ide":"cursor-agent"'))).toBe(true);
  });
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
  expect(within(preview).getByDisplayValue("feature/pay")).toBeTruthy();
  expect(preview.textContent).not.toContain("From:");
  fireEvent.click(within(preview).getByRole("button", { name: "高级配置 api" }));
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

  // 2. 详情页：显示「本地」并在「Agent 与产出」标签加载真实 Agent 会话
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
  expect(await screen.findByText("本地")).toBeTruthy();
  fireEvent.click(screen.getByRole("tab", { name: /Agent 与产出/ }));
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

test("创建 Workspace 弹窗中点击模块模板可选入，再次点击可取消，并支持清空已选", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const target = String(url).split("?")[0];
      if (target === "/api/repositories") {
        return json({
          items: [
            { id: "r1", alias: "erp-price-pc", remote_url: "git@example.com:a/p1.git" },
            { id: "r2", alias: "ms-price", remote_url: "git@example.com:a/p2.git" },
            { id: "r3", alias: "supply-goods-ms", remote_url: "git@example.com:a/b1.git" },
          ],
          total: 3,
          page: 1,
          page_size: 100,
        });
      }
      if (target === "/api/repository-groups") {
        return json({
          items: [
            {
              id: "g1",
              name: "ERP价格管理",
              primary_count: 2,
              members: [
                { repository_id: "r1", alias: "erp-price-pc", is_primary: true },
                { repository_id: "r2", alias: "ms-price", is_primary: true },
              ],
            },
            {
              id: "g2",
              name: "ERP基础数据",
              primary_count: 1,
              members: [{ repository_id: "r3", alias: "supply-goods-ms", is_primary: true }],
            },
          ],
        });
      }
      if (target === "/local/settings") return json({ root: "/Users/demo/code-workspace" });
      if (target === "/local/mounts" || target === "/local/workspaces/discover") {
        return json({ items: [] });
      }
      return json({ items: [], total: 0, page: 1, page_size: 20 });
    }),
  );

  renderWorkbench("/workspaces");
  fireEvent.click(await screen.findByRole("button", { name: "创建 Workspace" }));

  const priceChip = await screen.findByRole("button", { name: /ERP价格管理/ });
  const baseChip = screen.getByRole("button", { name: /ERP基础数据/ });
  const preview = screen.getByRole("region", { name: "已选择的仓库" });

  expect(priceChip.getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(priceChip);
  expect(priceChip.getAttribute("aria-pressed")).toBe("true");
  expect(preview.textContent).toContain("已选 2");
  expect(preview.textContent).toContain("erp-price-pc");
  expect(preview.textContent).toContain("ms-price");

  // 再次点击已选中模板应取消该模板下的仓库
  fireEvent.click(priceChip);
  expect(priceChip.getAttribute("aria-pressed")).toBe("false");
  expect(preview.textContent).toContain("尚未选择仓库");

  // 选中两个模板后，单独取消其中一个不应影响另一个；点击清空全部取消
  fireEvent.click(priceChip);
  fireEvent.click(baseChip);
  expect(preview.textContent).toContain("已选 3");
  fireEvent.click(priceChip);
  expect(preview.textContent).toContain("已选 1");
  expect(preview.textContent).toContain("supply-goods-ms");
  fireEvent.click(priceChip);
  expect(preview.textContent).toContain("已选 3");
  fireEvent.click(screen.getByRole("button", { name: "清空" }));
  expect(preview.textContent).toContain("尚未选择仓库");
  vi.unstubAllGlobals();
});

test("Workspace 详情页支持展示 Antigravity/Grok 会话、分离长摘要避免重叠，以及免复制启动与托管运行 CLI Agent", async () => {
  const launchPayloads: Array<Record<string, unknown>> = [];
  const cliRunPayloads: Array<Record<string, unknown>> = [];
  let createdRun = false;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const target = String(url).split("?")[0];
      if (target === "/api/workspaces") {
        return json({
          items: [
            {
              id: "ws-cli",
              slug: "cli-demo",
              description: "CLI 联调工作台",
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
      if (target === "/local/mounts") {
        return json({
          items: [
            {
              workspaceId: "ws-cli",
              directory: "/tmp/cw-cli-demo",
              workspaceFile: "/tmp/cw-cli-demo/cw-cli-demo.code-workspace",
            },
          ],
        });
      }
      if (target === "/local/workspaces/ws-cli/folders") {
        return json({ directory: "/tmp/cw-cli-demo", needsSync: false, folders: [] });
      }
      if (target === "/local/workspaces/ws-cli/agent-sessions") {
        return json({
          sessions: [
            {
              id: "agy-1",
              tool: "antigravity",
              title: "厘清机构商品的几个库房以及含义",
              status: "completed",
              updatedAt: "2026-12-13T06:00:00Z",
              latestSummary:
                "Coder，按货正常卖出的方向，交易方是发货的卖方，被交易方是收货的买方。退货时货向反走，两边对调。",
              target: "antigravity://open?directory=%2Ftmp%2Fcw-cli-demo&conversation=agy-1",
            },
            {
              id: "grok-1",
              tool: "grok",
              title: "排查果标接口",
              status: "completed",
              updatedAt: "2026-12-13T05:30:00Z",
              target: "grok://resume?session=grok-1&cwd=%2Ftmp%2Fcw-cli-demo",
            },
          ],
        });
      }
      if (
        target === "/local/workspaces/ws-cli/cli-runs" &&
        (!init?.method || init.method === "GET")
      ) {
        return json({
          items: createdRun
            ? [
                {
                  runId: "cli-run-1",
                  workspaceId: "ws-cli",
                  tool: "grok-cli",
                  cwd: "/tmp/cw-cli-demo",
                  prompt: "核对价格单测",
                  commandPreview: "grok -p 核对价格单测 --output-format plain",
                  status: "succeeded",
                  exitCode: 0,
                  signal: null,
                  startedAt: "2026-12-13T06:45:00Z",
                  output: "ALL_TESTS_PASSED\n",
                },
              ]
            : [],
        });
      }
      if (target === "/local/tools/launch" && init?.method === "POST") {
        launchPayloads.push(JSON.parse(String(init.body || "{}")) as Record<string, unknown>);
        return json({
          opened: true,
          injectedPrompt: true,
          briefFilename: ".cwm-handoff.md",
          briefPath: "/tmp/cw-cli-demo/.cwm-handoff.md",
        });
      }
      if (target === "/local/workspaces/ws-cli/cli-runs" && init?.method === "POST") {
        cliRunPayloads.push(JSON.parse(String(init.body || "{}")) as Record<string, unknown>);
        createdRun = true;
        return json({
          run: {
            runId: "cli-run-1",
            workspaceId: "ws-cli",
            tool: "grok-cli",
            cwd: "/tmp/cw-cli-demo",
            prompt: "核对价格单测",
            commandPreview: "grok -p 核对价格单测 --output-format plain",
            status: "running",
            exitCode: null,
            signal: null,
            startedAt: "2026-12-13T06:45:00Z",
            output: "",
          },
        });
      }
      if (target === "/local/cli-runs/cli-run-1/stream") {
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `event: cli_chunk\ndata: ${JSON.stringify({ chunk: "ALL_TESTS_PASSED\n", stream: "stdout" })}\n\n` +
                  `event: cli_done\ndata: ${JSON.stringify({
                    run: {
                      runId: "cli-run-1",
                      workspaceId: "ws-cli",
                      tool: "grok-cli",
                      cwd: "/tmp/cw-cli-demo",
                      prompt: "核对价格单测",
                      commandPreview: "grok -p 核对价格单测 --output-format plain",
                      status: "succeeded",
                      exitCode: 0,
                      signal: null,
                      startedAt: "2026-12-13T06:45:00Z",
                      output: "ALL_TESTS_PASSED\n",
                    },
                  })}\n\n`,
              ),
            );
            controller.close();
          },
        });
        return { ok: true, status: 200, body: stream };
      }
      return json({ items: [], total: 0, page: 1, page_size: 20 });
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/workspaces/ws-cli"]}>
        <Routes>
          <Route path="/workspaces/:id" element={<WorkspaceDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  // 1. 切换到「Agent 与产出」标签：Antigravity & Grok sessions render with structured .session-main / .session-headline separation
  fireEvent.click(await screen.findByRole("tab", { name: /Agent 与产出/ }));
  expect(await screen.findByText("Antigravity")).toBeTruthy();
  expect(screen.getByText("Grok")).toBeTruthy();
  const agyTitle = screen.getByText("厘清机构商品的几个库房以及含义");
  expect(agyTitle.closest(".session-headline")).toBeTruthy();
  expect(agyTitle.closest(".session-main")?.querySelector(".session-digest-summary")).toBeTruthy();

  // 2. Open CLI dispatch panel -> interactive inject + managed run streaming
  fireEvent.click(screen.getByRole("button", { name: "派发给 CLI Agent" }));
  fireEvent.change(screen.getByLabelText("选择本机 CLI Agent"), {
    target: { value: "grok-cli" },
  });
  fireEvent.change(screen.getByLabelText("派发给 CLI Agent 的任务指令"), {
    target: { value: "核对价格单测" },
  });

  fireEvent.click(screen.getByRole("button", { name: "免复制启动终端" }));
  await waitFor(() => expect(launchPayloads.length).toBe(1));
  expect(launchPayloads[0]).toMatchObject({
    workspaceId: "ws-cli",
    ide: "grok-cli",
    writeHandoff: true,
    injectPrompt: true,
    initialPrompt: "核对价格单测",
  });

  fireEvent.click(screen.getByRole("button", { name: "后台托管运行" }));
  await waitFor(() => expect(cliRunPayloads.length).toBe(1));
  expect(cliRunPayloads[0]).toMatchObject({
    tool: "grok-cli",
    prompt: "核对价格单测",
    writeHandoff: true,
  });
  expect(await screen.findByText(/ALL_TESTS_PASSED/)).toBeTruthy();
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
