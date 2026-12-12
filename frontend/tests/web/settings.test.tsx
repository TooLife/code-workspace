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
  fireEvent.change(screen.getByLabelText("Cursor 命令"), { target: { value: "/tmp/cwm-tool.sh" } });
  fireEvent.change(screen.getByLabelText("Grok Build 命令"), {
    target: { value: "/usr/local/bin/grok-build" },
  });
  fireEvent.change(screen.getByLabelText("Grok Build CLI"), {
    target: { value: "/Users/test/.grok/bin/grok" },
  });
  fireEvent.change(screen.getByLabelText("Cursor CLI"), {
    target: { value: "/Users/test/.local/bin/cursor-agent" },
  });
  fireEvent.change(screen.getByLabelText("AI 密钥"), { target: { value: "secret-key" } });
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

test("保存推送计划默认值后给出提示", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const body =
        String(url).split("?")[0] === "/api/settings/push-plan"
          ? { project_name: "商品域", version_type: "小版本" }
          : { root: "/tmp/work", items: [], total: 0, page: 1, page_size: 100 };
      return {
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        json: async () => body,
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
  fireEvent.click(await screen.findByRole("button", { name: "保存推送计划默认值" }));
  expect(await screen.findByText("推送计划默认值已保存")).toBeTruthy();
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
      <MemoryRouter>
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
      <MemoryRouter>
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
