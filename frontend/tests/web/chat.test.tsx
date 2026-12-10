import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { ChatPage } from "../../src/pages/chat/ChatPage.tsx";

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

  // 验证推理/工具步骤和确认动作卡片渲染
  expect(await screen.findByText("整理创建需求提案")).toBeTruthy();
  expect(screen.getByText("for 1.2s")).toBeTruthy();
  expect(await screen.findByText("创建需求 #42001")).toBeTruthy();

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

  // 1. Beautiful UI 风格可折叠思考总览与三态标签区分
  const trigger = await screen.findByRole("button", { name: /思考了 4\.0 秒/ });
  expect(trigger.textContent).toContain("1 次工具调用");
  expect(trigger.textContent).toContain("1 次 MCP 调用");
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

  // 折叠与重新展开总览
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
