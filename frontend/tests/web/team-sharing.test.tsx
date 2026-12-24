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
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { ChatPage } from "../../src/pages/chat/ChatPage.tsx";
import { InboxPage } from "../../src/pages/inbox/InboxPage.tsx";
import { RequirementsPage } from "../../src/pages/requirements/RequirementsPage.tsx";
import { SettingsPage } from "../../src/pages/settings/SettingsPage.tsx";
import { VersionsPage } from "../../src/pages/versions/VersionsPage.tsx";
import { WorkbenchPage } from "../../src/pages/workbench/WorkbenchPage.tsx";

function json(body: unknown) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    json: async () => body,
  };
}

function renderApp(initialPath: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialPath]}>
        <Routes>
          <Route path="/chat" element={<ChatPage />} />
          <Route path="/chat/:id" element={<ChatPage />} />
          <Route path="/inbox" element={<InboxPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="/requirements" element={<RequirementsPage />} />
          <Route path="/workspaces" element={<WorkbenchPage />} />
          <Route path="/versions" element={<VersionsPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("团队共享设置与跨成员筛选视图", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("设置页「团队与共享」可保存成员身份、探测 /mcp 并展示只读接入配置", async () => {
    let savedPatch: Record<string, unknown> | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/local/settings") {
          return json({
            root: "/tmp/ws",
            git: "git",
            tools: {},
            paths: { workspaces: "/tmp/ws", reports: "/tmp/r", skills: "/tmp/s" },
            aiProfiles: [],
            aiRouting: {},
            mcpServers: [],
            disabledTools: [],
            disabledSkills: [],
          });
        }
        if (url === "/local/team" && (!init?.method || init.method === "GET")) {
          return json({
            apiOrigin: "http://192.168.1.10:8000",
            effectiveApiOrigin: "http://192.168.1.10:8000",
            defaultApiOrigin: "http://127.0.0.1:8000",
            member: "jason",
            displayName: "Jason",
            aliases: ["杰森"],
            teamTokenSet: false,
            deviceId: "device-mac-12345678",
            mcpEndpoint: "http://192.168.1.10:8000/mcp",
            mcpConfigSnippet: '{"mcpServers":{"team-cwm":{"url":"http://192.168.1.10:8000/mcp"}}}',
          });
        }
        if (url === "/local/team" && init?.method === "PATCH") {
          savedPatch = JSON.parse(String(init.body || "{}"));
          return json({
            apiOrigin: "http://192.168.1.10:8000",
            effectiveApiOrigin: "http://192.168.1.10:8000",
            defaultApiOrigin: "http://127.0.0.1:8000",
            member: "jason",
            displayName: "Jason Tang",
            aliases: ["杰森", "zhanglei"],
            teamTokenSet: false,
            deviceId: "device-mac-12345678",
            mcpEndpoint: "http://192.168.1.10:8000/mcp",
            mcpConfigSnippet: '{"mcpServers":{"team-cwm":{"url":"http://192.168.1.10:8000/mcp"}}}',
            profileSynced: true,
          });
        }
        if (url === "/local/team/test" && init?.method === "POST") {
          return json({
            ok: true,
            apiOrigin: "http://192.168.1.10:8000",
            latencyMs: 12,
            health: { ok: true },
            api: { ok: true, memberCount: 2 },
            mcp: { ok: true, endpoint: "http://192.168.1.10:8000/mcp", toolCount: 6 },
          });
        }
        if (url === "/api/members") {
          return json({
            items: [
              {
                slug: "jason",
                display_name: "Jason",
                aliases: ["杰森"],
                active_requirement_count: 2,
                active_workspace_count: 1,
              },
            ],
          });
        }
        if (url === "/api/notifications") return json([]);
        if (url === "/api/settings/version-numbering") {
          return json({
            enabled: true,
            baseline: "V1.9.12",
            start_version: "V1.9.12",
            latest: "",
            published_count: 0,
            items: [],
          });
        }
        if (
          url === "/local/mcp/servers" ||
          url === "/local/agent/tools" ||
          url === "/local/skills"
        ) {
          return json({ items: [] });
        }
        if (url === "/local/update/status") {
          return json({ hasUpdate: false, checkState: "idle" });
        }
        return json({ items: [], total: 0, page: 1, page_size: 20 });
      }),
    );

    renderApp("/settings#settings-team");

    await waitFor(() => {
      expect(screen.getByDisplayValue("http://192.168.1.10:8000")).toBeTruthy();
    });
    expect(screen.getByText("http://192.168.1.10:8000/mcp")).toBeTruthy();
    // 已绑定成员 ID 默认只读锁定，只能修改显示名称/别名，避免误改 ID 导致归属“丢失”
    const memberInput = screen.getByLabelText("我的成员标识") as HTMLInputElement;
    expect(memberInput.readOnly).toBe(true);

    fireEvent.change(screen.getByLabelText("显示名称"), { target: { value: "Jason Tang" } });
    fireEvent.change(screen.getByLabelText("常用别名"), { target: { value: "杰森, zhanglei" } });
    fireEvent.click(screen.getByRole("button", { name: "保存团队设置" }));

    await waitFor(() => {
      expect(savedPatch).toEqual({
        enabled: true,
        apiOrigin: "http://192.168.1.10:8000",
        member: "jason",
        displayName: "Jason Tang",
        aliases: ["杰森", "zhanglei"],
        imHandles: { wecomUserId: "", mobile: "", feishuOpenId: "" },
      });
    });

    // 点击「切换其他成员」显式解锁成员 ID 并弹出不迁移数据提示，保存时带 allowMemberSwitch: true
    fireEvent.click(screen.getByRole("button", { name: "切换其他成员" }));
    expect(memberInput.readOnly).toBe(false);
    expect(screen.getByText(/切换成员 ID 仅变更本机当前身份/)).toBeTruthy();
    fireEvent.change(memberInput, { target: { value: "alice" } });
    fireEvent.click(screen.getByRole("button", { name: "保存团队设置" }));
    await waitFor(() => {
      expect(savedPatch?.member).toBe("alice");
      expect(savedPatch?.allowMemberSwitch).toBe(true);
    });

    fireEvent.click(screen.getByRole("button", { name: "测试连接（含 /mcp）" }));
    await waitFor(() => {
      expect(screen.getByText(/就绪（6 个只读工具）/)).toBeTruthy();
    });
  });

  it("需求页与工作台支持按负责人筛选并展示成员标签", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/local/team") {
          return json({
            apiOrigin: "",
            effectiveApiOrigin: "http://127.0.0.1:8000",
            defaultApiOrigin: "http://127.0.0.1:8000",
            member: "jason",
            displayName: "Jason",
            aliases: ["杰森"],
            teamTokenSet: false,
            deviceId: "dev-1",
            mcpEndpoint: "http://127.0.0.1:8000/mcp",
            mcpConfigSnippet: "{}",
          });
        }
        if (url === "/api/members") {
          return json({
            items: [
              {
                slug: "jason",
                display_name: "Jason",
                aliases: ["杰森"],
                active_requirement_count: 1,
                active_workspace_count: 1,
              },
              {
                slug: "alice",
                display_name: "Alice",
                aliases: [],
                active_requirement_count: 1,
                active_workspace_count: 1,
              },
            ],
          });
        }
        if (url.startsWith("/api/requirements")) {
          return json({
            items: [
              {
                id: "r1",
                key: "#601",
                title: "Jason 的需求",
                owner: "jason",
                content_md: "",
                cancelled_at: null,
                acceptance_items: [],
              },
              {
                id: "r2",
                key: "#602",
                title: "Alice 的需求",
                owner: "alice",
                content_md: "",
                cancelled_at: null,
                acceptance_items: [],
              },
            ],
            total: 2,
            page: 1,
            page_size: 100,
          });
        }
        if (url.startsWith("/api/workspaces")) {
          return json({
            items: [
              {
                id: "w1",
                slug: "ws-jason",
                owner: "jason",
                description: "",
                kind: "local",
                requirement_id: "r1",
                local_state: "ready",
                archived_at: null,
                repositories: [],
              },
              {
                id: "w2",
                slug: "ws-alice",
                owner: "alice",
                description: "",
                kind: "local",
                requirement_id: "r2",
                local_state: "not_created",
                archived_at: null,
                repositories: [],
              },
            ],
            total: 2,
            page: 1,
            page_size: 100,
          });
        }
        if (url.startsWith("/api/releases")) {
          return json({
            items: [
              {
                id: "rel-1",
                name: "V1.9.13",
                release_date: "2026-12-30",
                notes_md: "",
                published_at: null,
                archived_at: null,
                requirement_ids: ["r1", "r2"],
              },
            ],
            total: 1,
            page: 1,
            page_size: 100,
          });
        }
        if (url.startsWith("/api/repositories")) {
          return json({ items: [], total: 0, page: 1, page_size: 100 });
        }
        if (url.startsWith("/api/reviews")) {
          return json({ items: [], total: 0, page: 1, page_size: 100 });
        }
        if (url === "/local/mounts" || url === "/local/discovered-workspaces") {
          return json({ items: [] });
        }
        if (url === "/local/settings") {
          return json({ root: "/tmp/ws", git: "git", tools: {} });
        }
        if (url === "/api/repository-groups") return json({ items: [] });
        if (url === "/api/settings/version-numbering") {
          return json({
            enabled: true,
            baseline: "V1.9.12",
            start_version: "V1.9.12",
            latest: "",
            published_count: 0,
          });
        }
        if (url === "/local/update/status") return json({ hasUpdate: false, checkState: "idle" });
        return json({ items: [], total: 0, page: 1, page_size: 20 });
      }),
    );

    // 1. 需求页默认「只看我的」
    const reqView = renderApp("/requirements");
    await waitFor(() => {
      expect(screen.getByText("Jason 的需求")).toBeTruthy();
      expect(screen.queryByText("Alice 的需求")).toBeNull();
    });

    // 切到「全部」后展示全部成员及负责人标签
    fireEvent.click(screen.getByRole("button", { name: "全部" }));
    await waitFor(() => {
      expect(screen.getByText("Jason 的需求")).toBeTruthy();
      expect(screen.getByText("Alice 的需求")).toBeTruthy();
    });
    reqView.unmount();

    // 2. 工作台默认「只看我的」
    const wbView = renderApp("/workspaces");
    await waitFor(() => {
      expect(screen.getByText("ws-jason")).toBeTruthy();
      expect(screen.queryByText("ws-alice")).toBeNull();
    });
    fireEvent.change(screen.getByLabelText("按负责人筛选 Workspace"), {
      target: { value: "alice" },
    });
    await waitFor(() => {
      expect(screen.getByText("ws-alice")).toBeTruthy();
      expect(screen.queryByText("ws-jason")).toBeNull();
    });
    wbView.unmount();

    // 3. 版本页默认「只看我的」，且 .vr-req-row 保持 3 列直接子元素防止网格错位
    const verView = renderApp("/versions");
    await waitFor(() => {
      expect(screen.getByText("Jason 的需求")).toBeTruthy();
      expect(screen.queryByText("Alice 的需求")).toBeNull();
    });
    fireEvent.click(screen.getByRole("button", { name: "全部" }));
    await waitFor(() => {
      expect(screen.getByText("Alice 的需求")).toBeTruthy();
    });
    const rows = verView.container.querySelectorAll(".vr-req-row");
    expect(rows.length).toBe(2);
    for (const row of rows) {
      expect(row.children.length).toBe(3);
    }
    verView.unmount();
  });

  it("开启团队协作且尚未配置成员时 /config-user 卡片支持测试连接、保存接入并更新侧边栏身份芯片", async () => {
    let applyPayload: Record<string, unknown> | null = null;
    let currentTeam = {
      enabled: true,
      apiOrigin: "",
      effectiveApiOrigin: "http://127.0.0.1:8001",
      defaultApiOrigin: "http://127.0.0.1:8001",
      member: "",
      displayName: "",
      aliases: [] as string[],
      teamTokenSet: false,
      onboardingDismissed: false,
      needsOnboarding: true,
      deviceId: "dev-bob-12345678",
      mcpEndpoint: "http://127.0.0.1:8001/mcp",
      mcpConfigSnippet: '{"mcpServers":{"team-cwm":{"url":"http://127.0.0.1:8001/mcp"}}}',
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/local/team" && (!init?.method || init.method === "GET")) {
          return json(currentTeam);
        }
        if (url === "/local/team/onboarding-bootstrap" && init?.method === "POST") {
          return json({
            steps: [
              {
                id: "step-1",
                kind: "tool",
                title: "探测本机成员身份与设备信息",
                subtitle: "Team Identity",
                tool_name: "probe_local_identity",
                duration_ms: 8,
                status: "completed",
                summary: "检测到本机 Git 用户名「Bob」，已自动预填",
                detail: "{}",
              },
            ],
            markdown: "你好，欢迎接入 **Code Workspace**！请在下方确认本机部署用户信息：",
            proposal: {
              intent: "configure_user",
              title: "首次接入：配置本机成员与团队共享",
              payload: {
                api_origin: "",
                member: "bob",
                display_name: "Bob",
                aliases: [],
                claim_unowned: false,
                clear_team_token: false,
              },
              preview: {
                is_onboarding: true,
                effective_api_origin: "http://127.0.0.1:8001",
                default_api_origin: "http://127.0.0.1:8001",
                device_id: "dev-bob-12345678",
                team_token_set: false,
                existing_members: [
                  {
                    slug: "jason",
                    display_name: "Jason",
                    aliases: ["杰森"],
                    active_requirement_count: 2,
                    active_workspace_count: 1,
                  },
                ],
                unowned_counts: { requirements: 1, workspaces: 0, total: 1 },
                probe: {
                  ok: true,
                  apiOrigin: "http://127.0.0.1:8001",
                  latencyMs: 9,
                  health: { ok: true },
                  api: { ok: true, memberCount: 1 },
                  mcp: { ok: true, endpoint: "http://127.0.0.1:8001/mcp", toolCount: 6 },
                },
                mcp_endpoint: "http://127.0.0.1:8001/mcp",
                mcp_config_snippet:
                  '{"mcpServers":{"team-cwm":{"url":"http://127.0.0.1:8001/mcp"}}}',
              },
            },
            team: currentTeam,
            probe: {
              ok: true,
              apiOrigin: "http://127.0.0.1:8001",
              latencyMs: 9,
              health: { ok: true },
              api: { ok: true, memberCount: 1 },
              mcp: { ok: true, endpoint: "http://127.0.0.1:8001/mcp", toolCount: 6 },
            },
          });
        }
        if (url === "/local/team/test" && init?.method === "POST") {
          return json({
            ok: true,
            apiOrigin: "http://127.0.0.1:8001",
            latencyMs: 6,
            health: { ok: true },
            api: { ok: true, memberCount: 2 },
            mcp: { ok: true, endpoint: "http://127.0.0.1:8001/mcp", toolCount: 6 },
          });
        }
        if (url === "/local/team/onboarding-apply" && init?.method === "POST") {
          applyPayload = JSON.parse(String(init.body || "{}"));
          currentTeam = {
            ...currentTeam,
            member: "bob",
            displayName: "Bob Chen",
            aliases: ["鲍勃"],
            needsOnboarding: false,
            onboardingDismissed: false,
          };
          return json({
            status: "succeeded",
            team: currentTeam,
            result: {
              member: "bob",
              display_name: "Bob Chen",
              effective_api_origin: "http://127.0.0.1:8001",
              profile_synced: true,
              mcp_endpoint: "http://127.0.0.1:8001/mcp",
              mcp_config_snippet: '{"mcpServers":{"team-cwm":{"url":"http://127.0.0.1:8001/mcp"}}}',
              href: "/settings#settings-team",
              label: "前往团队与共享设置",
            },
          });
        }
        if (url === "/local/settings") {
          return json({ root: "/tmp/ws", git: "git", tools: {} });
        }
        if (url === "/local/skills" || url === "/local/agent/active-sessions") {
          return json({ items: [] });
        }
        if (url.startsWith("/local/agent/context-meta")) {
          return json({
            model: "",
            context_limit: 128000,
            context_limit_source: "default",
            history_window_messages: 16,
            system_prompt: { tokens: 100, chars: 300, preview: "" },
            rules: { tokens: 100, chars: 300, count: 7, preview: "" },
            tools: { tokens: 100, count: 0, items: [] },
            mcp_tools: { tokens: 0, count: 0, items: [] },
            last_turn_usage: null,
          });
        }
        if (url === "/local/update/status") return json({ hasUpdate: false, checkState: "idle" });
        if (url === "/local/mounts") return json({ items: [] });
        return json({ items: [], total: 0, page: 1, page_size: 100 });
      }),
    );

    const view = renderApp("/chat");

    // 自动触发 /config-user 并渲染可编辑配置卡片，叠层菜单中此时显示「配置身份」
    await waitFor(() => {
      expect(screen.getByText("首次接入：配置本机成员与团队共享")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "打开叠层菜单" }));
    expect(screen.getByText("配置身份")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "收起叠层菜单" }));

    fireEvent.change(screen.getByLabelText("显示名称"), { target: { value: "Bob Chen" } });
    fireEvent.change(screen.getByLabelText("常用别名"), { target: { value: "鲍勃" } });
    fireEvent.click(screen.getByRole("button", { name: "测试连接（含 /mcp）" }));
    await waitFor(() => {
      expect(screen.getByText(/2 位成员/)).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "保存并接入" }));
    await waitFor(() => {
      expect(applyPayload?.member).toBe("bob");
      expect(applyPayload?.display_name).toBe("Bob Chen");
      expect(screen.getByText("运行 /team-sync 团队态势")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "打开叠层菜单" }));
    await waitFor(() => {
      expect(
        screen.getByRole("button", {
          name: "当前成员 Bob Chen，点击在对话中运行 /config-user",
        }),
      ).toBeTruthy();
    });
    view.unmount();
  });

  it("对话输入框 @ 支持按中文别名检索并选中 @成员，展示成员专属快捷指令条", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/local/team") {
          return json({
            apiOrigin: "http://192.168.1.10:8000",
            effectiveApiOrigin: "http://192.168.1.10:8000",
            defaultApiOrigin: "http://127.0.0.1:8000",
            member: "jason",
            displayName: "Jason",
            aliases: ["杰森"],
            teamTokenSet: false,
            onboardingDismissed: false,
            needsOnboarding: false,
            deviceId: "dev-1",
            mcpEndpoint: "http://192.168.1.10:8000/mcp",
            mcpConfigSnippet: "{}",
          });
        }
        if (url === "/api/members") {
          return json({
            items: [
              {
                slug: "jason",
                display_name: "Jason",
                aliases: ["杰森"],
                active_requirement_count: 2,
                active_workspace_count: 1,
              },
              {
                slug: "alice",
                display_name: "Alice",
                aliases: ["爱丽丝"],
                active_requirement_count: 3,
                active_workspace_count: 2,
              },
            ],
          });
        }
        if (url === "/local/skills") {
          return json({
            items: [
              {
                id: "team-sync",
                name: "团队态势与碰撞简报",
                description: "聚合团队动态",
                mode: "isolated",
                longRunning: false,
                targetEntity: "none",
                tools: [],
                triggers: [],
                source: "builtin",
                promptTokens: 80,
              },
            ],
          });
        }
        if (url === "/local/settings") {
          return json({
            root: "/tmp/ws",
            git: "git",
            tools: {},
            ai: { baseUrl: "https://api.example.test", model: "gpt-4o", apiKeySet: true },
          });
        }
        if (url === "/local/agent/active-sessions" || url === "/local/mounts") {
          return json({ items: [] });
        }
        if (url.startsWith("/local/agent/context-meta")) {
          return json({
            model: "gpt-4o",
            context_limit: 128000,
            context_limit_source: "known_model",
            history_window_messages: 16,
            system_prompt: { tokens: 100, chars: 300, preview: "" },
            rules: { tokens: 100, chars: 300, count: 7, preview: "" },
            tools: { tokens: 100, count: 0, items: [] },
            mcp_tools: { tokens: 0, count: 0, items: [] },
            last_turn_usage: null,
          });
        }
        if (url === "/local/update/status") return json({ hasUpdate: false, checkState: "idle" });
        return json({ items: [], total: 0, page: 1, page_size: 100 });
      }),
    );

    const view = renderApp("/chat");

    // 欢迎页应显示「团队态势与碰撞雷达」，叠层菜单中显示身份芯片「Jason」与「团队」
    await waitFor(() => {
      expect(screen.getByText("团队态势与碰撞雷达")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "打开叠层菜单" }));
    expect(screen.getByText("Jason")).toBeTruthy();
    expect(screen.getByText("团队")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "收起叠层菜单" }));

    const input = screen.getByLabelText("对话输入框");
    fireEvent.change(input, { target: { value: "@爱丽丝", selectionStart: 4 } });

    const option = await screen.findByRole("option", { name: /Alice/ });
    expect(option.textContent).toContain("3 需求 · 2 工作台");
    fireEvent.mouseDown(option);

    await waitFor(() => {
      expect(screen.getByText("查看 TA 的需求与排期")).toBeTruthy();
      expect(screen.getByText("排查同仓碰撞与团队动态")).toBeTruthy();
    });
    view.unmount();
  });

  it("团队协作开关关闭时严格回归单机形态，设置页支持热开启与二次确认关闭", async () => {
    let teamEnabled = false;
    const savedPatches: Array<Record<string, unknown>> = [];
    const requestedUrls: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url === "/local/team" && (!init?.method || init.method === "GET")) {
          return json({
            enabled: teamEnabled,
            apiOrigin: "http://192.168.1.10:8000",
            effectiveApiOrigin: teamEnabled ? "http://192.168.1.10:8000" : "http://127.0.0.1:8000",
            defaultApiOrigin: "http://127.0.0.1:8000",
            member: "jason",
            displayName: "Jason",
            aliases: ["杰森"],
            teamTokenSet: false,
            onboardingDismissed: false,
            needsOnboarding: false,
            deviceId: "dev-standalone-1",
            mcpEndpoint: "http://127.0.0.1:8000/mcp",
            mcpConfigSnippet: "{}",
          });
        }
        if (url === "/local/team" && init?.method === "PATCH") {
          const patch = JSON.parse(String(init.body || "{}")) as Record<string, unknown>;
          savedPatches.push(patch);
          if (typeof patch.enabled === "boolean") {
            teamEnabled = patch.enabled;
          }
          return json({
            enabled: teamEnabled,
            apiOrigin: "http://192.168.1.10:8000",
            effectiveApiOrigin: teamEnabled ? "http://192.168.1.10:8000" : "http://127.0.0.1:8000",
            defaultApiOrigin: "http://127.0.0.1:8000",
            member: "jason",
            displayName: "Jason",
            aliases: ["杰森"],
            teamTokenSet: false,
            onboardingDismissed: false,
            needsOnboarding: false,
            deviceId: "dev-standalone-1",
            mcpEndpoint: "http://127.0.0.1:8000/mcp",
            mcpConfigSnippet: "{}",
            enabledChanged: true,
          });
        }
        if (url.startsWith("/api/requirements")) {
          return json({
            items: [
              {
                id: "r1",
                key: "#701",
                title: "Jason 需求",
                owner: "jason",
                content_md: "",
                cancelled_at: null,
                acceptance_items: [],
              },
              {
                id: "r2",
                key: "#702",
                title: "Alice 需求",
                owner: "alice",
                content_md: "",
                cancelled_at: null,
                acceptance_items: [],
              },
            ],
            total: 2,
            page: 1,
            page_size: 100,
          });
        }
        if (url === "/local/settings") {
          return json({
            root: "/tmp/ws",
            git: "git",
            tools: {},
            paths: { workspaces: "/tmp/ws", reports: "/tmp/r", skills: "/tmp/s" },
            aiProfiles: [],
            aiRouting: {},
            mcpServers: [],
            disabledTools: [],
            disabledSkills: [],
          });
        }
        if (url === "/api/notifications") return json([]);
        if (url === "/api/settings/version-numbering") {
          return json({
            enabled: true,
            baseline: "V1.9.12",
            start_version: "V1.9.12",
            latest: "",
            published_count: 0,
            items: [],
          });
        }
        if (url.startsWith("/local/agent/context-meta")) {
          return json({
            model: "",
            context_limit: 128000,
            context_limit_source: "default",
            history_window_messages: 16,
            system_prompt: { tokens: 100, chars: 300, preview: "" },
            rules: { tokens: 100, chars: 300, count: 6, preview: "" },
            tools: { tokens: 100, count: 0, items: [] },
            mcp_tools: { tokens: 0, count: 0, items: [] },
            last_turn_usage: null,
          });
        }
        if (url === "/local/update/status") return json({ hasUpdate: false, checkState: "idle" });
        return json({ items: [], total: 0, page: 1, page_size: 100 });
      }),
    );

    // 1. 单机模式打开 /chat：无自动 /config-user 弹窗、无协作收件箱、无成员芯片、无团队态势快捷卡
    const chatView = renderApp("/chat");
    await waitFor(() => {
      expect(screen.getByText("用对话驱动需求、工作台与发布排期")).toBeTruthy();
    });
    expect(screen.queryByText("协作收件箱")).toBeNull();
    expect(screen.queryByText("配置身份")).toBeNull();
    expect(screen.queryByText("团队态势与碰撞雷达")).toBeNull();
    expect(requestedUrls.some((u) => u.includes("/local/team/onboarding-bootstrap"))).toBe(false);
    chatView.unmount();

    // 2. 单机模式打开 /requirements：隐藏成员筛选条且不请求 /api/members，展示全部需求
    const reqView = renderApp("/requirements");
    await waitFor(() => {
      expect(screen.getByText("Jason 需求")).toBeTruthy();
      expect(screen.getByText("Alice 需求")).toBeTruthy();
    });
    expect(screen.queryByLabelText("按负责人筛选需求")).toBeNull();
    expect(requestedUrls.includes("/api/members")).toBe(false);
    reqView.unmount();

    // 3. 单机模式直达 /inbox：展示开启引导且不请求 /api/handoffs 或 /api/deploy-watches
    const inboxView = renderApp("/inbox");
    await waitFor(() => {
      expect(screen.getByText("团队协作模式未开启")).toBeTruthy();
    });
    expect(requestedUrls.some((u) => u.startsWith("/api/handoffs"))).toBe(false);
    expect(requestedUrls.some((u) => u.startsWith("/api/deploy-watches"))).toBe(false);
    inboxView.unmount();

    // 4. 设置页「团队与共享」：默认隐藏流水线联动与详细表单，拨动开关实时热开启，再关闭弹二次确认
    const settingsView = renderApp("/settings#settings-team");
    await waitFor(() => {
      expect(screen.getByRole("switch", { name: "开启团队协作模式" })).toBeTruthy();
    });
    expect(screen.queryByText("流水线联动")).toBeNull();
    expect(screen.queryByLabelText("共享服务端地址")).toBeNull();

    // 开启团队协作
    fireEvent.click(screen.getByRole("switch", { name: "开启团队协作模式" }));
    await waitFor(() => {
      expect(savedPatches.at(-1)).toEqual({ enabled: true });
      expect(screen.getByText("流水线联动")).toBeTruthy();
      expect(screen.getByLabelText("共享服务端地址")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "打开叠层菜单" }));
    expect(screen.getByText("协作收件箱")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "收起叠层菜单" }));

    // 关闭团队协作（已配置成员 jason 时先弹内联二次确认）
    fireEvent.click(screen.getByRole("switch", { name: "开启团队协作模式" }));
    await waitFor(() => {
      expect(screen.getByText(/关闭后将立即切回单机模式/)).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "确认切回单机模式" }));
    await waitFor(() => {
      expect(savedPatches.at(-1)).toEqual({ enabled: false });
      expect(screen.queryByText("流水线联动")).toBeNull();
    });
    fireEvent.click(screen.getByRole("button", { name: "打开叠层菜单" }));
    expect(screen.queryByText("协作收件箱")).toBeNull();
    settingsView.unmount();
  });
});
