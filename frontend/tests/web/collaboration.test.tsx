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
import type { ChatActionCard } from "../../src/api/chat.ts";
import { ChatActionCardView } from "../../src/pages/chat/ChatActionCard.tsx";
import { InboxPage } from "../../src/pages/inbox/InboxPage.tsx";
import { SettingsPage } from "../../src/pages/settings/SettingsPage.tsx";

function json(body: unknown) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    json: async () => body,
  };
}

function renderWithRouter(initialPath: string, element?: React.ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialPath]}>
        {element ?? (
          <Routes>
            <Route path="/inbox" element={<InboxPage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="/chat" element={<div>Chat Route</div>} />
          </Routes>
        )}
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("团队 Agent 协作收件箱、流水线设置与交付卡片", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("协作收件箱支持一键签收交付并注入 .cwm-handoff.md，同时支持部署追踪看板探测", async () => {
    let acceptCalled = false;
    let probeCalled = false;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/local/team") {
          return json({
            apiOrigin: "http://127.0.0.1:8001",
            effectiveApiOrigin: "http://127.0.0.1:8001",
            defaultApiOrigin: "http://127.0.0.1:8001",
            member: "alice",
            displayName: "Alice",
            aliases: ["爱丽丝"],
            teamTokenSet: false,
            deviceId: "dev-alice",
            mcpEndpoint: "http://127.0.0.1:8001/mcp",
            mcpConfigSnippet: "{}",
          });
        }
        if (url === "/local/settings") {
          return json({ root: "/tmp/ws", git: "git", tools: {} });
        }
        if (url === "/local/mounts") {
          return json({
            items: [{ workspaceId: "ws-alice", directory: "/tmp/ws/cw-alice", workspaceFile: "" }],
          });
        }
        if (url === "/api/handoffs/summary") {
          return json({
            member: "alice",
            inbox_pending: 1,
            inbox_waiting_deploy: 0,
            inbox_accepted: 0,
            outbox_active: 0,
          });
        }
        if (url.startsWith("/api/handoffs?")) {
          return json({
            items: [
              {
                id: "h-1",
                from_member: "jason",
                from_display_name: "Jason",
                to_member: "alice",
                to_display_name: "Alice",
                title: "订单导出 V2 接口已完成",
                summary_md: "新增 POST /api/v2/orders/export，已部署 test。",
                payload: {
                  repositories: [
                    {
                      alias: "order-service",
                      branch: "feat/export",
                      target_branch: "test",
                      commit_sha: "abc12345",
                      changed_files: ["app/export.py"],
                      api_contracts: ["POST /api/v2/orders/export"],
                    },
                  ],
                  wiki_links: [{ title: "导出 Wiki", url: "https://wiki.test/export" }],
                  checklist: [{ text: "前端联调导出按钮", done: false }],
                  downstream_prompt: "请接入导出接口",
                },
                requirement_id: null,
                requirement_key: "",
                requirement_title: "",
                source_workspace_id: null,
                source_workspace_slug: "",
                target_workspace_id: null,
                target_workspace_slug: "",
                release_id: null,
                deploy_watch_id: "w-1",
                deploy_watch: {
                  id: "w-1",
                  repo_alias: "order-service",
                  environment: "test",
                  commit_sha: "abc12345",
                  ci_status: "succeeded",
                  deploy_status: "synced",
                  overall_status: "succeeded",
                  ci_summary: "CI 通过",
                  deploy_summary: "ArgoCD 已同步",
                  ci_url: "",
                  deploy_url: "",
                },
                status: "pending",
                response_note: "",
                notified_at: null,
                accepted_at: null,
                completed_at: null,
                created_at: "2026-12-24T08:00:00Z",
                updated_at: "2026-12-24T08:00:00Z",
                notification_state: "sent",
                missing_im_handles: [],
              },
            ],
            total: 1,
            page: 1,
            page_size: 50,
          });
        }
        if (url === "/local/handoffs/h-1/accept-and-prepare" && init?.method === "POST") {
          acceptCalled = true;
          return json({
            handoff: { id: "h-1", status: "accepted", title: "订单导出 V2 接口已完成" },
            brief: {
              path: "/tmp/ws/cw-alice/.cwm-handoff.md",
              filename: ".cwm-handoff.md",
              markdown: "# handoff",
              launchPrompt: "read handoff",
              updatedAt: "2026-12-24T08:01:00Z",
            },
            mountedHere: true,
            chatPrefillPrompt: "请接入导出接口",
          });
        }
        if (url.startsWith("/api/pipelines/watches")) {
          return json({
            items: [
              {
                id: "w-live",
                owner: "jason",
                owner_display_name: "Jason",
                repository_id: "repo-1",
                repo_alias: "order-service",
                workspace_id: null,
                requirement_id: null,
                release_id: null,
                source_branch: "feat/export",
                target_branch: "test",
                environment: "test",
                commit_sha: "abc12345",
                watch_mode: "hybrid",
                ci_status: "running",
                ci_summary: "正在执行构建",
                ci_url: "",
                deploy_status: "pending",
                deploy_summary: "",
                deploy_url: "",
                overall_status: "watching",
                notify_members: ["jason"],
                last_checked_at: null,
                finished_at: null,
                created_at: "2026-12-24T08:00:00Z",
                updated_at: "2026-12-24T08:00:00Z",
                events: [],
              },
            ],
            total: 1,
            page: 1,
            page_size: 30,
          });
        }
        if (url === "/local/pipeline-watch/w-live/probe" && init?.method === "POST") {
          probeCalled = true;
          return json({
            id: "w-live",
            repo_alias: "order-service",
            ci_status: "succeeded",
            deploy_status: "syncing",
            overall_status: "watching",
          });
        }
        if (url.startsWith("/api/workspaces")) {
          return json({
            items: [
              {
                id: "ws-alice",
                slug: "alice-ws",
                owner: "alice",
                description: "Alice 联调工作台",
                kind: "local",
                local_state: "mounted",
                archived_at: null,
                repositories: [],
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

    renderWithRouter("/inbox");
    expect(await screen.findByText("订单导出 V2 接口已完成")).toBeTruthy();
    expect(screen.getByText("POST /api/v2/orders/export")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /交给我的 Agent 签收并接力/ }));
    await waitFor(() => expect(acceptCalled).toBe(true));
    expect(await screen.findByText(/\/tmp\/ws\/cw-alice\/\.cwm-handoff\.md/)).toBeTruthy();

    // Switch to CI/CD & ArgoCD watch tab and trigger immediate probe
    fireEvent.click(screen.getByRole("tab", { name: /CI\/CD 与部署追踪/ }));
    expect(await screen.findByText("order-service")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /立即探测/ }));
    await waitFor(() => expect(probeCalled).toBe(true));
  });

  it("设置页支持配置「团队协作与部署提醒」群机器人及「流水线联动」MCP/Webhook", async () => {
    let savedPipelinePatch: Record<string, unknown> | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/local/settings") {
          return json({ root: "/tmp/ws", git: "git", tools: {} });
        }
        if (url === "/local/team") {
          return json({
            apiOrigin: "http://127.0.0.1:8001",
            effectiveApiOrigin: "http://127.0.0.1:8001",
            defaultApiOrigin: "http://127.0.0.1:8001",
            member: "jason",
            displayName: "Jason",
            aliases: [],
            imHandles: { wecomUserId: "jason_wc", mobile: "", feishuOpenId: "" },
            teamTokenSet: false,
            deviceId: "dev-jason",
            mcpEndpoint: "http://127.0.0.1:8001/mcp",
            mcpConfigSnippet: "{}",
          });
        }
        if (url === "/local/pipeline-watch/config" && (!init?.method || init.method === "GET")) {
          return json({
            config: {
              ciMcpServerId: "",
              ciToolName: "",
              ciArgsTemplate: { project: "{{ci_project}}" },
              argoMcpServerId: "",
              argoToolName: "",
              argoArgsTemplate: { app: "{{argocd_app}}" },
              wikiMcpServerId: "",
              pollIntervalSec: 15,
              timeoutMinutes: 20,
              autoWatchOnMergeTest: false,
            },
            webhookUrls: {
              generic: "http://127.0.0.1:8001/webhooks/deploy/generic",
              gitlab: "http://127.0.0.1:8001/webhooks/deploy/gitlab",
              github: "http://127.0.0.1:8001/webhooks/deploy/github",
              argocd: "http://127.0.0.1:8001/webhooks/deploy/argocd",
            },
            activeWatches: [],
          });
        }
        if (url === "/local/pipeline-watch/config" && init?.method === "PATCH") {
          savedPipelinePatch = JSON.parse(String(init.body || "{}"));
          return json({
            config: savedPipelinePatch,
            webhookUrls: {
              generic: "http://127.0.0.1:8001/webhooks/deploy/generic",
              gitlab: "http://127.0.0.1:8001/webhooks/deploy/gitlab",
              github: "http://127.0.0.1:8001/webhooks/deploy/github",
              argocd: "http://127.0.0.1:8001/webhooks/deploy/argocd",
            },
            activeWatches: [],
          });
        }
        if (url === "/api/notifications") return json([]);
        if (url === "/local/mcp/servers") {
          return json({
            items: [{ id: "ci-mcp", name: "公司 CI MCP", enabled: true, transport: "http" }],
          });
        }
        if (url === "/api/settings/version-numbering") {
          return json({
            enabled: true,
            baseline: "V1.0.0",
            start_version: "V1.0.0",
            latest: "",
            published_count: 0,
            items: [],
          });
        }
        return json({ items: [], total: 0, page: 1, page_size: 100 });
      }),
    );

    renderWithRouter("/settings#settings-notifications");
    expect(await screen.findByText("团队协作与部署提醒")).toBeTruthy();

    // Switch to 流水线联动
    fireEvent.click(screen.getByRole("button", { name: /流水线联动/ }));
    expect(await screen.findByText("http://127.0.0.1:8001/webhooks/deploy/generic")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("CI/CD 构建查询工具名"), {
      target: { value: "get_pipeline_status" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存流水线配置" }));
    await waitFor(() => expect(savedPipelinePatch?.ciToolName).toBe("get_pipeline_status"));
  });

  it("Chat 确认卡片支持渲染与执行 create_handoff 交付单", async () => {
    let executedPayload: Record<string, unknown> | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith("/api/members")) {
          return json({
            items: [{ slug: "alice", display_name: "Alice", aliases: [] }],
          });
        }
        return json({ items: [], total: 0, page: 1, page_size: 100 });
      }),
    );

    const card: ChatActionCard = {
      id: "card-h1",
      session_id: "s-1",
      message_id: "m-1",
      intent: "create_handoff",
      title: "向 Alice 交付：订单导出 V2",
      status: "pending",
      payload: {
        to_member: "alice",
        title: "订单导出 V2",
        summary_md: "接口已完成",
        notify_group: true,
        payload: { repositories: [], wiki_links: [], checklist: [], downstream_prompt: "请联调" },
      },
      preview: {
        members: [{ slug: "alice", display_name: "Alice" }],
      },
      result: {},
      error_message: "",
      created_at: "2026-12-24T08:00:00Z",
      updated_at: "2026-12-24T08:00:00Z",
    };

    renderWithRouter(
      "/chat",
      <ChatActionCardView
        card={card}
        localExecution={{
          onExecute: (payload) => {
            executedPayload = payload;
          },
        }}
      />,
    );

    expect(screen.getByDisplayValue("订单导出 V2")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "确认发送交付单" }));
    await waitFor(() => expect(executedPayload?.to_member).toBe("alice"));
  });
});
