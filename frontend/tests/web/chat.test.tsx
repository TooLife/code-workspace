import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { AppShell } from "../../src/components/AppShell.tsx";
import { ensureChatTab, resetChatDraftStore } from "../../src/lib/chat-draft-store.ts";
import { ChatPage } from "../../src/pages/chat/ChatPage.tsx";
import { ChatStepTimeline } from "../../src/pages/chat/ChatStepTimeline.tsx";

beforeEach(() => {
  resetChatDraftStore();
});

function json(body: unknown) {
  return {
    ok: true,
    status: 200,
    headers: { get: (): string => "application/json" },
    json: async () => body,
  };
}

test("Chat 页面支持 @ 引用实体、流式步骤渲染与确认执行动作卡片", async () => {
  let cardStatus: "pending" | "succeeded" = "pending";
  let executedPayload: Record<string, unknown> | null = null;
  const sessionMessages: Array<Record<string, unknown>> = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const target = String(url);
      if (target === "/local/settings") {
        return json({
          root: "/tmp/work",
          ai: { baseUrl: "https://llm.test", model: "glm-5.3-flash", apiKeySet: true },
        });
      }
      if (target.startsWith("/api/repositories")) {
        return json({
          items: [
            {
              id: "repo-1",
              alias: "orders-ms",
              remote_url: "git@host:team/orders.git",
              commit_compare_branch: "production",
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (target === "/api/chats" && init?.method === "POST") {
        return json({
          id: "chat-new",
          title: "新对话",
          pinned: false,
          last_message_at: null,
          created_at: "2026-12-09T06:00:00Z",
          updated_at: "2026-12-09T06:00:00Z",
        });
      }
      if (target === "/api/chats/chat-new") {
        return json({
          id: "chat-new",
          title: "新建订单限流需求",
          pinned: false,
          last_message_at: "2026-12-09T06:01:00Z",
          created_at: "2026-12-09T06:00:00Z",
          updated_at: "2026-12-09T06:01:00Z",
          messages: sessionMessages.map((msg) => ({
            ...msg,
            action_cards: ((msg.action_cards as Array<Record<string, unknown>>) || []).map(
              (card) => ({
                ...card,
                status: cardStatus,
                result:
                  cardStatus === "succeeded"
                    ? { id: "req-99", href: "/requirements/req-99", label: "查看需求 #42001" }
                    : {},
              }),
            ),
          })),
        });
      }
      if (target === "/local/agent/sessions/chat-new/turns" && init?.method === "POST") {
        const sent = JSON.parse(String(init.body || "{}")) as {
          content: string;
          mentions: Array<{ type: string; id: string; label: string }>;
        };
        sessionMessages.push({
          id: "m-1",
          session_id: "chat-new",
          seq: 1,
          role: "user",
          content_md: sent.content,
          mentions: sent.mentions,
          steps: [],
          status: "completed",
          error_message: "",
          action_cards: [],
          created_at: "2026-12-09T06:01:00Z",
          updated_at: "2026-12-09T06:01:00Z",
        });
        const assistantMsg = {
          id: "m-2",
          session_id: "chat-new",
          seq: 2,
          role: "assistant",
          content_md: "已整理好创建需求提案，请确认后执行。",
          mentions: [],
          steps: [
            {
              id: "step-1",
              kind: "tool",
              title: "整理创建需求提案",
              subtitle: "Intent · Requirement",
              duration_ms: 1200,
              status: "completed",
              summary: "已生成创建需求 #42001 确认卡片",
              detail: '{"key":"#42001"}',
            },
          ],
          status: "completed",
          error_message: "",
          action_cards: [
            {
              id: "card-1",
              session_id: "chat-new",
              message_id: "m-2",
              intent: "create_requirement",
              title: "创建需求 #42001",
              status: "pending",
              payload: {
                key: "#42001",
                title: "订单限流",
                content_md: "",
                acceptance_items: ["支持配置阈值"],
                repositories: [
                  {
                    repository_id: "repo-1",
                    alias: "orders-ms",
                    branch: "feat/limit",
                    mode: "worktree",
                  },
                ],
              },
              preview: {},
              result: {},
              error_message: "",
              created_at: "2026-12-09T06:01:00Z",
              updated_at: "2026-12-09T06:01:00Z",
            },
          ],
          created_at: "2026-12-09T06:01:00Z",
          updated_at: "2026-12-09T06:01:00Z",
        };
        sessionMessages.push(assistantMsg);
        const sse = [
          `event: step_start\ndata: ${JSON.stringify({ type: "step_start", step: assistantMsg.steps[0] })}\n\n`,
          `event: text_delta\ndata: ${JSON.stringify({ type: "text_delta", delta: assistantMsg.content_md })}\n\n`,
          `event: persisted\ndata: ${JSON.stringify({ message: assistantMsg, title: "新建订单限流需求" })}\n\n`,
        ].join("");
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(sse));
            controller.close();
          },
        });
        return {
          ok: true,
          status: 200,
          headers: { get: (): string => "text/event-stream" },
          body: stream,
        };
      }
      if (target === "/local/agent/actions/card-1/execute" && init?.method === "POST") {
        executedPayload = (
          JSON.parse(String(init.body || "{}")) as { payload: Record<string, unknown> }
        ).payload;
        cardStatus = "succeeded";
        return json({
          id: "card-1",
          session_id: "chat-new",
          message_id: "m-2",
          intent: "create_requirement",
          title: "创建需求 #42001",
          status: "succeeded",
          payload: executedPayload,
          preview: {},
          result: { id: "req-99", href: "/requirements/req-99", label: "查看需求 #42001" },
          error_message: "",
          created_at: "2026-12-09T06:01:00Z",
          updated_at: "2026-12-09T06:02:00Z",
        });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/chat"]}>
        <Routes>
          <Route path="/chat" element={<ChatPage />} />
          <Route path="/chat/:id" element={<ChatPage />} />
          <Route path="/requirements/:id" element={<div>需求详情页</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  expect(await screen.findByText("用对话驱动需求、工作台与发布排期")).toBeTruthy();

  // 测试 @ 引用实体
  const input = screen.getByLabelText("对话输入框");
  fireEvent.change(input, { target: { value: "帮我基于 @ord", selectionStart: 9 } });
  const option = await screen.findByRole("option", { name: /orders-ms/ });
  fireEvent.mouseDown(option);
  fireEvent.change(input, { target: { value: "帮我基于 @orders-ms 创建需求 #42001 订单限流" } });
  fireEvent.click(screen.getByRole("button", { name: "发送消息" }));

  // 验证对话完成后思考/执行过程自动折叠，点击后可查看步骤详情，且确认动作卡片直接可见
  const traceBtn = await screen.findByRole("button", { name: /调用了 1 次工具/ });
  expect(traceBtn.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByText("整理创建需求提案")).toBeNull();
  expect(await screen.findByText("创建需求 #42001")).toBeTruthy();
  fireEvent.click(traceBtn);
  expect(await screen.findByText("整理创建需求提案")).toBeTruthy();
  expect(screen.getByText("for 1.2s")).toBeTruthy();

  // 编辑标题后点击确认执行
  fireEvent.change(screen.getByDisplayValue("订单限流"), { target: { value: "订单限流优化" } });
  fireEvent.click(screen.getByRole("button", { name: "确认执行" }));

  await waitFor(() => {
    expect(executedPayload?.title).toBe("订单限流优化");
  });
  expect(await screen.findByRole("link", { name: /查看需求 #42001/ })).toBeTruthy();
  vi.unstubAllGlobals();
});

test("删除需求与删除 Workspace 确认卡片支持模式切换与本地变更二次确认", async () => {
  const executedPayloads: Array<{ cardId: string; payload: Record<string, unknown> }> = [];
  let wsCard: Record<string, unknown> = {
    id: "card-del-ws",
    session_id: "chat-del",
    message_id: "m-2",
    intent: "delete_workspace",
    title: "移除 Workspace 本机副本：ws-demo",
    status: "pending",
    payload: {
      workspace_id: "ws-1",
      slug: "ws-demo",
      remove_local: true,
      delete_definition: false,
      discard_changes: false,
    },
    preview: {
      slug: "ws-demo",
      description: "测试工作区",
      kind: "local",
      mounted_here: true,
      local_path: "/tmp/work/cw-ws-demo",
      repository_aliases: ["orders-ms"],
      requires_confirmation: false,
      warnings: [],
    },
    result: {},
    error_message: "",
    created_at: "2026-12-09T08:00:00Z",
    updated_at: "2026-12-09T08:00:00Z",
  };
  let reqCard: Record<string, unknown> = {
    id: "card-del-req",
    session_id: "chat-del",
    message_id: "m-2",
    intent: "delete_requirement",
    title: "取消需求 #51001",
    status: "pending",
    payload: {
      requirement_id: "req-1",
      requirement_key: "#51001",
      requirement_title: "测试待删需求",
      mode: "cancel",
    },
    preview: {
      requirement_key: "#51001",
      requirement_title: "测试待删需求",
      already_cancelled: false,
      linked_releases: [{ id: "rel-1", name: "V1.9.25", release_date: "2026-12-17" }],
      linked_workspaces: [],
    },
    result: {},
    error_message: "",
    created_at: "2026-12-09T08:00:00Z",
    updated_at: "2026-12-09T08:00:00Z",
  };

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const target = String(url);
      if (target === "/local/settings") {
        return json({
          root: "/tmp/work",
          ai: { baseUrl: "https://llm.test", model: "glm-5.3-flash", apiKeySet: true },
        });
      }
      if (target === "/api/chats/chat-del") {
        return json({
          id: "chat-del",
          title: "删除测试",
          pinned: false,
          last_message_at: "2026-12-09T08:00:00Z",
          created_at: "2026-12-09T08:00:00Z",
          updated_at: "2026-12-09T08:00:00Z",
          messages: [
            {
              id: "m-2",
              session_id: "chat-del",
              seq: 1,
              role: "assistant",
              content_md: "已生成删除确认卡片。",
              mentions: [],
              steps: [],
              status: "completed",
              error_message: "",
              action_cards: [reqCard, wsCard],
              created_at: "2026-12-09T08:00:00Z",
              updated_at: "2026-12-09T08:00:00Z",
            },
          ],
        });
      }
      if (target === "/local/agent/actions/card-del-req/execute" && init?.method === "POST") {
        const body = JSON.parse(String(init.body || "{}")) as { payload: Record<string, unknown> };
        executedPayloads.push({ cardId: "card-del-req", payload: body.payload });
        reqCard = {
          ...reqCard,
          status: "succeeded",
          title: "彻底删除需求 #51001",
          payload: body.payload,
          result: { href: "/requirements", label: "返回需求列表" },
          updated_at: "2026-12-09T08:01:00Z",
        };
        return json(reqCard);
      }
      if (target === "/local/agent/actions/card-del-ws/execute" && init?.method === "POST") {
        const body = JSON.parse(String(init.body || "{}")) as { payload: Record<string, unknown> };
        executedPayloads.push({ cardId: "card-del-ws", payload: body.payload });
        if (!body.payload.discard_changes) {
          wsCard = {
            ...wsCard,
            status: "pending",
            payload: { ...body.payload, discard_changes: false },
            preview: {
              ...(wsCard.preview as Record<string, unknown>),
              requires_confirmation: true,
              warnings: ["orders-ms 存在未提交改动，继续删除将丢弃本地内容。"],
            },
            error_message: "检测到本地改动，请确认后再删除。",
            updated_at: "2026-12-09T08:02:00Z",
          };
          return json(wsCard);
        }
        wsCard = {
          ...wsCard,
          status: "succeeded",
          title: "删除 Workspace 及本机副本：ws-demo",
          payload: body.payload,
          preview: {
            ...(wsCard.preview as Record<string, unknown>),
            requires_confirmation: false,
            warnings: [],
          },
          result: { href: "/workspaces", label: "返回工作台" },
          error_message: "",
          updated_at: "2026-12-09T08:03:00Z",
        };
        return json(wsCard);
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/chat/chat-del"]}>
        <Routes>
          <Route path="/chat/:id" element={<ChatPage />} />
          <Route path="/requirements" element={<div>需求列表</div>} />
          <Route path="/workspaces" element={<div>工作台</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  // 1. 删除需求卡片默认「取消需求」，切换到「彻底删除」后点击确认
  expect(await screen.findByRole("button", { name: "确认取消需求" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "彻底删除（不可恢复）" }));
  fireEvent.click(screen.getByRole("button", { name: "确认彻底删除" }));
  await waitFor(() => {
    expect(
      executedPayloads.some((p) => p.cardId === "card-del-req" && p.payload.mode === "permanent"),
    ).toBe(true);
  });

  // 2. 删除 Workspace 卡片勾选同步删除定义，首次点击命中本地变更风险警告
  fireEvent.click(screen.getByLabelText("同步删除 Workspace 定义记录（不可恢复）"));
  fireEvent.click(screen.getByRole("button", { name: "确认删除副本及定义" }));
  expect(await screen.findByText(/orders-ms 存在未提交改动/)).toBeTruthy();

  // 未勾选二次确认前按钮必须禁用
  const forceBtn = screen.getByRole("button", { name: "确认丢弃改动并删除" }) as HTMLButtonElement;
  expect(forceBtn.disabled).toBe(true);

  fireEvent.click(screen.getByLabelText("我已了解风险，确认丢弃本地未提交/未推送改动并继续删除"));
  expect(forceBtn.disabled).toBe(false);
  fireEvent.click(forceBtn);

  await waitFor(() => {
    expect(
      executedPayloads.some(
        (p) =>
          p.cardId === "card-del-ws" &&
          p.payload.delete_definition === true &&
          p.payload.discard_changes === true,
      ),
    ).toBe(true);
  });
  expect(await screen.findByRole("link", { name: /返回工作台/ })).toBeTruthy();
  vi.unstubAllGlobals();
});

test("思考过程、Tools 调用与 MCP 调用分区呈现，Markdown 表格与代码块正确渲染", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const target = String(url);
      if (target === "/local/settings") {
        return json({
          root: "/tmp/work",
          ai: { baseUrl: "https://llm.test", model: "glm-5.3-flash", apiKeySet: true },
        });
      }
      if (target === "/api/chats/chat-md") {
        return json({
          id: "chat-md",
          title: "富文本与步骤展示",
          pinned: false,
          last_message_at: "2026-12-09T09:00:00Z",
          created_at: "2026-12-09T09:00:00Z",
          updated_at: "2026-12-09T09:00:00Z",
          messages: [
            {
              id: "m-1",
              session_id: "chat-md",
              seq: 1,
              role: "assistant",
              content_md: [
                "## 发布核对结果",
                "",
                "> 共命中 `2` 条需求，已核对表结构。",
                "",
                "| 编号 | 标题 | 状态 |",
                "| --- | --- | --- |",
                "| #34416 | 商品映射关系维护优化 | 本地 |",
                "",
                "```sql",
                "SELECT id, code",
                "FROM bas_goods",
                "WHERE deleted = 0;",
                "```",
              ].join("\n"),
              mentions: [],
              steps: [
                {
                  id: "st-think",
                  kind: "thinking",
                  title: "意图分析与规划",
                  subtitle: "glm-5.3-flash",
                  duration_ms: 4000,
                  status: "completed",
                  summary: "先检索发布需求，再调用 MCP 核对字段",
                  detail: "完整思考内容：确认 2026-12-10 对应的版本排期与库表字段。",
                },
                {
                  id: "st-tool",
                  kind: "tool",
                  title: "查询需求列表",
                  subtitle: "Requirements",
                  tool_name: "search_requirements",
                  duration_ms: 35,
                  status: "completed",
                  summary: "按 发布日期 2026-12-10 检索到 10 条需求",
                  detail: JSON.stringify({
                    args: { release_date: "2026-12-10" },
                    result: { total: 10 },
                  }),
                },
                {
                  id: "st-mcp",
                  kind: "mcp",
                  title: "查询表结构",
                  subtitle: "erp-mysql-test",
                  server_name: "erp-mysql-test",
                  tool_name: "get_schema_info",
                  duration_ms: 180,
                  status: "completed",
                  summary: "读取 bas_goods 表结构成功",
                  detail: JSON.stringify({
                    args: { table: "bas_goods" },
                    result: { columns: ["id", "code"] },
                  }),
                },
              ],
              status: "completed",
              error_message: "",
              action_cards: [],
              created_at: "2026-12-09T09:00:00Z",
              updated_at: "2026-12-09T09:00:00Z",
            },
          ],
        });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/chat/chat-md"]}>
        <Routes>
          <Route path="/chat/:id" element={<ChatPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  // 1. Beautiful UI 风格可折叠思考总览：已完成消息默认折叠，点击展开后区分三态标签
  const trigger = await screen.findByRole("button", { name: /思考了 4\.0 秒/ });
  expect(trigger.textContent).toContain("1 次工具调用");
  expect(trigger.textContent).toContain("1 次 MCP 调用");
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByText("查询需求列表")).toBeNull();

  // 手动展开后可查看思考 / Tool / MCP 详情
  fireEvent.click(trigger);
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByText("思考")).toBeTruthy();
  expect(screen.getByText("Tool")).toBeTruthy();
  expect(screen.getByText("MCP")).toBeTruthy();
  expect(screen.getByText("search_requirements(release_date=2026-12-10)")).toBeTruthy();
  expect(screen.getByText("erp-mysql-test / get_schema_info")).toBeTruthy();

  // 展开思考与 MCP 详情
  fireEvent.click(screen.getByRole("button", { name: /意图分析与规划/ }));
  expect(await screen.findByText(/完整思考内容/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /查询表结构/ }));
  expect(await screen.findByText("MCP 请求参数")).toBeTruthy();
  expect(screen.getByText("MCP 返回结果")).toBeTruthy();

  // 再次折叠与重新展开总览
  fireEvent.click(trigger);
  expect(screen.queryByText("查询需求列表")).toBeNull();
  fireEvent.click(trigger);
  expect(await screen.findByText("查询需求列表")).toBeTruthy();

  // 2. Markdown 表格容器、代码块顶栏/行号/复制按钮、引用块与整条复制
  expect(document.querySelector(".chat-md-table-wrap table")).toBeTruthy();
  expect(screen.getByText("商品映射关系维护优化")).toBeTruthy();
  expect(document.querySelector(".chat-md-codeblock")).toBeTruthy();
  expect(screen.getByText("sql")).toBeTruthy();
  expect(screen.getByRole("button", { name: "复制代码" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "复制回复内容" })).toBeTruthy();
  vi.unstubAllGlobals();
});

test("ChatStepTimeline 流式思考时展开，对话完成后自动折叠且支持手动再展开", () => {
  const runningSteps = [
    {
      id: "step-think-1",
      kind: "thinking" as const,
      title: "梳理思路",
      subtitle: "",
      duration_ms: 1200,
      status: "running" as const,
      summary: "正在分析上下文",
      detail: "完整思考内容",
    },
  ];
  const completedSteps = [
    {
      ...runningSteps[0],
      status: "completed" as const,
    },
  ];

  const { rerender } = render(<ChatStepTimeline steps={runningSteps} streaming={true} />);
  const runningTrigger = screen.getByRole("button", { name: /正在思考/ });
  expect(runningTrigger.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByText("梳理思路")).toBeTruthy();

  // 对话完成：streaming 转为 false 且步骤均为 completed -> 自动折叠
  rerender(<ChatStepTimeline steps={completedSteps} streaming={false} />);
  const doneTrigger = screen.getByRole("button", { name: /思考了 1\.2 秒/ });
  expect(doneTrigger.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByText("梳理思路")).toBeNull();

  // 用户手动点击仍可展开查看
  fireEvent.click(doneTrigger);
  expect(doneTrigger.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByText("梳理思路")).toBeTruthy();
});

test("Chat 输入框随内容自动弹高、超限启用滚动并保持滚动位置，且支持 Context Usage 与 View Report", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const target = String(url);
      if (target === "/local/settings") {
        return json({
          root: "/tmp/work",
          ai: { baseUrl: "https://llm.test", model: "glm-5.3-flash", apiKeySet: true },
        });
      }
      if (target.startsWith("/local/agent/context-meta")) {
        return json({
          model: "glm-5.3-flash",
          context_limit: 200000,
          context_limit_source: "known_model",
          history_window_messages: 16,
          system_prompt: {
            tokens: 180,
            chars: 260,
            preview: "你是 Code Workspace 的 AI Agent 研发协作助手",
          },
          rules: {
            tokens: 420,
            chars: 640,
            count: 5,
            preview: "核心准则：\n1. 始终使用简洁、清晰的简体中文回复",
          },
          tools: {
            tokens: 2400,
            count: 2,
            items: [
              {
                name: "search_requirements",
                label: "查询需求列表",
                category: "Requirements",
                kind: "tool",
                tokens: 1400,
                chars: 5100,
              },
              {
                name: "list_releases",
                label: "查询发布版本排期",
                category: "Releases",
                kind: "tool",
                tokens: 1000,
                chars: 3600,
              },
            ],
          },
          mcp_tools: { tokens: 0, count: 0, items: [] },
          last_turn_usage: {
            last_prompt_tokens: 4850,
            total_prompt_tokens: 8900,
            total_completion_tokens: 620,
            rounds: 2,
            recorded_at: "2026-12-09T14:00:00Z",
          },
        });
      }
      if (target === "/api/chats/chat-ctx") {
        return json({
          id: "chat-ctx",
          title: "上下文占用测试",
          pinned: false,
          last_message_at: "2026-12-09T14:00:00Z",
          created_at: "2026-12-09T14:00:00Z",
          updated_at: "2026-12-09T14:00:00Z",
          messages: [
            {
              id: "m-u1",
              session_id: "chat-ctx",
              seq: 1,
              role: "user",
              content_md: "查询 rocketmq 消息重新投递之后为什么没有消费",
              mentions: [{ type: "repository", id: "repo-1", label: "supply-goods-ms" }],
              steps: [],
              status: "completed",
              error_message: "",
              action_cards: [],
              created_at: "2026-12-09T14:00:00Z",
              updated_at: "2026-12-09T14:00:00Z",
            },
            {
              id: "m-a1",
              session_id: "chat-ctx",
              seq: 2,
              role: "assistant",
              content_md: "已定位消费组与重试队列状态，详见下方排查结果。",
              mentions: [],
              steps: [
                {
                  id: "s-1",
                  kind: "tool",
                  title: "查询仓库列表",
                  subtitle: "Repositories",
                  tool_name: "list_repositories",
                  duration_ms: 42,
                  status: "completed",
                  summary: "找到 supply-goods-ms",
                  detail: '{"items":[{"alias":"supply-goods-ms"}]}',
                },
              ],
              status: "completed",
              error_message: "",
              action_cards: [],
              created_at: "2026-12-09T14:00:01Z",
              updated_at: "2026-12-09T14:00:01Z",
            },
          ],
        });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/chat/chat-ctx"]}>
        <Routes>
          <Route path="/chat/:id" element={<ChatPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  // 1. 验证输入框自动弹高与超限滚动
  const input = (await screen.findByLabelText("对话输入框")) as HTMLTextAreaElement;
  let mockScrollHeight = 48;
  Object.defineProperty(input, "scrollHeight", {
    configurable: true,
    get: () => mockScrollHeight,
  });
  Object.defineProperty(input, "clientHeight", {
    configurable: true,
    get: () => 240,
  });

  mockScrollHeight = 136;
  fireEvent.change(input, { target: { value: "第一行\n第二行\n第三行\n第四行\n第五行" } });
  expect(input.style.height).toBe("136px");
  expect(input.style.overflowY).toBe("hidden");

  mockScrollHeight = 420;
  input.scrollTop = 95;
  fireEvent.change(input, {
    target: { value: Array.from({ length: 18 }, (_, i) => `第 ${i + 1} 行日志内容`).join("\n") },
  });
  expect(input.style.height).toBe("240px");
  expect(input.style.overflowY).toBe("auto");
  expect(input.scrollTop).toBe(95);

  mockScrollHeight = 48;
  fireEvent.change(input, { target: { value: "" } });
  expect(input.style.height).toBe("48px");
  expect(input.style.overflowY).toBe("hidden");

  // 2. 验证 Context Usage 卡片展开、收起与 View Report 报告弹窗
  const ctxTrigger = await screen.findByRole("button", { name: "上下文用量" });
  fireEvent.click(ctxTrigger);

  expect(await screen.findByText("Context Usage")).toBeTruthy();
  expect(screen.getByText(/\/ 200K Tokens/)).toBeTruthy();
  expect(screen.getByText("System prompt")).toBeTruthy();
  expect(screen.getByText("Tool definitions")).toBeTruthy();
  expect(screen.getByText("Rules")).toBeTruthy();
  expect(screen.getByText("Conversation")).toBeTruthy();
  expect(screen.getByText(/最近一轮网关实测输入 4\.9K Tokens/)).toBeTruthy();

  // 打开 View Report 弹窗并切换页签与复制报告
  const copied: string[] = [];
  Object.assign(navigator, {
    clipboard: {
      writeText: async (text: string) => {
        copied.push(text);
      },
    },
  });
  fireEvent.click(screen.getByRole("button", { name: "View Report" }));
  const reportDialog = await screen.findByRole("dialog", { name: "Context Usage Report" });
  expect(within(reportDialog).getByText("glm-5.3-flash")).toBeTruthy();

  fireEvent.click(within(reportDialog).getByRole("tab", { name: /对话消息/ }));
  expect(
    await within(reportDialog).findByText(/查询 rocketmq 消息重新投递之后为什么没有消费/),
  ).toBeTruthy();

  fireEvent.click(within(reportDialog).getByRole("tab", { name: /系统、Skills 与工具/ }));
  expect(await within(reportDialog).findByText("search_requirements")).toBeTruthy();

  fireEvent.click(within(reportDialog).getByRole("button", { name: "复制报告" }));
  await waitFor(() => expect(copied[0]).toContain("# Context Usage Report"));

  fireEvent.click(within(reportDialog).getByRole("button", { name: "关闭报告" }));
  expect(screen.queryByRole("dialog", { name: "Context Usage Report" })).toBeNull();

  // 收起 Context Usage 卡片
  fireEvent.click(screen.getByRole("button", { name: "收起上下文用量" }));
  expect(screen.queryByRole("region", { name: "Context Usage" })).toBeNull();

  // 重新展开后，点击浮层内部不关闭，点击外部区域关闭
  fireEvent.click(ctxTrigger);
  const card = await screen.findByRole("region", { name: "Context Usage" });
  fireEvent.mouseDown(card);
  expect(screen.queryByRole("region", { name: "Context Usage" })).toBeTruthy();

  fireEvent.mouseDown(input);
  expect(screen.queryByRole("region", { name: "Context Usage" })).toBeNull();
  vi.unstubAllGlobals();
});

test("Chat 输入框支持 / 触发应用内 Skills 菜单、挂载 Skill 芯片、直调发送并在 Context Usage 展示 Skills", async () => {
  const sentBodies: Array<Record<string, unknown>> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const target = String(url);
      if (target === "/local/settings") {
        return json({
          root: "/tmp/work",
          ai: { baseUrl: "https://llm.test", model: "glm-5.3-flash", apiKeySet: true },
        });
      }
      if (target === "/local/skills") {
        return json({
          items: [
            {
              id: "staging-review",
              name: "Staging 内容审查",
              description: "比对版本内各仓库分支是否进入 staging，识别脚本变更。",
              mode: "isolated",
              longRunning: true,
              targetEntity: "release",
              tools: ["compare_staging"],
              triggers: ["审查版本 staging"],
              source: "builtin",
              promptTokens: 320,
            },
            {
              id: "push-plan",
              name: "起草版本推送计划",
              description: "汇总版本需求正文与仓库分支，抽取 wiki、SQL 与配置项。",
              mode: "isolated",
              longRunning: false,
              targetEntity: "release",
              tools: [],
              triggers: ["生成推送计划"],
              source: "builtin",
              promptTokens: 160,
            },
          ],
        });
      }
      if (target.startsWith("/local/agent/context-meta")) {
        return json({
          model: "glm-5.3-flash",
          context_limit: 200000,
          context_limit_source: "known_model",
          history_window_messages: 16,
          system_prompt: { tokens: 71, chars: 140, preview: "sys" },
          rules: { tokens: 522, chars: 880, count: 5, preview: "rules" },
          skills: {
            tokens: 145,
            index_tokens: 145,
            active_tokens: 0,
            count: 2,
            items: [
              {
                id: "staging-review",
                name: "Staging 内容审查",
                description: "比对分支",
                mode: "isolated",
                long_running: true,
                target_entity: "release",
                source: "builtin",
                tokens: 320,
                active: false,
              },
              {
                id: "push-plan",
                name: "起草版本推送计划",
                description: "起草推送计划",
                mode: "isolated",
                long_running: false,
                target_entity: "release",
                source: "builtin",
                tokens: 160,
                active: true,
              },
            ],
          },
          tools: { tokens: 2400, count: 12, items: [] },
          mcp_tools: { tokens: 0, count: 0, items: [] },
          last_turn_usage: null,
        });
      }
      if (target.startsWith("/api/releases")) {
        return json({
          items: [{ id: "rel-24", name: "V1.9.24", release_date: "2026-12-10", archived_at: null }],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (target === "/api/chats" && init?.method === "POST") {
        return json({
          id: "chat-sk",
          title: "新对话",
          pinned: false,
          last_message_at: null,
          created_at: "2026-12-09T15:00:00Z",
          updated_at: "2026-12-09T15:00:00Z",
        });
      }
      if (target === "/api/chats/chat-sk") {
        return json({
          id: "chat-sk",
          title: "/push-plan @V1.9.24",
          pinned: false,
          last_message_at: "2026-12-09T15:00:01Z",
          created_at: "2026-12-09T15:00:00Z",
          updated_at: "2026-12-09T15:00:01Z",
          messages:
            sentBodies.length > 0
              ? [
                  {
                    id: "m-sk-1",
                    session_id: "chat-sk",
                    seq: 1,
                    role: "user",
                    content_md: "/push-plan @V1.9.24",
                    mentions: [{ type: "release", id: "rel-24", label: "V1.9.24" }],
                    steps: [],
                    status: "completed",
                    error_message: "",
                    action_cards: [],
                    created_at: "2026-12-09T15:00:00Z",
                    updated_at: "2026-12-09T15:00:00Z",
                  },
                  {
                    id: "m-sk-2",
                    session_id: "chat-sk",
                    seq: 2,
                    role: "assistant",
                    content_md: "已为版本 **V1.9.24** 起草推送计划",
                    mentions: [],
                    steps: [],
                    status: "completed",
                    error_message: "",
                    action_cards: [
                      {
                        id: "card-pp",
                        session_id: "chat-sk",
                        message_id: "m-sk-2",
                        intent: "save_push_plan",
                        title: "保存推送计划：V1.9.24",
                        status: "pending",
                        payload: {
                          release_id: "rel-24",
                          version_name: "V1.9.24",
                          project_name: "供端商品",
                          version_type: "小版本",
                          wiki: "https://wiki.test/1",
                          scripts: "",
                          configs: "",
                        },
                        preview: { version_name: "V1.9.24", requirement_count: 2 },
                        result: {},
                        error_message: "",
                        created_at: "2026-12-09T15:00:01Z",
                        updated_at: "2026-12-09T15:00:01Z",
                      },
                    ],
                    created_at: "2026-12-09T15:00:01Z",
                    updated_at: "2026-12-09T15:00:01Z",
                  },
                ]
              : [],
        });
      }
      if (target === "/local/agent/sessions/chat-sk/turns" && init?.method === "POST") {
        sentBodies.push(JSON.parse(String(init.body || "{}")) as Record<string, unknown>);
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `event: done\ndata: ${JSON.stringify({ content: "已为版本 **V1.9.24** 起草推送计划" })}\n\n`,
              ),
            );
            controller.close();
          },
        });
        return { ok: true, status: 200, body: stream };
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/chat"]}>
        <Routes>
          <Route path="/chat" element={<ChatPage />} />
          <Route path="/chat/:id" element={<ChatPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  // 等待 Skills 加载，键入 / 触发弹层并选择 /push-plan
  await screen.findByRole("button", { name: "Skills" });
  const input = screen.getByLabelText("对话输入框");
  fireEvent.change(input, { target: { value: "/push", selectionStart: 5 } });
  const listbox = await screen.findByRole("listbox", { name: "选择应用内 Skill" });
  fireEvent.mouseDown(within(listbox).getByText("起草版本推送计划"));

  // 验证挂载了 Skill 芯片与目标版本快捷按钮
  expect(await screen.findByText("+ 选择 @版本")).toBeTruthy();
  fireEvent.click(screen.getByText("+ 选择 @版本"));
  const mentionBox = await screen.findByRole("listbox", { name: "引用实体" });
  fireEvent.mouseDown(within(mentionBox).getByText("V1.9.24"));

  // 发送后校验请求体携带 skill: { id: "push-plan" } 并渲染保存推送计划确认卡片
  fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
  await waitFor(() => expect(sentBodies.length).toBeGreaterThan(0));
  expect((sentBodies[0]?.skill as { id?: string } | undefined)?.id).toBe("push-plan");
  expect(await screen.findByRole("button", { name: "确认保存推送计划" })).toBeTruthy();

  // 验证打开 Context Usage 时会自动收起已打开的 @ 引用菜单，避免弹窗重叠
  fireEvent.click(screen.getByRole("button", { name: "引用实体" }));
  expect(await screen.findByRole("listbox", { name: "引用实体" })).toBeTruthy();

  // 打开 Context Usage 验证 Skills 分类行与 View Report 列表
  fireEvent.click(screen.getByRole("button", { name: "上下文用量" }));
  await waitFor(() => expect(screen.queryByRole("listbox", { name: "引用实体" })).toBeNull());
  const card = await screen.findByRole("region", { name: "Context Usage" });
  expect(within(card).getByText("Skills")).toBeTruthy();
  expect(within(card).getByText("145")).toBeTruthy();

  fireEvent.click(within(card).getByRole("button", { name: "View Report" }));
  const report = await screen.findByRole("dialog", { name: "Context Usage Report" });
  fireEvent.click(within(report).getByRole("tab", { name: /系统、Skills 与工具/ }));
  expect(await within(report).findByText("/staging-review")).toBeTruthy();
  expect(within(report).getByText("/push-plan")).toBeTruthy();
  vi.unstubAllGlobals();
});

test("从业务详情页一键带入对话时自动挂载 Skill 芯片与 @实体引用", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const target = String(url);
      if (target === "/local/settings") {
        return json({
          root: "/tmp/work",
          ai: { baseUrl: "https://llm.test", model: "glm-5.3-flash", apiKeySet: true },
        });
      }
      if (target === "/local/skills") {
        return json({
          items: [
            {
              id: "staging-review",
              name: "Staging 内容审查",
              description: "比对版本内各仓库分支是否进入 staging。",
              mode: "isolated",
              longRunning: true,
              targetEntity: "release",
              tools: ["compare_staging"],
              triggers: ["审查版本 staging"],
              source: "builtin",
              promptTokens: 320,
            },
          ],
        });
      }
      if (target.startsWith("/local/agent/context-meta")) {
        return json({
          model: "glm-5.3-flash",
          context_limit: 200000,
          context_limit_source: "known_model",
          history_window_messages: 16,
          system_prompt: { tokens: 71, chars: 140, preview: "sys" },
          rules: { tokens: 522, chars: 880, count: 5, preview: "rules" },
          skills: { tokens: 120, index_tokens: 120, active_tokens: 0, count: 1, items: [] },
          tools: { tokens: 900, chars: 1800, count: 12, items: [] },
          mcp_tools: { tokens: 0, chars: 0, count: 0, items: [] },
          last_turn_usage: null,
        });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter
        initialEntries={[
          {
            pathname: "/chat",
            state: {
              prefillSkillId: "staging-review",
              prefillMentions: [{ type: "release", id: "rel-24", label: "V1.9.24" }],
            },
          },
        ]}
      >
        <Routes>
          <Route path="/chat" element={<ChatPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  expect(await screen.findByText("/staging-review")).toBeTruthy();
  expect(screen.getByText("Staging 内容审查")).toBeTruthy();
  expect(screen.getByText("V1.9.24")).toBeTruthy();
  vi.unstubAllGlobals();
});

test("Chat 页 / 菜单包含 /code-search 且无需先选 @实体 即可直接提问发送", async () => {
  const sentBodies: Array<Record<string, unknown>> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const target = String(url);
      if (target === "/local/settings") {
        return json({
          root: "/tmp/work",
          ai: { baseUrl: "https://llm.test", model: "glm-5.3-flash", apiKeySet: true },
        });
      }
      if (target === "/local/skills") {
        return json({
          items: [
            {
              id: "code-search",
              name: "仓库代码检索与链路分析",
              description: "跨本机已克隆仓库追踪全链路流程与源码坐标。",
              mode: "isolated",
              longRunning: true,
              targetEntity: "none",
              tools: ["search_code", "find_contracts", "analyze_repos"],
              triggers: ["全链路流程", "代码检索"],
              source: "builtin",
              promptTokens: 480,
            },
          ],
        });
      }
      if (target === "/api/chats" && init?.method === "POST") {
        return json({
          id: "chat-cs",
          title: "新对话",
          pinned: false,
          last_message_at: null,
          created_at: "2026-12-10T02:00:00Z",
          updated_at: "2026-12-10T02:00:00Z",
        });
      }
      if (target === "/api/chats/chat-cs") {
        return json({
          id: "chat-cs",
          title: "预包装商品全链路",
          pinned: false,
          last_message_at: "2026-12-10T02:00:01Z",
          created_at: "2026-12-10T02:00:00Z",
          updated_at: "2026-12-10T02:00:01Z",
          messages: [],
        });
      }
      if (target === "/local/agent/sessions/chat-cs/turns" && init?.method === "POST") {
        sentBodies.push(JSON.parse(String(init.body || "{}")) as Record<string, unknown>);
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `event: done\ndata: ${JSON.stringify({ content: "全链路分析完成" })}\n\n`,
              ),
            );
            controller.close();
          },
        });
        return { ok: true, status: 200, body: stream };
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/chat"]}>
        <Routes>
          <Route path="/chat" element={<ChatPage />} />
          <Route path="/chat/:id" element={<ChatPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  await screen.findByRole("button", { name: "Skills" });
  // 点击「全链路代码检索」空态卡片应自动挂载 /code-search Skill 芯片并填入提示词
  fireEvent.click(screen.getByRole("button", { name: /全链路代码检索/ }));
  expect(await screen.findByText("/code-search")).toBeTruthy();
  // 清空后再验证 / 菜单也能直接触发且不要求强制选 @实体
  fireEvent.click(screen.getByRole("button", { name: "移除 Skill 仓库代码检索与链路分析" }));
  const input = screen.getByLabelText("对话输入框");
  fireEvent.change(input, { target: { value: "/code", selectionStart: 5 } });
  const listbox = await screen.findByRole("listbox", { name: "选择应用内 Skill" });
  expect(within(listbox).getByText("后台")).toBeTruthy();
  expect(within(listbox).getByRole("link", { name: "管理" }).getAttribute("href")).toBe(
    "/settings#settings-skills",
  );
  fireEvent.mouseDown(within(listbox).getByText("仓库代码检索与链路分析"));

  // targetEntity=none should not force "+ 选择 @..." button
  expect(screen.queryByText(/^\+ 选择 @/)).toBeNull();
  fireEvent.change(input, {
    target: { value: "预包装商品在 ERP 系统中不同模块间全链路流程" },
  });
  fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
  await waitFor(() => expect(sentBodies.length).toBeGreaterThan(0));
  expect((sentBodies[0]?.skill as { id?: string } | undefined)?.id).toBe("code-search");
  vi.unstubAllGlobals();
});

test("更新需求、Workspace、版本与仓库确认卡片展示变更对比、支持实时预览与本机重试", async () => {
  const executedCalls: Array<{
    cardId: string;
    payload?: Record<string, unknown>;
    retryApply?: boolean;
  }> = [];

  let reqCard: Record<string, unknown> = {
    id: "card-upd-req",
    session_id: "chat-upd",
    message_id: "m-1",
    intent: "update_requirement",
    title: "更新需求 #60001",
    status: "pending",
    payload: {
      requirement_id: "req-1",
      key: "#60001",
      title: "商品建品入口统一",
      content_md: "补充建品入口说明",
      repositories: [
        { repository_id: "repo-1", alias: "orders-ms", branch: "feat/goods", mode: "worktree" },
      ],
      add_acceptance_items: ["覆盖手工建品与导入建品"],
    },
    preview: {
      requirement_key: "#60001",
      key_editable: false,
      changes: [
        { field: "title", label: "需求标题", before: "建品入口", after: "商品建品入口统一" },
      ],
    },
    result: {},
    error_message: "",
    created_at: "2026-12-10T10:00:00Z",
    updated_at: "2026-12-10T10:00:00Z",
  };

  let wsCard: Record<string, unknown> = {
    id: "card-upd-ws",
    session_id: "chat-upd",
    message_id: "m-1",
    intent: "update_workspace",
    title: "更新 Workspace：ws-goods",
    status: "partial_failed",
    payload: {
      workspace_id: "ws-1",
      slug: "ws-goods",
      description: "切分支到 feat/goods",
      sync_local: true,
      repositories: [
        {
          repository_id: "repo-1",
          alias: "orders-ms",
          branch: "feat/goods",
          from_ref: "production",
          mode: "worktree",
          subpath: "",
          branch_action: "existing",
        },
      ],
    },
    preview: {
      slug: "ws-goods",
      mounted_here: true,
      local_path: "/tmp/work/cw-ws-goods",
      changes: [
        {
          field: "repositories",
          label: "挂载仓库",
          before: "orders-ms(main)",
          after: "orders-ms(feat/goods)",
        },
      ],
    },
    result: {
      id: "ws-1",
      slug: "ws-goods",
      definition_updated: true,
      local_applied: false,
      href: "/workspaces/ws-1",
      label: "查看 Workspace ws-goods",
    },
    error_message: "orders-ms 有未提交改动，请提交或暂存后再切换分支",
    created_at: "2026-12-10T10:00:00Z",
    updated_at: "2026-12-10T10:00:00Z",
  };

  let relCard: Record<string, unknown> = {
    id: "card-upd-rel",
    session_id: "chat-upd",
    message_id: "m-1",
    intent: "update_release",
    title: "更新版本 V1.9.25",
    status: "pending",
    payload: {
      release_id: "rel-1",
      release_name: "V1.9.25",
      release_date: "2026-12-17",
      notes_md: "原备注",
      token: "tok-1",
      requirement_ids: ["req-1"],
    },
    preview: {
      release_name: "V1.9.25",
      summary: "将更新版本说明",
      merged: false,
      rename_changes: [],
      requirement_items: [{ id: "req-1", key: "#60001", title: "商品建品入口统一" }],
      changes: [{ field: "notes_md", label: "版本说明", before: "空", after: "原备注" }],
    },
    result: {},
    error_message: "",
    created_at: "2026-12-10T10:00:00Z",
    updated_at: "2026-12-10T10:00:00Z",
  };

  let repoCard: Record<string, unknown> = {
    id: "card-upd-repo",
    session_id: "chat-upd",
    message_id: "m-1",
    intent: "update_repository",
    title: "更新仓库：orders-ms",
    status: "pending",
    payload: {
      repository_id: "repo-1",
      alias: "orders-ms",
      remote_url: "git@host:team/orders.git",
      commit_compare_branch: "main",
      subpath: "apps/service",
      review_enabled: false,
      ai_summary_enabled: true,
    },
    preview: {
      alias: "orders-ms",
      changes: [
        {
          field: "commit_compare_branch",
          label: "基线分支",
          before: "production",
          after: "main",
        },
      ],
    },
    result: {},
    error_message: "",
    created_at: "2026-12-10T10:00:00Z",
    updated_at: "2026-12-10T10:00:00Z",
  };

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const target = String(url);
      if (target === "/local/settings") {
        return json({
          root: "/tmp/work",
          ai: { baseUrl: "https://llm.test", model: "glm-5.3-flash", apiKeySet: true },
        });
      }
      if (target.startsWith("/api/repositories")) {
        return json({
          items: [
            {
              id: "repo-1",
              alias: "orders-ms",
              remote_url: "git@host:team/orders.git",
              commit_compare_branch: "production",
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (target.startsWith("/api/releases/rel-1/plan-preview")) {
        return json({
          summary: "将把本版本 1 个需求并入 2026-12-24 · V1.9.26，并删除 V1.9.25",
          token: "tok-merge",
          merged: true,
          name: "V1.9.26",
          changes: [],
        });
      }
      if (target === "/api/chats/chat-upd") {
        return json({
          id: "chat-upd",
          title: "更新卡片测试",
          pinned: false,
          last_message_at: "2026-12-10T10:00:00Z",
          created_at: "2026-12-10T10:00:00Z",
          updated_at: "2026-12-10T10:00:00Z",
          messages: [
            {
              id: "m-1",
              session_id: "chat-upd",
              seq: 1,
              role: "assistant",
              content_md: "已生成 4 张更新确认卡片。",
              mentions: [],
              steps: [],
              status: "completed",
              error_message: "",
              action_cards: [reqCard, wsCard, relCard, repoCard],
              created_at: "2026-12-10T10:00:00Z",
              updated_at: "2026-12-10T10:00:00Z",
            },
          ],
        });
      }
      if (target.startsWith("/local/agent/actions/") && target.endsWith("/execute")) {
        const cardId = target.split("/")[4];
        const body = JSON.parse(String(init?.body || "{}")) as {
          payload?: Record<string, unknown>;
          retryApply?: boolean;
        };
        executedCalls.push({ cardId, payload: body.payload, retryApply: body.retryApply });
        if (cardId === "card-upd-req") {
          reqCard = { ...reqCard, status: "succeeded", updated_at: "2026-12-10T10:01:00Z" };
          return json(reqCard);
        }
        if (cardId === "card-upd-ws") {
          wsCard = {
            ...wsCard,
            status: "succeeded",
            error_message: "",
            updated_at: "2026-12-10T10:01:00Z",
          };
          return json(wsCard);
        }
        if (cardId === "card-upd-rel") {
          relCard = { ...relCard, status: "succeeded", updated_at: "2026-12-10T10:01:00Z" };
          return json(relCard);
        }
        if (cardId === "card-upd-repo") {
          repoCard = { ...repoCard, status: "succeeded", updated_at: "2026-12-10T10:01:00Z" };
          return json(repoCard);
        }
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/chat/chat-upd"]}>
        <Routes>
          <Route path="/chat/:id" element={<ChatPage />} />
          <Route path="/workspaces/:id" element={<div>工作区详情</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  // 1. 需求更新卡片：展示 Diff 摘要，正式编号禁用不可改，可编辑标题并提交
  const reqArticle = await screen.findByLabelText("操作确认卡片：更新需求 #60001");
  const reqDiff = within(reqArticle).getByRole("region", { name: "本次变更对比" });
  expect(within(reqDiff).getByText("建品入口")).toBeTruthy();
  expect(within(reqDiff).getByText("商品建品入口统一")).toBeTruthy();
  const keyInput = within(reqArticle).getByDisplayValue("#60001") as HTMLInputElement;
  expect(keyInput.disabled).toBe(true);
  fireEvent.click(within(reqArticle).getByRole("button", { name: "确认保存修改" }));

  // 2. Workspace 更新卡片处于 partial_failed：展示「重试同步本机」并传递 retryApply: true
  const wsArticle = await screen.findByLabelText("操作确认卡片：更新 Workspace：ws-goods");
  fireEvent.click(within(wsArticle).getByRole("button", { name: "重试同步本机" }));

  // 3. 版本更新卡片修改日期触发 plan-preview 合并预警，按钮变为「确认合并版本」
  const relArticle = await screen.findByLabelText("操作确认卡片：更新版本 V1.9.25");
  fireEvent.change(within(relArticle).getByDisplayValue("2026-12-17"), {
    target: { value: "2026-12-24" },
  });
  expect(await within(relArticle).findByText(/并入 2026-12-24 · V1\.9\.26/)).toBeTruthy();
  fireEvent.click(within(relArticle).getByRole("button", { name: "确认合并版本" }));

  // 4. 仓库更新卡片可直接确认保存
  const repoArticle = await screen.findByLabelText("操作确认卡片：更新仓库：orders-ms");
  expect(within(repoArticle).getByText(/production/)).toBeTruthy();
  fireEvent.click(within(repoArticle).getByRole("button", { name: "确认保存修改" }));

  await waitFor(() => {
    expect(executedCalls.some((c) => c.cardId === "card-upd-req")).toBe(true);
    expect(executedCalls.some((c) => c.cardId === "card-upd-ws" && c.retryApply === true)).toBe(
      true,
    );
    expect(
      executedCalls.some((c) => c.cardId === "card-upd-rel" && c.payload?.token === "tok-merge"),
    ).toBe(true);
    expect(executedCalls.some((c) => c.cardId === "card-upd-repo")).toBe(true);
  });
  vi.unstubAllGlobals();
});

test("多步 Task Plan 卡片支持参数联动、暂停预览确认、失败单点重试与结果跳转", async () => {
  const executeBodies: Array<Record<string, unknown>> = [];
  let planCard: Record<string, unknown> = {
    id: "card-plan",
    session_id: "chat-plan",
    message_id: "m-plan",
    intent: "task_plan",
    title: "创建需求 D-022 并生成本地 Workspace",
    status: "pending",
    payload: {
      summary: "1. 创建需求 D-022 → 2. 生成本地 Workspace 并挂载 → 3. 排期至 2026-12-20",
      tasks: [
        {
          id: "t1",
          intent: "create_requirement",
          title: "创建需求 D-022",
          depends_on: [],
          enabled: true,
          payload: {
            key: "D-022",
            title: "零售限价策略调整",
            content_md: "",
            acceptance_items: [],
            repositories: [
              {
                repository_id: "repo-1",
                alias: "ms-price",
                branch: "tzj_prod_retail_limit_strategy_1210",
                mode: "worktree",
              },
            ],
          },
          preview: { repository_aliases: ["ms-price"] },
          status: "pending",
          result: {},
          error_message: "",
        },
        {
          id: "t2",
          intent: "create_workspace",
          title: "生成本地 Workspace 并挂载：requirement-d-022",
          depends_on: ["t1"],
          enabled: true,
          payload: {
            slug: "requirement-d-022",
            description: "零售限价策略调整",
            kind: "local",
            requirement_id: null,
            requirement_ref: "$task:t1",
            inherit_repositories_from: "$task:t1",
            repositories: [
              {
                repository_id: "repo-1",
                alias: "ms-price",
                branch: "tzj_prod_retail_limit_strategy_1210",
                from_ref: "production",
                mode: "worktree",
                subpath: "",
              },
            ],
          },
          preview: {
            requirement_key: "D-022",
            requirement_title: "零售限价策略调整",
            auto_slug: "requirement-d-022",
            local_root: "/tmp/work",
            target_path: "/tmp/work/cw-requirement-d-022",
          },
          status: "pending",
          result: {},
          error_message: "",
        },
        {
          id: "t3",
          intent: "schedule_requirement",
          title: "排期 D-022 → 2026-12-20",
          depends_on: ["t1"],
          enabled: true,
          payload: {
            requirement_id: "",
            requirement_ref: "$task:t1",
            requirement_key: "D-022",
            requirement_title: "零售限价策略调整",
            release_date: "2026-12-20",
            token: "",
          },
          preview: {
            deferred_preview: true,
            summary: "待创建需求完成后自动拉取最新版本号预览",
            changes: [],
          },
          status: "pending",
          result: {},
          error_message: "",
        },
      ],
    },
    preview: { task_count: 3, has_local_step: true },
    result: {},
    error_message: "",
    created_at: "2026-12-10T11:00:00Z",
    updated_at: "2026-12-10T11:00:00Z",
  };

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const target = String(url);
      if (target === "/local/settings") {
        return json({
          root: "/tmp/work",
          ai: { baseUrl: "https://llm.test", model: "glm-5.3-flash", apiKeySet: true },
        });
      }
      if (target.startsWith("/api/repositories")) {
        return json({
          items: [
            {
              id: "repo-1",
              alias: "ms-price",
              remote_url: "git@host:team/ms-price.git",
              commit_compare_branch: "production",
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (target === "/api/chats/actions/card-plan") {
        return json(planCard);
      }
      if (target === "/api/chats/chat-plan") {
        return json({
          id: "chat-plan",
          title: "多步任务计划测试",
          pinned: false,
          last_message_at: "2026-12-10T11:00:00Z",
          created_at: "2026-12-10T11:00:00Z",
          updated_at: "2026-12-10T11:00:00Z",
          messages: [
            {
              id: "m-plan",
              session_id: "chat-plan",
              seq: 1,
              role: "assistant",
              content_md: "已为你编排 3 步任务执行计划。",
              mentions: [],
              steps: [],
              status: "completed",
              error_message: "",
              action_cards: [planCard],
              created_at: "2026-12-10T11:00:00Z",
              updated_at: "2026-12-10T11:00:00Z",
            },
          ],
        });
      }
      if (target === "/local/agent/actions/card-plan/execute" && init?.method === "POST") {
        const body = JSON.parse(String(init.body || "{}")) as {
          payload?: { summary?: string; tasks?: Array<Record<string, unknown>> };
          confirmedTaskId?: string;
          retryTaskId?: string;
        };
        executeBodies.push(body);
        const currentTasks = structuredClone(
          body.payload?.tasks ||
            (planCard.payload as { tasks: Array<Record<string, unknown>> }).tasks,
        );
        if (executeBodies.length === 1) {
          // 首次执行：Step 1 成功，Step 2 本机挂载失败（partial_failed）
          currentTasks[0].status = "succeeded";
          currentTasks[0].result = {
            id: "req-22",
            key: "D-022",
            href: "/requirements/req-22",
            label: "查看需求 D-022",
          };
          currentTasks[1].status = "partial_failed";
          currentTasks[1].result = {
            id: "ws-22",
            slug: "requirement-d-022",
            materialized: false,
            href: "/workspaces/ws-22",
            label: "查看 Workspace requirement-d-022",
          };
          currentTasks[1].error_message = "仓库工作树已占用";
          planCard = {
            ...planCard,
            status: "partial_failed",
            payload: { ...(planCard.payload as Record<string, unknown>), tasks: currentTasks },
            result: { completed_count: 1, total_count: 3, failed_task_id: "t2" },
            error_message: "仓库工作树已占用",
            updated_at: "2026-12-10T11:01:00Z",
          };
          return json(planCard);
        }
        if (executeBodies.length === 2) {
          // 单点重试 Step 2 挂载成功，随后在 Step 3 排期暂停（waiting_confirm）
          currentTasks[1].status = "succeeded";
          currentTasks[1].error_message = "";
          currentTasks[1].result = {
            id: "ws-22",
            slug: "requirement-d-022",
            materialized: true,
            path: "/tmp/work/cw-requirement-d-022",
            href: "/workspaces/ws-22",
            label: "查看 Workspace requirement-d-022",
          };
          currentTasks[2].status = "waiting_confirm";
          currentTasks[2].payload = {
            ...(currentTasks[2].payload as Record<string, unknown>),
            token: "tok-live-27",
          };
          currentTasks[2].preview = {
            summary: "将新建 2026-12-20 · V1.9.27",
            changes: [{ release_date: "2026-12-20", from_name: null, to_name: "V1.9.27" }],
          };
          planCard = {
            ...planCard,
            status: "pending",
            payload: { ...(planCard.payload as Record<string, unknown>), tasks: currentTasks },
            result: { completed_count: 2, total_count: 3, paused_task_id: "t3" },
            error_message: "",
            updated_at: "2026-12-10T11:02:00Z",
          };
          return json(planCard);
        }
        // 第三次：确认 Step 3 后全部完成
        currentTasks[2].status = "succeeded";
        currentTasks[2].result = {
          id: "rel-27",
          name: "V1.9.27",
          href: "/versions/rel-27",
          label: "查看版本 V1.9.27",
        };
        planCard = {
          ...planCard,
          status: "succeeded",
          payload: { ...(planCard.payload as Record<string, unknown>), tasks: currentTasks },
          result: {
            completed_count: 3,
            total_count: 3,
            links: [
              { href: "/requirements/req-22", label: "查看需求 D-022" },
              { href: "/workspaces/ws-22", label: "查看 Workspace requirement-d-022" },
              { href: "/versions/rel-27", label: "查看版本 V1.9.27" },
            ],
          },
          error_message: "",
          updated_at: "2026-12-10T11:03:00Z",
        };
        return json(planCard);
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/chat/chat-plan"]}>
        <Routes>
          <Route path="/chat/:id" element={<ChatPage />} />
          <Route path="/requirements/:id" element={<div>需求详情</div>} />
          <Route path="/workspaces/:id" element={<div>工作区详情</div>} />
          <Route path="/versions/:id" element={<div>版本详情</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  const planArticle = await screen.findByLabelText(
    "任务执行计划：创建需求 D-022 并生成本地 Workspace",
  );

  // 1. 展开 Step 2 修改 Workspace 挂载仓库分支，验证提交给后端的 Step 2 payload 更新生效
  fireEvent.click(within(planArticle).getByText("生成本地 Workspace 并挂载：requirement-d-022"));
  const branchInput = await within(planArticle).findByLabelText("目标分支");
  fireEvent.change(branchInput, { target: { value: "feat/synced-branch" } });
  expect(within(planArticle).getByText(/feat\/synced-branch/)).toBeTruthy();

  // 2. 点击一键执行全部 → 命中 Step 2 partial_failed，展示单点重试按钮
  fireEvent.click(within(planArticle).getByRole("button", { name: "确认并执行全部（3 步）" }));
  const retryBtn = await within(planArticle).findByRole("button", { name: "重试挂载到本机并继续" });
  expect(within(planArticle).getByText("仓库工作树已占用")).toBeTruthy();

  // 验证提交给后端的 Step 2 payload 已同步到修改后的分支
  const firstSentTasks = (
    executeBodies[0].payload as { tasks: Array<{ payload: Record<string, unknown> }> }
  ).tasks;
  expect((firstSentTasks[1].payload.repositories as Array<{ branch: string }>)[0].branch).toBe(
    "feat/synced-branch",
  );

  // 3. 点击单点重试 → Step 2 挂载成功并在 Step 3 暂停等待确认版本号预览
  fireEvent.click(retryBtn);
  expect(await within(planArticle).findByText("将新建 2026-12-20 · V1.9.27")).toBeTruthy();
  const continueBtn = within(planArticle).getByRole("button", { name: "确认并继续执行" });

  // 4. 点击确认并继续执行 → 传 confirmedTaskId: "t3"，全部完成并展示 3 个快捷跳转链接
  fireEvent.click(continueBtn);
  await waitFor(() => {
    expect(executeBodies[2]?.confirmedTaskId).toBe("t3");
  });
  expect(
    await within(planArticle).findAllByRole("link", { name: /查看版本 V1\.9\.27/ }),
  ).toBeTruthy();
  expect(
    within(planArticle).getAllByRole("link", { name: /查看 Workspace requirement-d-022/ }),
  ).toBeTruthy();
  vi.unstubAllGlobals();
});

test("新会话存在未发送编辑内容时，切换其他菜单后再返回会保留草稿与标签", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const target = String(url);
      if (target === "/local/settings") {
        return json({
          root: "/tmp/work",
          ai: { baseUrl: "https://llm.test", model: "glm-5.3-flash", apiKeySet: true },
        });
      }
      if (target === "/api/chats/chat-history-1") {
        return json({
          id: "chat-history-1",
          title: "历史会话一",
          pinned: false,
          last_message_at: "2026-12-10T01:00:00Z",
          created_at: "2026-12-10T01:00:00Z",
          updated_at: "2026-12-10T01:00:00Z",
          messages: [],
        });
      }
      if (target.startsWith("/api/chats")) {
        return json({
          items: [
            {
              id: "chat-history-1",
              title: "历史会话一",
              pinned: false,
              last_message_at: "2026-12-10T01:00:00Z",
              created_at: "2026-12-10T01:00:00Z",
              updated_at: "2026-12-10T01:00:00Z",
            },
          ],
          total: 1,
          page: 1,
          page_size: 50,
        });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/chat"]}>
        <Routes>
          <Route path="/chat" element={<ChatPage />} />
          <Route path="/chat/:id" element={<ChatPage />} />
          <Route path="/repositories" element={<ChatPageWrapper />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  const textbox = await screen.findByLabelText("对话输入框");
  fireEvent.change(textbox, { target: { value: "尚未发送的新需求草稿" } });
  expect((textbox as HTMLTextAreaElement).value).toBe("尚未发送的新需求草稿");
  expect(screen.getByLabelText("未发送草稿")).toBeTruthy();

  // 切换到叠层菜单「仓库」入口，ChatPage 卸载
  fireEvent.click(screen.getAllByRole("button", { name: "打开叠层菜单" })[0]);
  fireEvent.click(screen.getByRole("link", { name: /仓库/ }));
  expect(await screen.findByText("仓库页面占位")).toBeTruthy();

  // 点击叠层菜单「新建对话」返回 /chat，草稿仍完整保留
  fireEvent.click(screen.getByRole("button", { name: "打开叠层菜单" }));
  fireEvent.click(screen.getByRole("button", { name: /新建对话/ }));
  const restored = (await screen.findByLabelText("对话输入框")) as HTMLTextAreaElement;
  expect(restored.value).toBe("尚未发送的新需求草稿");

  // 切换到已有历史对话，顶栏仍保留「新对话」草稿标签，切回后内容不丢
  fireEvent.click(screen.getAllByRole("button", { name: "打开叠层菜单" })[0]);
  fireEvent.click(screen.getByRole("button", { name: /历史对话/ }));
  fireEvent.click(await screen.findByRole("link", { name: "历史会话一" }));
  const tablist = await screen.findByRole("tablist", { name: "已打开的对话" });
  const draftTab = within(tablist).getByRole("button", { name: /^新对话/ });
  fireEvent.click(draftTab);
  const restoredAgain = (await screen.findByLabelText("对话输入框")) as HTMLTextAreaElement;
  expect(restoredAgain.value).toBe("尚未发送的新需求草稿");
  vi.unstubAllGlobals();
});

function ChatPageWrapper() {
  return (
    <AppShell>
      <div className="stub-repo-view">
        <p>仓库页面占位</p>
      </div>
    </AppShell>
  );
}

test("带入 @workspace 到对话页展示实体快捷提示条，一键触发 Skill 时完整保留 mentions", async () => {
  const capturedTurns: Array<Record<string, unknown>> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const target = String(url);
      if (target === "/local/settings") {
        return json({
          root: "/tmp/work",
          ai: { baseUrl: "https://llm.test", model: "glm-5.3-flash", apiKeySet: true },
        });
      }
      if (target === "/local/skills") {
        return json({
          items: [
            {
              id: "code-search",
              name: "仓库代码检索与链路分析",
              description: "跨仓库追踪全链路业务流程",
              mode: "isolated",
              targetEntity: "none",
              longRunning: true,
              triggers: ["代码检索"],
              source: "builtin",
            },
          ],
        });
      }
      if (target === "/api/chats" && init?.method === "POST") {
        return json({
          id: "chat-ws-quick",
          title: "新对话",
          pinned: false,
          last_message_at: null,
          created_at: "2026-12-12T10:00:00Z",
          updated_at: "2026-12-12T10:00:00Z",
        });
      }
      if (target === "/local/agent/sessions/chat-ws-quick/turns" && init?.method === "POST") {
        capturedTurns.push(JSON.parse(String(init.body || "{}")) as Record<string, unknown>);
        const sse = ['event: done\ndata: {"message_id":"m-1"}\n\n'].join("");
        return new Response(sse, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      if (target === "/api/chats/chat-ws-quick") {
        return json({
          id: "chat-ws-quick",
          title: "代码改动检查",
          pinned: false,
          last_message_at: "2026-12-12T10:00:01Z",
          created_at: "2026-12-12T10:00:00Z",
          updated_at: "2026-12-12T10:00:01Z",
          messages: [],
        });
      }
      if (target.startsWith("/api/chats")) {
        return json({ items: [], total: 0, page: 1, page_size: 50 });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter
        initialEntries={[
          {
            pathname: "/chat",
            state: {
              prefillMentions: [
                {
                  type: "workspace",
                  id: "ws-023",
                  label: "requirement-d-023",
                  subtitle: "商品关系映射配置查询支持商品代码批量查询",
                },
              ],
            },
          },
        ]}
      >
        <Routes>
          <Route path="/chat" element={<ChatPage />} />
          <Route path="/chat/:id" element={<ChatPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  const bar = await screen.findByRole("region", { name: "快捷建议操作" });
  expect(within(bar).queryByRole("button", { name: /交付前代码验收/ })).toBeNull();
  expect(within(bar).getByRole("button", { name: /检查代码改动与风险/ })).toBeTruthy();
  expect(within(bar).getByRole("button", { name: /回顾 Agent 会话/ })).toBeTruthy();
  expect(await within(bar).findByRole("button", { name: /检索相关代码链路/ })).toBeTruthy();
  expect(within(bar).getByRole("button", { name: /打开本地开发工具/ })).toBeTruthy();

  fireEvent.click(within(bar).getByRole("button", { name: /检查代码改动与风险/ }));

  await waitFor(() => {
    expect(capturedTurns.length).toBe(1);
  });
  expect(capturedTurns[0]?.mentions).toEqual([
    {
      type: "workspace",
      id: "ws-023",
      label: "requirement-d-023",
      subtitle: "商品关系映射配置查询支持商品代码批量查询",
    },
  ]);
  vi.unstubAllGlobals();
});

test("对话确认卡片支持发送通知过期/重复门禁勾选与仓库分组主辅角色切换", async () => {
  const executedRequests: Array<{ id: string; payload: Record<string, unknown> }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const target = String(url);
      if (target === "/local/settings") {
        return json({
          root: "/tmp/work",
          ai: { baseUrl: "https://llm.test", model: "glm-5.3-flash", apiKeySet: true },
        });
      }
      if (target === "/api/chats/chat-l3-cards") {
        return json({
          id: "chat-l3-cards",
          title: "L3 动作卡片测试",
          pinned: false,
          last_message_at: "2026-12-12T10:00:00Z",
          created_at: "2026-12-12T10:00:00Z",
          updated_at: "2026-12-12T10:00:00Z",
          messages: [
            {
              id: "msg-1",
              session_id: "chat-l3-cards",
              seq: 1,
              role: "assistant",
              content_md: "请确认以下操作：",
              mentions: [],
              steps: [],
              created_at: "2026-12-12T10:00:00Z",
              action_cards: [
                {
                  id: "card-notify",
                  session_id: "chat-l3-cards",
                  message_id: "msg-1",
                  intent: "send_notification",
                  title: "发送 V1.9.25 版本审查通知",
                  status: "pending",
                  payload: {
                    kind: "review",
                    release_id: "rel-1",
                    release_name: "V1.9.25",
                    token: "tok-1",
                    content: "审查内容预览",
                    confirm_stale: false,
                    confirm_repeat: false,
                  },
                  preview: {
                    kind: "review",
                    platform: "wecom",
                    release_name: "V1.9.25",
                    stale: true,
                    already_sent: true,
                    content: "审查内容预览",
                  },
                  result: {},
                  error_message: "",
                },
                {
                  id: "card-group",
                  session_id: "chat-l3-cards",
                  message_id: "msg-1",
                  intent: "manage_repository_group",
                  title: "创建仓库分组：ERP价格模块",
                  status: "pending",
                  payload: {
                    action: "create",
                    name: "ERP价格模块",
                    description: "价格核心仓库",
                    members: [
                      { repository_id: "repo-1", alias: "ms-price", is_primary: true },
                      { repository_id: "repo-2", alias: "erpPrice_PC", is_primary: false },
                    ],
                  },
                  preview: { member_aliases: ["ms-price", "erpPrice_PC"] },
                  result: {},
                  error_message: "",
                },
              ],
            },
          ],
        });
      }
      if (target.startsWith("/local/agent/actions/") && target.endsWith("/execute")) {
        const id = target.split("/")[4];
        const parsed = JSON.parse(String(init?.body || "{}")) as {
          payload: Record<string, unknown>;
        };
        executedRequests.push({ id, payload: parsed.payload });
        return json({ id, status: "succeeded", result: { label: "已完成" } });
      }
      if (target.startsWith("/api/chats")) {
        return json({ items: [], total: 0, page: 1, page_size: 50 });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/chat/chat-l3-cards"]}>
        <Routes>
          <Route path="/chat/:id" element={<ChatPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  // 1. send_notification 过期 + 重复发送门禁：未勾选前确认按钮应禁用
  const notifyBtn = (await screen.findByRole("button", {
    name: "确认发送通知",
  })) as HTMLButtonElement;
  expect(notifyBtn.disabled).toBe(true);

  fireEvent.click(screen.getByLabelText("我已知晓审查报告已过期，仍确认发送"));
  expect(notifyBtn.disabled).toBe(true);

  fireEvent.click(screen.getByLabelText("确认重复发送该通知"));
  expect(notifyBtn.disabled).toBe(false);

  fireEvent.click(notifyBtn);
  await waitFor(() => {
    expect(executedRequests.some((r) => r.id === "card-notify")).toBe(true);
  });
  const notifyReq = executedRequests.find((r) => r.id === "card-notify")!;
  expect(notifyReq.payload.confirm_stale).toBe(true);
  expect(notifyReq.payload.confirm_repeat).toBe(true);

  // 2. manage_repository_group 成员主/辅角色点击切换后提交
  const pcPill = screen.getByRole("button", { name: /erpPrice_PC/ });
  expect(pcPill.textContent).toContain("辅助");
  fireEvent.click(pcPill);
  expect(pcPill.textContent).toContain("主要");

  fireEvent.click(screen.getByRole("button", { name: "确认保存分组" }));
  await waitFor(() => {
    expect(executedRequests.some((r) => r.id === "card-group")).toBe(true);
  });
  const groupReq = executedRequests.find((r) => r.id === "card-group")!;
  expect(groupReq.payload.members).toEqual([
    { repository_id: "repo-1", alias: "ms-price", is_primary: true },
    { repository_id: "repo-2", alias: "erpPrice_PC", is_primary: true },
  ]);
  vi.unstubAllGlobals();
});

test("save_repo_summary 匹配词输入保留尾随逗号空格，且已取消 TaskPlan 优先呈现取消态并支持工作流子表单", async () => {
  const executedRequests: Array<{ id: string; payload: Record<string, unknown> }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const target = String(url);
      if (target === "/local/settings") {
        return json({
          root: "/tmp/work",
          ai: { baseUrl: "https://llm.test", model: "glm-5.3-flash", apiKeySet: true },
        });
      }
      if (target === "/local/skills") return json({ items: [] });
      if (target.startsWith("/api/chats/chat-reg")) {
        return json({
          id: "chat-reg",
          title: "回归验证",
          pinned: false,
          last_message_at: "2026-12-13T00:00:00Z",
          created_at: "2026-12-13T00:00:00Z",
          updated_at: "2026-12-13T00:00:00Z",
          messages: [
            {
              id: "msg-reg-1",
              session_id: "chat-reg",
              seq: 1,
              role: "assistant",
              content_md: "请确认以下卡片。",
              mentions: [],
              steps: [],
              status: "completed",
              error_message: "",
              created_at: "2026-12-13T00:00:00Z",
              updated_at: "2026-12-13T00:00:00Z",
              action_cards: [
                {
                  id: "card-repo-summary",
                  session_id: "chat-reg",
                  message_id: "msg-reg-1",
                  intent: "save_repo_summary",
                  title: "保存仓库摘要：orders-ms",
                  status: "pending",
                  payload: {
                    repository_id: "repo-1",
                    alias: "orders-ms",
                    domain: "订单域",
                    role: "domain-service",
                    match_terms: ["订单", "库存"],
                    summary: "订单核心服务",
                  },
                  preview: { alias: "orders-ms", head_sha: "abc1234", entity_count: 3 },
                  result: {},
                  error_message: "",
                  created_at: "2026-12-13T00:00:00Z",
                  updated_at: "2026-12-13T00:00:00Z",
                },
                {
                  id: "card-plan-cancelled",
                  session_id: "chat-reg",
                  message_id: "msg-reg-1",
                  intent: "task_plan",
                  title: "已取消的任务计划",
                  status: "cancelled",
                  payload: {
                    summary: "原计划已取消",
                    tasks: [
                      {
                        id: "t-wait",
                        intent: "archive_release",
                        title: "归档版本 V1.0.0",
                        enabled: true,
                        requires_confirm: true,
                        status: "waiting_confirm",
                        payload: { release_id: "rel-1", release_name: "V1.0.0" },
                        preview: {},
                      },
                    ],
                  },
                  preview: {},
                  result: { paused_task_id: "t-wait" },
                  error_message: "",
                  created_at: "2026-12-13T00:00:00Z",
                  updated_at: "2026-12-13T00:00:00Z",
                },
                {
                  id: "card-plan-workflow",
                  session_id: "chat-reg",
                  message_id: "msg-reg-1",
                  intent: "task_plan",
                  title: "工作流联合任务计划",
                  status: "pending",
                  payload: {
                    summary: "包含工作流子步骤",
                    tasks: [
                      {
                        id: "t-wf-tool",
                        intent: "open_workspace_tool",
                        title: "打开 Workspace 工具",
                        enabled: true,
                        status: "pending",
                        payload: {
                          workspace_id: "ws-1",
                          workspace_slug: "ws-demo",
                          ide: "cursor",
                        },
                        preview: { directory: "/tmp/ws-demo" },
                      },
                    ],
                  },
                  preview: {},
                  result: {},
                  error_message: "",
                  created_at: "2026-12-13T00:00:00Z",
                  updated_at: "2026-12-13T00:00:00Z",
                },
              ],
            },
          ],
        });
      }
      if (target.startsWith("/local/agent/actions/") && target.endsWith("/execute")) {
        const id = target.split("/")[4];
        const parsed = JSON.parse(String(init?.body || "{}")) as {
          payload: Record<string, unknown>;
        };
        executedRequests.push({ id, payload: parsed.payload });
        return json({ id, status: "succeeded", result: { label: "已完成" } });
      }
      if (target.startsWith("/api/chats")) {
        return json({ items: [], total: 0, page: 1, page_size: 50 });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/chat/chat-reg"]}>
        <Routes>
          <Route path="/chat/:id" element={<ChatPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  // 1. match_terms 输入尾随逗号空格时不回弹，提交时拆分为去重/清洗后的词组数组
  const termsInput = (await screen.findByLabelText("匹配词（逗号分隔）")) as HTMLInputElement;
  expect(termsInput.value).toBe("订单, 库存");
  fireEvent.change(termsInput, { target: { value: "订单, 库存, " } });
  expect(termsInput.value).toBe("订单, 库存, ");
  fireEvent.change(termsInput, { target: { value: "订单, 库存, 限购" } });
  fireEvent.click(screen.getByRole("button", { name: "确认保存摘要" }));
  await waitFor(() => {
    expect(executedRequests.some((r) => r.id === "card-repo-summary")).toBe(true);
  });
  expect(executedRequests.find((r) => r.id === "card-repo-summary")!.payload.match_terms).toEqual([
    "订单",
    "库存",
    "限购",
  ]);

  // 2. 已取消的 TaskPlan 即使携带 paused_task_id 与 waiting_confirm 子项，也展示「已取消」而非确认继续按钮
  const cancelledCard = screen.getByLabelText("任务执行计划：已取消的任务计划");
  expect(within(cancelledCard).getByText("已取消")).toBeTruthy();
  expect(within(cancelledCard).queryByRole("button", { name: /确认并继续/ })).toBeNull();

  // 3. TaskPlan 首步默认展开且可渲染 open_workspace_tool 工作流子表单
  const workflowCard = screen.getByLabelText("任务执行计划：工作流联合任务计划");
  expect(within(workflowCard).getByText("/tmp/ws-demo")).toBeTruthy();
  expect(within(workflowCard).getByLabelText("打开工具")).toBeTruthy();
  vi.unstubAllGlobals();
});

test("ChatPage 确认绑定 Checkpointer 的 MCP 卡片后自动流式断点续跑并展示最终结论，也支持中断态手动兜底续跑", async () => {
  const resumeBodies: Array<Record<string, unknown>> = [];
  let cardExecuted = false;
  let checkpointCompleted = false;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const target = String(url);
      if (target === "/local/settings") {
        return json({
          root: "/tmp/work",
          ai: { baseUrl: "https://llm.test", model: "glm-5.3-flash", apiKeySet: true },
        });
      }
      if (target === "/local/skills") return json({ items: [] });
      if (target.startsWith("/local/agent/context-meta")) {
        return json({
          model: "glm-5.3-flash",
          context_limit: 200000,
          context_limit_source: "known_model",
          history_window_messages: 16,
          system_prompt: { tokens: 10, chars: 20, preview: "sys" },
          rules: { tokens: 10, chars: 20, count: 1, preview: "rules" },
          tools: { tokens: 10, count: 1, items: [] },
          mcp_tools: { tokens: 10, count: 1, items: [] },
          last_turn_usage: null,
        });
      }
      if (target === "/local/agent/checkpoints") {
        return json({
          items: [
            {
              threadId: "chat-turn-sql-1",
              graphId: "chat-agent-loop",
              status: checkpointCompleted ? "completed" : "interrupted",
              latestCheckpointId: checkpointCompleted ? "cp-4" : "cp-2",
              checkpointCount: checkpointCompleted ? 4 : 2,
              lastNodeId: checkpointCompleted ? "planner" : "apply_approval",
              nextNode: checkpointCompleted ? "__end__" : "apply_approval",
              updatedAt: "2026-12-13T08:40:00Z",
            },
          ],
          maxThreads: 200,
        });
      }
      if (target === "/api/chats/chat-cp") {
        const baseMessages = [
          {
            id: "m-cp-1",
            session_id: "chat-cp",
            seq: 1,
            role: "user",
            content_md: "查询100041商品的基础单位",
            mentions: [],
            steps: [],
            status: "completed",
            error_message: "",
            action_cards: [],
            created_at: "2026-12-13T08:40:00Z",
            updated_at: "2026-12-13T08:40:00Z",
          },
          {
            id: "m-cp-2",
            session_id: "chat-cp",
            seq: 2,
            role: "assistant",
            content_md: "执行已暂停于检查点，等待你确认调用 MCP 工具。",
            mentions: [],
            steps: [],
            status: "completed",
            error_message: "",
            action_cards: [
              {
                id: "card-sql-1",
                session_id: "chat-cp",
                message_id: "m-cp-2",
                intent: "call_mcp_tool",
                title: "调用 MCP 工具 erp-mysql-test / execute_sql",
                status: cardExecuted ? "succeeded" : "pending",
                payload: {
                  server_id: "erp-mysql-test",
                  server_name: "erp-mysql-test",
                  tool_name: "execute_sql",
                  arguments: { query: "SHOW DATABASES" },
                },
                preview: {
                  server_name: "erp-mysql-test",
                  tool_name: "execute_sql",
                  description: "Execute SQL",
                  checkpoint_thread_id: "chat-turn-sql-1",
                  checkpoint_tool_call_id: "tc-show-dbs",
                  auto_resume_on_approve: true,
                },
                result: cardExecuted
                  ? {
                      server_name: "erp-mysql-test",
                      tool_name: "execute_sql",
                      text: "Database\nerp2basedata_full",
                    }
                  : {},
                error_message: "",
                created_at: "2026-12-13T08:40:00Z",
                updated_at: cardExecuted ? "2026-12-13T08:40:05Z" : "2026-12-13T08:40:00Z",
              },
            ],
            created_at: "2026-12-13T08:40:00Z",
            updated_at: "2026-12-13T08:40:00Z",
          },
        ];
        if (checkpointCompleted) {
          baseMessages.push({
            id: "m-cp-3",
            session_id: "chat-cp",
            seq: 3,
            role: "assistant",
            content_md: "已从检查点恢复并查得商品 100041 的基础单位为 `kg`。",
            mentions: [],
            steps: [],
            status: "completed",
            error_message: "",
            action_cards: [],
            created_at: "2026-12-13T08:40:06Z",
            updated_at: "2026-12-13T08:40:06Z",
          });
        }
        return json({
          id: "chat-cp",
          title: "查询100041商品基础单位",
          pinned: false,
          last_message_at: "2026-12-13T08:40:06Z",
          created_at: "2026-12-13T08:40:00Z",
          updated_at: "2026-12-13T08:40:06Z",
          messages: baseMessages,
        });
      }
      if (target === "/local/agent/actions/card-sql-1/execute" && init?.method === "POST") {
        cardExecuted = true;
        return json({
          id: "card-sql-1",
          session_id: "chat-cp",
          message_id: "m-cp-2",
          intent: "call_mcp_tool",
          title: "调用 MCP 工具 erp-mysql-test / execute_sql",
          status: "succeeded",
          payload: {
            server_id: "erp-mysql-test",
            server_name: "erp-mysql-test",
            tool_name: "execute_sql",
            arguments: { query: "SHOW DATABASES" },
          },
          preview: {
            server_name: "erp-mysql-test",
            tool_name: "execute_sql",
            checkpoint_thread_id: "chat-turn-sql-1",
            checkpoint_tool_call_id: "tc-show-dbs",
            auto_resume_on_approve: true,
          },
          result: {
            server_name: "erp-mysql-test",
            tool_name: "execute_sql",
            text: "Database\nerp2basedata_full",
          },
          error_message: "",
          created_at: "2026-12-13T08:40:00Z",
          updated_at: "2026-12-13T08:40:05Z",
        });
      }
      if (target === "/local/agent/sessions/chat-cp/resume" && init?.method === "POST") {
        resumeBodies.push(JSON.parse(String(init.body || "{}")) as Record<string, unknown>);
        checkpointCompleted = true;
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `event: text_delta\ndata: ${JSON.stringify({ delta: "已从检查点恢复并查得商品 100041 的基础单位为 `kg`。" })}\n\n` +
                  `event: persisted\ndata: ${JSON.stringify({
                    message: {
                      id: "m-cp-3",
                      session_id: "chat-cp",
                      seq: 3,
                      role: "assistant",
                      content_md: "已从检查点恢复并查得商品 100041 的基础单位为 `kg`。",
                    },
                  })}\n\n` +
                  `event: done\ndata: ${JSON.stringify({ status: "completed", threadId: "chat-turn-sql-1" })}\n\n`,
              ),
            );
            controller.close();
          },
        });
        return { ok: true, status: 200, body: stream };
      }
      if (target.startsWith("/api/chats")) {
        return json({ items: [], total: 0, page: 1, page_size: 50 });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/chat/chat-cp"]}>
        <Routes>
          <Route path="/chat/:id" element={<ChatPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  expect(
    await screen.findByText("确认执行后将自动把结果回填至 Checkpointer 检查点并继续后续推理。"),
  ).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "确认调用 MCP" }));

  await waitFor(() => {
    expect(resumeBodies.length).toBe(1);
  });
  expect(resumeBodies[0]).toEqual({ threadId: "chat-turn-sql-1", cardId: "card-sql-1" });
  expect(await screen.findByText(/基础单位为/)).toBeTruthy();
  vi.unstubAllGlobals();
});

test("顶部会话标签栏支持溢出箭头/滚轮横向滚动，并同步展示进行中标签与后台执行提示", async () => {
  ensureChatTab("chat-run");
  ensureChatTab("chat-other-1");
  ensureChatTab("chat-other-2");

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const target = String(url);
      if (target === "/local/settings") {
        return json({
          root: "/tmp/work",
          ai: { baseUrl: "https://llm.test", model: "glm-5.3-flash", apiKeySet: true },
        });
      }
      if (target === "/local/agent/active-sessions") {
        return json({
          items: [
            {
              sessionId: "chat-run",
              kind: "skill",
              skillId: "requirement-draft",
              startedAt: "2026-12-14T01:00:00Z",
            },
          ],
        });
      }
      if (target === "/api/chats/chat-run") {
        return json({
          id: "chat-run",
          title: "录入需求：新品准入接入企微消息",
          pinned: false,
          last_message_at: "2026-12-14T01:00:00Z",
          created_at: "2026-12-14T01:00:00Z",
          updated_at: "2026-12-14T01:00:00Z",
          messages: [
            {
              id: "m-u1",
              session_id: "chat-run",
              seq: 1,
              role: "user",
              content_md: "/requirement-draft 新品准入接入企微消息",
              mentions: [],
              steps: [],
              status: "completed",
              error_message: "",
              action_cards: [],
              created_at: "2026-12-14T01:00:00Z",
              updated_at: "2026-12-14T01:00:00Z",
            },
          ],
        });
      }
      if (target.startsWith("/api/chats")) {
        return json({
          items: [
            {
              id: "chat-run",
              title: "录入需求：新品准入接入企微消息",
              pinned: false,
              last_message_at: "2026-12-14T01:00:00Z",
              created_at: "2026-12-14T01:00:00Z",
              updated_at: "2026-12-14T01:00:00Z",
            },
            {
              id: "chat-other-1",
              title: "查询商品基础单位",
              pinned: false,
              last_message_at: "2026-12-14T00:50:00Z",
              created_at: "2026-12-14T00:50:00Z",
              updated_at: "2026-12-14T00:50:00Z",
            },
            {
              id: "chat-other-2",
              title: "使用 Grok CLI 巡检",
              pinned: false,
              last_message_at: "2026-12-14T00:40:00Z",
              created_at: "2026-12-14T00:40:00Z",
              updated_at: "2026-12-14T00:40:00Z",
            },
          ],
          total: 3,
          page: 1,
          page_size: 50,
        });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/chat/chat-run"]}>
        <Routes>
          <Route path="/chat/:id" element={<ChatPage />} />
          <Route path="/chat" element={<ChatPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  // 1. 活跃后台会话在顶部标签栏和消息区均呈现进行中标识
  const tablist = await screen.findByRole("tablist", { name: "已打开的对话" });
  await waitFor(() => {
    const runningTab = within(tablist).getByRole("tab", {
      name: /录入需求：新品准入接入企微消息/,
    });
    expect(runningTab.getAttribute("data-running")).toBe("true");
    expect(runningTab.querySelector(".session-running-spinner")).toBeTruthy();
  });
  expect(await screen.findByText(/正在后台执行/)).toBeTruthy();

  // 2. 模拟标签栏水平溢出，验证边缘渐隐类名、滚轮横向滚动与左右翻页按钮
  let currentScrollLeft = 0;
  Object.defineProperty(tablist, "clientWidth", { configurable: true, value: 300 });
  Object.defineProperty(tablist, "scrollWidth", { configurable: true, value: 900 });
  Object.defineProperty(tablist, "scrollLeft", {
    configurable: true,
    get: () => currentScrollLeft,
    set: (v: number) => {
      currentScrollLeft = Math.max(0, Math.min(600, v));
    },
  });

  fireEvent.scroll(tablist);
  await waitFor(() => {
    expect(tablist.className).toContain("can-scroll-right");
    expect(screen.getByRole("button", { name: "向右滚动标签" })).toBeTruthy();
  });

  fireEvent.wheel(tablist, { deltaY: 160, deltaX: 0 });
  await waitFor(() => {
    expect(currentScrollLeft).toBe(160);
    expect(tablist.className).toContain("can-scroll-left");
    expect(screen.getByRole("button", { name: "向左滚动标签" })).toBeTruthy();
  });

  fireEvent.click(screen.getByRole("button", { name: "向右滚动标签" }));
  await waitFor(() => {
    expect(currentScrollLeft).toBe(400);
  });

  vi.unstubAllGlobals();
});

test("已完成的 Task Plan 卡片收口为紧凑回执：去重进度条/依赖标签/双份链接，支持复制本机路径并区分主次按钮", async () => {
  const copiedValues: string[] = [];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: vi.fn(async (text: string) => {
        copiedValues.push(text);
      }),
    },
  });

  const completedPlanCard = {
    id: "card-plan-done",
    session_id: "chat-plan-done",
    message_id: "m-plan-done",
    intent: "task_plan",
    title: "录入需求并生成本地 Workspace（ms-price）",
    status: "succeeded",
    payload: {
      summary:
        "先录入需求「特殊商品策略恢复到策略计算果粉限价差额」，再基于该需求生成本机 Workspace，并挂载 ms-price 仓库。",
      tasks: [
        {
          id: "t1",
          intent: "create_requirement",
          title: "创建需求 D-040",
          depends_on: [],
          enabled: true,
          payload: {
            key: "D-040",
            title: "特殊商品策略恢复到策略计算果粉限价差额",
            repositories: [],
          },
          preview: {},
          status: "succeeded",
          result: {
            id: "req-40",
            key: "D-040",
            href: "/requirements/req-40",
            label: "查看需求 D-040",
          },
          error_message: "",
        },
        {
          id: "t2",
          intent: "create_workspace",
          title: "生成本地 Workspace：requirement-d-040",
          depends_on: ["t1"],
          enabled: true,
          payload: {
            slug: "requirement-d-040",
            kind: "local",
            repositories: [
              {
                repository_id: "repo-1",
                alias: "ms-price",
                branch: "tzj_prod_special_str_1224",
                mode: "worktree",
              },
            ],
          },
          preview: {},
          status: "succeeded",
          result: {
            id: "ws-40",
            slug: "requirement-d-040",
            path: "/Users/jason/Documents/code-workspace/cw-requirement-d-040",
            href: "/workspaces/ws-40",
            label: "查看 Workspace requirement-d-040",
          },
          error_message: "",
        },
      ],
    },
    preview: { task_count: 2 },
    result: {
      completed_count: 2,
      total_count: 2,
      links: [
        { href: "/requirements/req-40", label: "查看需求 D-040" },
        { href: "/workspaces/ws-40", label: "查看 Workspace requirement-d-040" },
      ],
    },
    error_message: "",
    created_at: "2026-12-24T08:00:00Z",
    updated_at: "2026-12-24T08:01:00Z",
  };

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const target = String(url);
      if (target === "/local/settings") {
        return json({
          root: "/Users/jason/Documents/code-workspace",
          ai: { baseUrl: "https://llm.test", model: "glm-5.3-flash", apiKeySet: true },
        });
      }
      if (target === "/api/chats/chat-plan-done") {
        return json({
          id: "chat-plan-done",
          title: "D-040 创建回执",
          pinned: false,
          last_message_at: "2026-12-24T08:01:00Z",
          created_at: "2026-12-24T08:00:00Z",
          updated_at: "2026-12-24T08:01:00Z",
          messages: [
            {
              id: "m-plan-done",
              session_id: "chat-plan-done",
              seq: 1,
              role: "assistant",
              content_md: "已完成需求和本地 Workspace 创建。",
              mentions: [],
              steps: [],
              status: "completed",
              error_message: "",
              action_cards: [completedPlanCard],
              created_at: "2026-12-24T08:01:00Z",
              updated_at: "2026-12-24T08:01:00Z",
            },
          ],
        });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/chat/chat-plan-done"]}>
        <Routes>
          <Route path="/chat/:id" element={<ChatPage />} />
          <Route path="/requirements/:id" element={<div>需求详情</div>} />
          <Route path="/workspaces/:id" element={<div>工作区详情</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  const planArticle = await screen.findByLabelText(
    "任务执行计划：录入需求并生成本地 Workspace（ms-price）",
  );

  // P0: 已完成态隐藏冗余满格进度条、重复摘要、依赖步骤标签、重复步骤状态胶囊
  expect(within(planArticle).queryByLabelText("进度 2/2")).toBeNull();
  expect(within(planArticle).queryByText(/先录入需求「特殊商品策略/)).toBeNull();
  expect(within(planArticle).queryByText(/依赖步骤/)).toBeNull();
  expect(planArticle.querySelectorAll(".chat-task-status-pill")).toHaveLength(0);

  // P0: 跳转链接去重（每个资源只出现 1 次，且全部收口在 Footer，Workspace 链接为主按钮）
  const reqLinks = within(planArticle).getAllByRole("link", { name: /查看需求 D-040/ });
  const wsLinks = within(planArticle).getAllByRole("link", {
    name: /查看 Workspace requirement-d-040/,
  });
  expect(reqLinks).toHaveLength(1);
  expect(wsLinks).toHaveLength(1);
  expect(wsLinks[0].className).toContain("is-primary");
  expect(reqLinks[0].className).not.toContain("is-primary");

  // P1: 本机路径支持一键复制
  const copyBtn = within(planArticle).getByRole("button", { name: /复制路径/ });
  fireEvent.click(copyBtn);
  await waitFor(() => {
    expect(copiedValues).toEqual(["/Users/jason/Documents/code-workspace/cw-requirement-d-040"]);
    expect(within(planArticle).getByText("已复制")).toBeTruthy();
  });

  // 详情仍支持按需展开，且只读态收敛空字段与重复路径提示、仓库行不留移除按钮空列
  fireEvent.click(within(planArticle).getByText("生成本地 Workspace：requirement-d-040"));
  expect(await within(planArticle).findByDisplayValue("requirement-d-040")).toBeTruthy();
  expect(within(planArticle).queryByText(/尚未在设置页配置工作目录/)).toBeNull();
  expect(planArticle.querySelector(".chat-card-repos li.is-task-ws-repo.is-readonly")).toBeTruthy();

  fireEvent.click(within(planArticle).getByText("创建需求 D-040"));
  expect(await within(planArticle).findByDisplayValue("D-040")).toBeTruthy();
  expect(within(planArticle).queryByLabelText("需求内容（Markdown）")).toBeNull();
  expect(within(planArticle).queryByLabelText("验收项（每行一条）")).toBeNull();

  vi.unstubAllGlobals();
});

test("两步任务计划卡片：支持批量需求关联版本断点进度展示，以及版本归档延迟影响预览提示", async () => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/local/settings")
      return json({ root: "/tmp/work", ai: { model: "glm-5", apiKeySet: true } });
    if (url === "/local/team") return json({ enabled: false, member: "", displayName: "" });
    if (url === "/local/skills") return json({ items: [] });
    if (url === "/local/agent/active-sessions") return json({ items: [] });
    if (url.startsWith("/api/chats?"))
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    if (url.startsWith("/api/repositories"))
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    if (url === "/api/chats/chat-batch-archive") {
      return json({
        id: "chat-batch-archive",
        title: "2026-12-24版本排期",
        messages: [
          {
            id: "msg-ba-1",
            role: "assistant",
            content_md: "已编排两步任务计划。",
            steps: [],
            status: "completed",
            action_cards: [
              {
                id: "card-ba-1",
                session_id: "chat-batch-archive",
                message_id: "msg-ba-1",
                intent: "task_plan",
                title: "D-040、D-041 关联 2026-12-24 并归档",
                status: "partial_failed",
                payload: {
                  summary: "先关联需求再归档版本",
                  tasks: [
                    {
                      id: "t1",
                      intent: "schedule_requirement",
                      title: "关联 D-040、D-041 → 2026-12-24",
                      depends_on: [],
                      enabled: true,
                      requires_confirm: false,
                      status: "partial_failed",
                      payload: {
                        requirement_id: "req-40",
                        requirement_key: "D-040",
                        requirement_title: "特殊商品策略恢复",
                        requirements: [
                          {
                            requirement_id: "req-40",
                            requirement_key: "D-040",
                            requirement_title: "特殊商品策略恢复",
                          },
                          {
                            requirement_id: "req-41",
                            requirement_key: "D-041",
                            requirement_title: "渠道商品固定税率改造",
                          },
                        ],
                        release_date: "2026-12-24",
                        token: "tok-1",
                      },
                      preview: {
                        summary: "共 2 条需求（D-040、D-041），将排到 2026-12-24，并新建版本",
                      },
                      result: {
                        id: "rel-24",
                        name: "2026-12-24",
                        completed_requirement_ids: ["req-40"],
                        completed_requirement_keys: ["D-040"],
                        remaining_requirement_ids: ["req-41"],
                        remaining_requirement_keys: ["D-041"],
                      },
                      error_message:
                        "已关联 D-040；关联 D-041 失败：网络超时（可发送 resume 继续）",
                    },
                    {
                      id: "t2",
                      intent: "archive_release",
                      title: "归档版本 2026-12-24",
                      depends_on: ["t1"],
                      enabled: true,
                      requires_confirm: true,
                      status: "pending",
                      payload: {
                        release_id: "",
                        release_ref: "$task:t1",
                        release_name: "2026-12-24",
                        release_date: "2026-12-24",
                      },
                      preview: {
                        deferred_preview: true,
                        release_name: "2026-12-24",
                        release_date: "2026-12-24",
                        plan_summary:
                          "待前置「需求关联版本」完成后，系统将自动拉取最新归档影响预览并暂停确认。",
                        requirement_count: 0,
                        workspace_count: 0,
                        requirements: [],
                      },
                      result: {},
                      error_message: "",
                    },
                  ],
                },
                preview: { task_count: 2, has_confirm_gate: true },
                result: { completed_count: 0, total_count: 2, failed_task_id: "t1" },
                error_message: "已关联 D-040；关联 D-041 失败：网络超时（可发送 resume 继续）",
                created_at: "2026-12-25T08:00:00Z",
                updated_at: "2026-12-25T08:00:00Z",
              },
            ],
            created_at: "2026-12-25T08:00:00Z",
          },
        ],
      });
    }
    return json({ items: [], total: 0, page: 1, page_size: 100 });
  });
  vi.stubGlobal("fetch", fetchMock);

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/chat/chat-batch-archive"]}>
        <Routes>
          <Route path="/chat/:id" element={<ChatPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  const card = await screen.findByLabelText("任务执行计划：D-040、D-041 关联 2026-12-24 并归档");
  expect(within(card).getByText(/已关联 D-040，待续 D-041/)).toBeTruthy();
  expect(within(card).getByText(/特殊商品策略恢复（已关联）/)).toBeTruthy();
  expect(within(card).getByRole("button", { name: /继续关联剩余需求/ })).toBeTruthy();

  // 展开 t2 归档步骤：延迟影响预览不显示误导性的「0 条需求、0 个 Workspace」
  fireEvent.click(within(card).getByText("归档版本 2026-12-24"));
  expect(await within(card).findByText(/延迟影响预览：/)).toBeTruthy();
  expect(within(card).queryByText(/将随同归档 0 条需求/)).toBeNull();

  vi.unstubAllGlobals();
});

test("动态编排任务卡：绑定 StateGraph 检查点时，部分失败展示「交给 Agent 重规划」并在完成后自动唤醒 /resume", async () => {
  const resumeCalls: Array<{ threadId?: string; cardId?: string }> = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/local/settings") {
      return json({ root: "/tmp/work", ai: { model: "glm-5", apiKeySet: true } });
    }
    if (url === "/local/team") return json({ enabled: false, member: "", displayName: "" });
    if (url === "/local/skills") return json({ items: [] });
    if (url === "/local/agent/active-sessions") return json({ items: [] });
    if (url.startsWith("/local/agent/checkpoints")) {
      return json({
        items: [{ threadId: "thread-dyn-1", status: "interrupted", sessionId: "chat-dyn-ui" }],
      });
    }
    if (url === "/local/agent/sessions/chat-dyn-ui/resume" && init?.method === "POST") {
      resumeCalls.push(
        JSON.parse(String(init.body || "{}")) as { threadId?: string; cardId?: string },
      );
      return new Response("event: done\ndata: {}\n\n", {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }
    if (url === "/api/chats/chat-dyn-ui") {
      return json({
        id: "chat-dyn-ui",
        title: "动态编排测试",
        messages: [
          {
            id: "msg-dyn-1",
            role: "assistant",
            content_md: "已生成动态任务计划。",
            steps: [],
            status: "completed",
            action_cards: [
              {
                id: "card-dyn-1",
                session_id: "chat-dyn-ui",
                message_id: "msg-dyn-1",
                intent: "task_plan",
                title: "动态多步编排",
                status: "partial_failed",
                payload: {
                  summary: "两步动态编排",
                  tasks: [
                    {
                      id: "t1",
                      intent: "schedule_requirement",
                      title: "关联 D-040 → 2026-12-24",
                      depends_on: [],
                      enabled: true,
                      status: "succeeded",
                      payload: { requirement_id: "req-40", release_date: "2026-12-24" },
                      preview: {},
                      result: { id: "rel-24", name: "2026-12-24" },
                      error_message: "",
                    },
                    {
                      id: "t2",
                      intent: "send_notification",
                      title: "发送群通知",
                      depends_on: ["t1"],
                      enabled: true,
                      status: "failed",
                      payload: {},
                      preview: { deferred_preview: true, summary: "待前置完成后编译通知正文" },
                      result: {},
                      error_message: "未配置群机器人",
                    },
                  ],
                },
                preview: {
                  task_count: 2,
                  checkpoint_thread_id: "thread-dyn-1",
                  auto_resume_on_approve: true,
                },
                result: { completed_count: 1, total_count: 2, failed_task_id: "t2" },
                error_message: "未配置群机器人",
                created_at: "2026-12-25T08:00:00Z",
                updated_at: "2026-12-25T08:00:00Z",
              },
            ],
            created_at: "2026-12-25T08:00:00Z",
          },
        ],
      });
    }
    return json({ items: [], total: 0, page: 1, page_size: 100 });
  });
  vi.stubGlobal("fetch", fetchMock);

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/chat/chat-dyn-ui"]}>
        <Routes>
          <Route path="/chat/:id" element={<ChatPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  const card = await screen.findByLabelText("任务执行计划：动态多步编排");
  const replanBtn = await within(card).findByRole("button", { name: /交给 Agent 重规划/ });
  fireEvent.click(replanBtn);
  await waitFor(() => {
    expect(resumeCalls).toEqual([{ threadId: "thread-dyn-1", cardId: "card-dyn-1" }]);
  });

  vi.unstubAllGlobals();
});

test("Sub-Agent 子层级卡片独立于主对话轨迹，点击 Skill 产物卡或 CLI Worker 行均可打开右侧 SubAgentInspectorDrawer", async () => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/local/settings") {
      return json({
        root: "/tmp/work",
        ai: { baseUrl: "https://llm.test", model: "demo", apiKeySet: true },
      });
    }
    if (url === "/local/skills") return json({ items: [] });
    if (url.startsWith("/local/agent/runs/run-sub-1")) {
      return json({
        run: { runId: "run-sub-1", sessionId: "chat-sub-ui", status: "completed" },
        events: [
          {
            seq: 1,
            ts: "2026-12-25T09:00:00Z",
            kind: "tool_execution",
            agentId: "worker:application-platform-h5",
            title: "检索路由配置",
            durationMs: 180,
            data: {
              name: "search_code",
              args: { query: "deliveryStockSalesRatio" },
              summary: "命中 src/router/index.ts",
            },
          },
          {
            seq: 2,
            ts: "2026-12-25T09:00:01Z",
            kind: "tool_execution",
            agentId: "main",
            title: "调用 Skill：/repo-summary",
            durationMs: 620,
            data: {
              name: "run_skill",
              rawResult: {
                markdown:
                  "## 仓库技术栈分析\n\n- Vue 3 + Vite + Pinia\n- 路由文件位于 `src/router/index.ts`",
              },
            },
          },
        ],
      });
    }
    if (url === "/local/orchestrations/batch-sub-1") {
      return json({
        batch: {
          batchId: "batch-sub-1",
          workspaceId: "ws-h5",
          title: "分析 H5 与 Serverless 结构",
          status: "succeeded",
          createdAt: "2026-12-25T09:05:00Z",
          decisions: [],
          workers: [
            {
              dispatchId: "disp-claude-1",
              taskKey: "w1",
              role: "H5 前端调研",
              title: "梳理路由与页面结构",
              repositoryAlias: "application-platform-h5",
              agentId: "claude",
              tool: "claudecode-cli",
              transport: "acp",
              permissionMode: "plan",
              status: "succeeded",
              prompt: "梳理 application-platform-h5 的路由、状态管理与新增 H5 页面示例",
              livePlanEntries: [
                { content: "读取 src/router/index.ts", status: "completed" },
                { content: "整理新增页面开发文档", status: "completed" },
              ],
              reportedPlans: [
                {
                  id: "plan-h5-1",
                  title: "配送库销比 H5 页面开发方案",
                  relPath: "plans/delivery-stock-sales-ratio.md",
                  absPath: "/tmp/ws/plans/delivery-stock-sales-ratio.md",
                  targetFiles: [
                    "src/router/index.ts",
                    "src/views/deliveryStockSalesRatio/index.vue",
                  ],
                  reportedAt: "2026-12-25T09:06:00Z",
                },
              ],
              workerSummary: {
                summary: "已梳理完 H5 路由与页面骨架规范。",
                verificationCommand: "npm run typecheck",
                verificationPassed: true,
                reportedAt: "2026-12-25T09:06:30Z",
              },
            },
          ],
        },
      });
    }
    if (url === "/api/chats/chat-sub-ui") {
      return json({
        id: "chat-sub-ui",
        title: "Sub-Agent 抽屉测试",
        messages: [
          {
            id: "msg-sub-1",
            role: "assistant",
            content_md: "已完成仓库调研与 Worker 派发。",
            mentions: [],
            steps: [
              {
                id: "step-main-1",
                kind: "tool",
                title: "查询仓库列表",
                subtitle: "list_repositories",
                tool_name: "list_repositories",
                duration_ms: 40,
                status: "completed",
                summary: "找到 2 个仓库",
                detail: "",
              },
              {
                id: "step-sub-1",
                kind: "sub_agent",
                title: "仓库画像分析：application-platform-h5",
                subtitle: "repo-summary",
                tool_name: "repo-summary",
                duration_ms: 820,
                status: "completed",
                summary: "完成 6 次内部工具调用",
                detail: "",
                sub_agent: {
                  sub_agent_id: "sub-skill-1",
                  source: "skill",
                  engine: "repo-summary",
                  target: "application-platform-h5",
                  run_id: "run-sub-1",
                  stats: { tool_calls: 6 },
                  artifact_preview: "Vue 3 + Vite + Pinia 技术栈摘要",
                },
              },
            ],
            status: "completed",
            error_message: "",
            action_cards: [
              {
                id: "card-disp-1",
                session_id: "chat-sub-ui",
                message_id: "msg-sub-1",
                intent: "dispatch_workers",
                title: "派发 Claude 调研 H5 路由",
                status: "succeeded",
                payload: { workspace_id: "ws-h5", workspace_slug: "h5-research", workers: [] },
                preview: { workspace_slug: "h5-research" },
                result: { batch_id: "batch-sub-1", workspace_id: "ws-h5" },
                error_message: "",
                created_at: "2026-12-25T09:05:00Z",
                updated_at: "2026-12-25T09:06:00Z",
              },
            ],
            created_at: "2026-12-25T09:00:00Z",
            updated_at: "2026-12-25T09:06:00Z",
          },
        ],
      });
    }
    return json({ items: [], total: 0, page: 1, page_size: 100 });
  });
  vi.stubGlobal("fetch", fetchMock);

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/chat/chat-sub-ui"]}>
        <Routes>
          <Route path="/chat/:id" element={<ChatPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  // 1. 主轨迹只统计主 Agent 的 1 次工具调用，Sub-Agent 渲染在独立子层级区域
  expect(await screen.findByText(/调用了 1 次工具/)).toBeTruthy();
  const subGroup = screen.getByRole("region", { name: "Sub-Agent 子任务执行产物" });
  expect(within(subGroup).getByText("Sub-Agent 子层级执行（1）")).toBeTruthy();

  // 2. 点击 Skill Sub-Agent 卡片，滑出右侧 SubAgentInspectorDrawer 查看执行过程与产物报告
  fireEvent.click(
    within(subGroup).getByRole("button", {
      name: "查看 Sub-Agent 执行详情：仓库画像分析：application-platform-h5",
    }),
  );
  const drawer = await screen.findByRole("complementary", {
    name: "Sub-Agent 执行详情：仓库画像分析：application-platform-h5",
  });
  expect(await within(drawer).findByText("检索路由配置")).toBeTruthy();
  expect(within(drawer).getByText(/命中 src\/router\/index\.ts/)).toBeTruthy();

  fireEvent.click(within(drawer).getByRole("tab", { name: "产物与报告" }));
  expect(await within(drawer).findByText(/Vue 3 \+ Vite \+ Pinia/)).toBeTruthy();

  // 3. 点击 dispatch_workers 内的外部 CLI Worker 行，抽屉切换为该 Worker 的实时执行过程与 Plan 产物
  const workerRowBtn = await screen.findByRole("button", {
    name: "查看子 Agent 执行详情：H5 前端调研 梳理路由与页面结构",
  });
  fireEvent.click(workerRowBtn);
  const workerDrawer = await screen.findByRole("complementary", {
    name: "Sub-Agent 执行详情：梳理路由与页面结构",
  });
  expect(await within(workerDrawer).findByText(/梳理 application-platform-h5 的路由/)).toBeTruthy();
  expect(within(workerDrawer).getByText("读取 src/router/index.ts")).toBeTruthy();

  fireEvent.click(within(workerDrawer).getByRole("tab", { name: "产物与报告" }));
  expect(await within(workerDrawer).findByText("配送库销比 H5 页面开发方案")).toBeTruthy();
  expect(within(workerDrawer).getByText(/npm run typecheck/)).toBeTruthy();

  fireEvent.click(within(workerDrawer).getByRole("button", { name: "关闭 Sub-Agent 详情" }));
  expect(screen.queryByRole("complementary", { name: /Sub-Agent 执行详情/ })).toBeNull();

  vi.unstubAllGlobals();
});
