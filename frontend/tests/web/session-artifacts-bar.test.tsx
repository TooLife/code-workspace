import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import type { ChatActionCard, ChatMessage } from "../../src/api/chat.ts";
import { AppShell } from "../../src/components/AppShell.tsx";
import { resetChatDraftStore, setLastActiveSession } from "../../src/lib/chat-draft-store.ts";
import { resetEntityDndStoreForTests } from "../../src/lib/entity-dnd.ts";
import { extractSessionArtifactEntities } from "../../src/lib/session-artifacts.ts";
import { resetThemeStoreForTests } from "../../src/lib/theme-store.ts";
import { ChatPage } from "../../src/pages/chat/ChatPage.tsx";

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeCard(partial: Omit<ChatActionCard, "created_at" | "updated_at">): ChatActionCard {
  return {
    ...partial,
    created_at: "2026-12-25T10:00:00Z",
    updated_at: "2026-12-25T10:00:00Z",
  };
}

function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="loc-probe">{loc.pathname}</div>;
}

describe("会话产物胶囊栏（仅对话页输入框上方展示有效需求/Workspace/版本）", () => {
  beforeEach(() => {
    resetChatDraftStore();
    resetEntityDndStoreForTests();
    resetThemeStoreForTests();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("extractSessionArtifactEntities 仅保留有效的需求/Workspace/版本，自动去重并剔除已取消、已归档与已删除实体", () => {
    const messages: Array<Pick<ChatMessage, "action_cards">> = [
      {
        action_cards: [
          makeCard({
            id: "c1",
            session_id: "s1",
            message_id: "m1",
            intent: "create_requirement",
            title: "创建需求 D-042",
            status: "succeeded",
            payload: { key: "D-042", title: "异常批次一键冻结" },
            preview: {},
            result: {
              id: "req-42",
              key: "D-042",
              title: "异常批次一键冻结",
              href: "/requirements/req-42",
            },
            error_message: "",
          }),
          makeCard({
            id: "c2",
            session_id: "s1",
            message_id: "m1",
            intent: "create_requirement",
            title: "创建需求 D-043",
            status: "succeeded",
            payload: { key: "D-043", title: "保留有效需求" },
            preview: {},
            result: {
              id: "req-43",
              key: "D-043",
              title: "保留有效需求",
              href: "/requirements/req-43",
            },
            error_message: "",
          }),
          makeCard({
            id: "c3",
            session_id: "s1",
            message_id: "m1",
            intent: "dispatch_workers",
            title: "配送库销比调研",
            status: "succeeded",
            payload: { workspace_id: "ws-39", workspace_slug: "requirement-d-039" },
            preview: {},
            result: {
              workspace_id: "ws-39",
              workspace_slug: "requirement-d-039",
              batch_id: "orch-1",
            },
            error_message: "",
          }),
          makeCard({
            id: "c4",
            session_id: "s1",
            message_id: "m1",
            intent: "create_repository",
            title: "登记仓库",
            status: "succeeded",
            payload: { alias: "ignored-repo" },
            preview: {},
            result: { id: "repo-1", alias: "ignored-repo" },
            error_message: "",
          }),
          makeCard({
            id: "c5",
            session_id: "s1",
            message_id: "m1",
            intent: "create_requirement",
            title: "待确认需求不应出现",
            status: "pending",
            payload: { key: "D-099", title: "未执行" },
            preview: {},
            result: {},
            error_message: "",
          }),
        ],
      },
      {
        action_cards: [
          makeCard({
            id: "c6",
            session_id: "s1",
            message_id: "m2",
            intent: "task_plan",
            title: "排期与归档计划",
            status: "succeeded",
            payload: {
              tasks: [
                {
                  id: "t1",
                  intent: "schedule_requirement",
                  title: "D-043 排入 2026-12-24",
                  status: "succeeded",
                  payload: {
                    requirement_id: "req-43",
                    requirement_key: "D-043",
                    requirement_title: "保留有效需求",
                    release_date: "2026-12-24",
                  },
                  preview: {},
                  result: {
                    id: "rel-24",
                    name: "V1.9.24",
                    release_date: "2026-12-24",
                    href: "/versions/rel-24",
                  },
                },
                {
                  id: "t2",
                  intent: "schedule_requirement",
                  title: "D-043 排入 2026-12-31",
                  status: "succeeded",
                  payload: {
                    requirement_id: "req-43",
                    requirement_key: "D-043",
                    requirement_title: "保留有效需求",
                    release_date: "2026-12-31",
                  },
                  preview: {},
                  result: {
                    id: "rel-31",
                    name: "V1.9.25",
                    release_date: "2026-12-31",
                    href: "/versions/rel-31",
                  },
                },
                {
                  id: "t3",
                  intent: "archive_release",
                  title: "归档版本 V1.9.24",
                  status: "succeeded",
                  payload: { release_id: "rel-24", release_name: "V1.9.24" },
                  preview: {},
                  result: { id: "rel-24", name: "V1.9.24" },
                },
              ],
            },
            preview: {},
            result: {},
            error_message: "",
          }),
          makeCard({
            id: "c7",
            session_id: "s1",
            message_id: "m2",
            intent: "delete_requirement",
            title: "取消需求 D-042",
            status: "succeeded",
            payload: { requirement_id: "req-42", requirement_key: "D-042", mode: "cancel" },
            preview: {},
            result: { id: "req-42", key: "D-042" },
            error_message: "",
          }),
          makeCard({
            id: "c8",
            session_id: "s1",
            message_id: "m2",
            intent: "create_workspace",
            title: "创建临时 Workspace",
            status: "succeeded",
            payload: { slug: "requirement-d-042", kind: "local" },
            preview: {},
            result: { id: "ws-42", slug: "requirement-d-042" },
            error_message: "",
          }),
          makeCard({
            id: "c9",
            session_id: "s1",
            message_id: "m2",
            intent: "delete_workspace",
            title: "删除临时 Workspace",
            status: "succeeded",
            payload: { workspace_id: "ws-42", delete_definition: true },
            preview: {},
            result: { id: "ws-42", definition_deleted: true },
            error_message: "",
          }),
        ],
      },
    ];

    const entities = extractSessionArtifactEntities(messages);
    expect(entities.map((e) => `${e.kind}:${e.id}`)).toEqual([
      "release:rel-31",
      "requirement:req-43",
      "workspace:ws-39",
    ]);
    expect(entities[0].href).toBe("/versions/rel-31");
    expect(entities[1].href).toBe("/requirements/req-43");
    expect(entities[2].href).toBe("/workspaces/ws-39");
  });

  test("对话页输入框正上方展示有效产物胶囊并支持跳转与一键 @引用；业务页不展示会话产物栏", async () => {
    const sessionDetail = {
      id: "sess-art-1",
      title: "配送库销比调研",
      messages: [
        {
          id: "m1",
          role: "user",
          content_md: "开始调研并排期",
          status: "completed",
          created_at: "2026-12-25T10:00:00Z",
          action_cards: [],
        },
        {
          id: "m2",
          role: "assistant",
          content_md: "已完成调研与排期。",
          status: "completed",
          created_at: "2026-12-25T10:01:00Z",
          action_cards: [
            {
              id: "c1",
              session_id: "sess-art-1",
              message_id: "m2",
              intent: "create_requirement",
              title: "创建需求 D-043",
              status: "succeeded",
              payload: { key: "D-043", title: "配送库销比预警" },
              preview: {},
              result: {
                id: "req-43",
                key: "D-043",
                title: "配送库销比预警",
                href: "/requirements/req-43",
              },
              error_message: "",
            },
            {
              id: "c2",
              session_id: "sess-art-1",
              message_id: "m2",
              intent: "dispatch_workers",
              title: "配送库销比调研",
              status: "succeeded",
              payload: { workspace_id: "ws-39", workspace_slug: "requirement-d-039" },
              preview: {},
              result: { workspace_id: "ws-39", workspace_slug: "requirement-d-039" },
              error_message: "",
            },
            {
              id: "c3",
              session_id: "sess-art-1",
              message_id: "m2",
              intent: "schedule_requirement",
              title: "排期至 2026-12-31",
              status: "succeeded",
              payload: {
                requirement_id: "req-43",
                requirement_key: "D-043",
                release_date: "2026-12-31",
              },
              preview: {},
              result: {
                id: "rel-31",
                name: "V1.9.25",
                release_date: "2026-12-31",
                href: "/versions/rel-31",
              },
              error_message: "",
            },
            {
              id: "c4",
              session_id: "sess-art-1",
              message_id: "m2",
              intent: "create_requirement",
              title: "创建临时需求 D-042",
              status: "succeeded",
              payload: { key: "D-042", title: "待取消需求" },
              preview: {},
              result: { id: "req-42", key: "D-042", title: "待取消需求" },
              error_message: "",
            },
            {
              id: "c5",
              session_id: "sess-art-1",
              message_id: "m2",
              intent: "delete_requirement",
              title: "取消需求 D-042",
              status: "succeeded",
              payload: { requirement_id: "req-42", mode: "cancel" },
              preview: {},
              result: { id: "req-42" },
              error_message: "",
            },
          ],
        },
      ],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const clean = String(url).split("?")[0];
        if (clean === "/api/chats/sess-art-1") return jsonResponse(sessionDetail);
        if (clean === "/api/chats") {
          return jsonResponse({ items: [{ id: "sess-art-1", title: "配送库销比调研" }] });
        }
        if (clean === "/local/settings") {
          return jsonResponse({
            root: "/tmp/cwm",
            ai: { baseUrl: "http://mock", model: "m", apiKeySet: true },
            tools: {},
            toolAvailability: {},
          });
        }
        if (clean === "/local/worker-agents/catalog") return jsonResponse({ agents: [] });
        if (clean === "/local/agent/active-sessions") return jsonResponse({ items: [] });
        if (clean === "/local/agent/skills") return jsonResponse({ items: [] });
        if (clean === "/local/agent/checkpoints") return jsonResponse({ items: [] });
        return jsonResponse({ items: [], total: 0, page: 1, page_size: 100 });
      }),
    );

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/chat/sess-art-1"]}>
          <Routes>
            <Route path="/chat/:id" element={<ChatPage />} />
            <Route path="/workspaces/:id" element={<LocationProbe />} />
            <Route path="/requirements/:id" element={<LocationProbe />} />
            <Route path="/versions/:id" element={<LocationProbe />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const bar = await screen.findByRole("navigation", { name: "本会话有效产物" });
    expect(within(bar).getByText(/V1\.9\.25|2026-12-31/)).toBeTruthy();
    expect(within(bar).getByText(/D-043/)).toBeTruthy();
    expect(within(bar).getByText(/requirement-d-039/)).toBeTruthy();
    expect(within(bar).queryByText(/D-042/)).toBeNull();

    // 点击 @ 快捷按钮一键带入输入框引用
    fireEvent.click(within(bar).getByRole("button", { name: /引用 requirement-d-039/ }));
    const textbox = screen.getByRole("textbox", { name: "对话输入框" }) as HTMLTextAreaElement;
    expect(textbox.value).toContain("@requirement-d-039");

    // 点击 Workspace 产物胶囊直接跳转到对应详情页
    fireEvent.click(within(bar).getByRole("button", { name: /打开 Workspace：requirement-d-039/ }));
    await waitFor(() => {
      expect(screen.getByTestId("loc-probe").textContent).toBe("/workspaces/ws-39");
    });

    unmount();

    // 验证非对话业务页（如工作台页）不展示「本会话有效产物」栏，保持现状不变
    setLastActiveSession({ id: "sess-art-1", title: "配送库销比调研" });
    const bizClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={bizClient}>
        <MemoryRouter initialEntries={["/workspaces"]}>
          <Routes>
            <Route
              path="/workspaces"
              element={
                <AppShell>
                  <div>工作台内容</div>
                </AppShell>
              }
            />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("工作台内容")).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "本会话有效产物" })).toBeNull();
  });
});
