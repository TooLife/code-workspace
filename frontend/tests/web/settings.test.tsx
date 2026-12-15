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
import { MemoryRouter } from "react-router-dom";
import { SettingsPage } from "../../src/pages/settings/SettingsPage.tsx";

test("AI 密钥只提交给客户端，页面不回显密钥", async () => {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method || "GET"} ${url} ${init?.body || ""}`);
      return {
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        json: async () => ({
          root: "/tmp/work",
          tools: { cursor: "cursor" },
          ai: { baseUrl: "https://example.test", model: "demo", apiKeySet: true },
        }),
      };
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <SettingsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("AI 密钥已保存在本机")).toBeTruthy();
  expect(document.body.textContent).not.toContain("secret-key");
  // 默认位于「AI 与路由」分组，先填 AI 密钥，再切到「工具命令」分组并跨分组保持未保存草稿
  fireEvent.change(screen.getByLabelText("AI 密钥"), { target: { value: "secret-key" } });
  fireEvent.click(screen.getByRole("button", { name: /^工具命令/ }));
  fireEvent.change(screen.getByLabelText("Cursor / Cursor Agent 命令"), {
    target: { value: "/tmp/cwm-tool.sh" },
  });
  fireEvent.change(screen.getByLabelText("Grok Build 命令"), {
    target: { value: "/usr/local/bin/grok-build" },
  });
  fireEvent.change(screen.getByLabelText("Grok Build CLI"), {
    target: { value: "/Users/test/.grok/bin/grok" },
  });
  fireEvent.change(screen.getByLabelText("Cursor CLI"), {
    target: { value: "/Users/test/.local/bin/cursor-agent" },
  });
  fireEvent.click(screen.getByRole("button", { name: "保存设置" }));
  await waitFor(() => {
    const posted = calls.find((call) => call.startsWith("PATCH /local/settings"));
    expect(posted).toContain("secret-key");
    expect(posted).toContain("/tmp/cwm-tool.sh");
    expect(posted).toContain('"grokBuild":"/usr/local/bin/grok-build"');
    expect(posted).toContain('"grokCli":"/Users/test/.grok/bin/grok"');
    expect(posted).toContain('"cursorCli":"/Users/test/.local/bin/cursor-agent"');
    expect(posted).not.toContain('"cursor-agent"');
  });
  expect(
    calls.filter((call) => call.includes("/api/")).some((call) => call.includes("secret-key")),
  ).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: /^AI 与路由/ }));
  expect(screen.getByLabelText("AI 密钥")).toHaveProperty("value", "");
  vi.unstubAllGlobals();
});

test("已保存的模型可以测试连接", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === "/local/ai/test" && init?.method === "POST") {
        return {
          ok: true,
          status: 200,
          headers: { get: () => "application/json" },
          json: async () => ({ success: true }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        json: async () => ({
          root: "/tmp/work",
          ai: { baseUrl: "https://example.test", model: "demo", apiKeySet: true },
        }),
      };
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <SettingsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await waitFor(() => {
    expect(screen.getByRole("button", { name: "测试连接" })).toHaveProperty("disabled", false);
  });
  fireEvent.click(screen.getByRole("button", { name: "测试连接" }));
  expect(await screen.findByText("AI 模型连接正常")).toBeTruthy();
  vi.unstubAllGlobals();
});

test("没有工作目录时可以用默认位置，已有副本时不能更换", async () => {
  let locked = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const empty = String(url) === "/local/settings" && !locked;
      return {
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        json: async () =>
          empty
            ? {
                root: "",
                git: "git",
                gitVersion: "git version 2.39.0",
                gitReady: true,
                mountedWorkspaceCount: 0,
              }
            : {
                root: "/tmp/work",
                git: "/usr/bin/git",
                gitVersion: "",
                gitReady: false,
                mountedWorkspaceCount: 2,
              },
      };
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/settings#settings-local"]}>
        <SettingsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "~/Documents/code-workspace" }));
  expect(await screen.findByText("git version 2.39.0")).toBeTruthy();
  locked = true;
  view.unmount();
  const next = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={next}>
      <MemoryRouter initialEntries={["/settings#settings-local"]}>
        <SettingsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText(/2 个本机副本/)).toBeTruthy();
  expect(screen.getByRole("button", { name: /选择工作目录/ })).toHaveProperty("disabled", true);
  expect(screen.getByText(/尚未检测到 Git/)).toBeTruthy();
  expect(screen.getByText(/需要 2\.38 或更高版本/)).toBeTruthy();
  vi.unstubAllGlobals();
});

test("设置页支持管理多模型分级路由、本机 MCP 服务器、Agent Tools 启停与统一 Skills 管理", async () => {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const target = String(url);
      calls.push(`${init?.method || "GET"} ${target} ${init?.body || ""}`);
      if (target === "/local/mcp/servers") {
        return {
          ok: true,
          status: 200,
          headers: { get: () => "application/json" },
          json: async () => ({ items: [] }),
        };
      }
      if (target === "/local/ai/models" || target === "/local/ai/models?refresh=1") {
        return {
          ok: true,
          status: 200,
          headers: { get: () => "application/json" },
          json: async () => ({
            configured: true,
            baseUrl: "https://example.test",
            models: [
              { id: "deepseek-flash", ownedBy: "openai" },
              { id: "primary-pro", ownedBy: "openai" },
              { id: "qwen3.8:27b", ownedBy: "ollama" },
            ],
            error: "",
          }),
        };
      }
      if (target === "/local/agent/tools") {
        return {
          ok: true,
          status: 200,
          headers: { get: () => "application/json" },
          json: async () => ({
            items: [
              {
                name: "search_requirements",
                label: "查询需求列表",
                category: "需求",
                scope: "chat",
                access: "read",
                description: "按关键词或发布日期检索需求。",
                parameters: { type: "object", properties: {} },
                tokens: 120,
                enabled: true,
                canDisable: true,
              },
              {
                name: "search_code",
                label: "跨仓搜索代码",
                category: "隔离代码工具",
                scope: "skill",
                access: "read",
                description: "跨本机仓库执行 git grep 搜索。",
                parameters: { type: "object", properties: {} },
                tokens: 0,
                enabled: true,
                canDisable: false,
              },
            ],
            disabledTools: [],
            summary: {
              total: 2,
              chatTools: 1,
              skillTools: 1,
              enabledCount: 2,
              disabledCount: 0,
              totalTokens: 120,
            },
          }),
        };
      }
      if (target === "/local/agent/tools/search_requirements/enabled") {
        return {
          ok: true,
          status: 200,
          headers: { get: () => "application/json" },
          json: async () => ({
            name: "search_requirements",
            enabled: false,
            disabledTools: ["search_requirements"],
          }),
        };
      }
      if (target === "/local/skills/catalog") {
        return {
          ok: true,
          status: 200,
          headers: { get: () => "application/json" },
          json: async () => ({
            items: [
              {
                id: "code-search",
                name: "仓库代码检索与链路分析",
                description: "跨仓库追踪全链路业务流程",
                mode: "isolated",
                longRunning: true,
                targetEntity: "none",
                tools: ["search_code"],
                triggers: [],
                budget: {},
                source: "builtin",
                isBuiltin: true,
                hasUserOverride: false,
                runnable: true,
                runnerKind: "builtin",
                enabled: true,
                promptTokens: 320,
                prompt: "提示词",
              },
            ],
            declarativeTools: [
              { id: "search_code", label: "跨仓搜索代码", category: "code", description: "" },
            ],
            userSkillsDir: "/tmp/.cwm-client/skills",
          }),
        };
      }
      if (target === "/local/skills/code-search/enabled") {
        return {
          ok: true,
          status: 200,
          headers: { get: () => "application/json" },
          json: async () => ({
            id: "code-search",
            enabled: false,
            disabledSkills: ["code-search"],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        json: async () => ({
          root: "/tmp/work",
          ai: { baseUrl: "https://example.test", model: "primary-pro", apiKeySet: true },
          aiProfiles: [
            {
              id: "fast-worker",
              name: "高速子代理",
              baseUrl: "https://fast.test/v1",
              model: "mini-fast",
              apiKeySet: true,
            },
          ],
          aiRouting: { worker: "fast-worker" },
          mcpServers: [],
        }),
      };
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <SettingsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );

  expect(await screen.findByText("多模型分级路由")).toBeTruthy();
  // 左侧分组导航具备 Agent Console 全部分组且已移除推送计划
  const nav = screen.getByRole("navigation", { name: "设置分组" });
  expect(nav.textContent).toContain("AI 与路由");
  expect(nav.textContent).toContain("MCP 服务器");
  expect(nav.textContent).toContain("Agent Tools");
  expect(nav.textContent).toContain("Skills 管理");
  expect(nav.textContent).not.toContain("推送计划");

  const coordinatorSelect = screen.getByLabelText("角色路由 coordinator") as HTMLSelectElement;
  await waitFor(() => {
    expect(
      Array.from(coordinatorSelect.options).some((opt) => opt.value === "primary:qwen3.8:27b"),
    ).toBe(true);
  });
  fireEvent.click(screen.getByRole("button", { name: "刷新模型列表" }));
  await waitFor(() => {
    expect(calls.some((c) => c.startsWith("GET /local/ai/models?refresh=1"))).toBe(true);
  });

  fireEvent.change(coordinatorSelect, {
    target: { value: "primary:qwen3.8:27b" },
  });
  fireEvent.change(screen.getByLabelText("角色路由 compact"), {
    target: { value: "fast-worker" },
  });
  fireEvent.click(screen.getByRole("button", { name: "保存多模型路由" }));
  await waitFor(() => {
    const patch = calls.find((c) => c.startsWith("PATCH /local/settings"));
    expect(patch).toContain('"coordinator":"primary:qwen3.8:27b"');
    expect(patch).toContain('"compact":"fast-worker"');
  });

  // 切换到 MCP 服务器
  fireEvent.click(screen.getByRole("button", { name: /^MCP 服务器/ }));
  expect(screen.getByRole("heading", { name: "MCP 服务器" })).toBeTruthy();

  // 切换到 Agent Tools 并停用工具
  fireEvent.click(screen.getByRole("button", { name: /^Agent Tools/ }));
  expect(screen.getByRole("heading", { name: "Agent Tools" })).toBeTruthy();
  fireEvent.click(await screen.findByRole("switch", { name: "停用工具 search_requirements" }));
  await waitFor(() => {
    expect(
      calls.some((c) => c.startsWith("PUT /local/agent/tools/search_requirements/enabled")),
    ).toBe(true);
  });

  // 切换到 Skills 管理并停用内置 Skill
  fireEvent.click(screen.getByRole("button", { name: /^Skills 管理/ }));
  expect(screen.getByRole("heading", { name: "Skills 管理" })).toBeTruthy();
  fireEvent.click(await screen.findByRole("switch", { name: "停用 Skill /code-search" }));
  await waitFor(() => {
    expect(calls.some((c) => c.startsWith("PUT /local/skills/code-search/enabled"))).toBe(true);
  });
  vi.unstubAllGlobals();
});
