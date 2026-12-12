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

test("透视台默认关闭零额外请求，打开后展示 0 隐藏 Wire 原始报文（含 Authorization）与全量事件流及双版本截断对比", async () => {
  if (typeof window.localStorage?.removeItem === "function") {
    window.localStorage.removeItem("cwm.chat.xray.open");
  }
  let runsRequested = 0;

  const sampleRun = {
    runId: "run-1",
    source: "recorder",
    kind: "chat",
    sessionId: "s-1",
    messageId: "m-asst-1",
    userPrompt: "查一下建品需求",
    model: "glm-5.3-flash",
    status: "succeeded",
    startedAt: "2026-12-11T01:00:00.000Z",
    finishedAt: "2026-12-11T01:00:05.000Z",
    durationMs: 5000,
    eventCount: 5,
    totalBytes: 4096,
    stats: {
      llmCalls: 1,
      toolCalls: 1,
      guardrails: 1,
      subAgents: 0,
      promptTokens: 1200,
      completionTokens: 200,
    },
    filePath: "/Users/jason/.cwm-client/agent-runs/s-1/run-1.jsonl",
  };

  const sampleEvents = [
    {
      seq: 1,
      ts: "2026-12-11T01:00:00.000Z",
      runId: "run-1",
      agentId: "main",
      kind: "context_assembled",
      title: "上下文组装完成（窗口内 2/2 条历史）",
      source: {
        file: "frontend/client/agent-routes.ts",
        fn: "POST /local/agent/sessions/:id/turns",
      },
      payloadBytes: 512,
      data: {
        systemParts: {
          systemBase: "基础系统提示",
          rules: "核心规则文本",
          skillIndexPrompt: "- /code-search：代码检索",
        },
        history: [
          {
            index: 0,
            role: "user",
            inWindow: false,
            trimmedByWindow: true,
            hasActionCards: false,
            content: "很早之前的历史消息",
            tokensEstimated: 12,
          },
          {
            index: 1,
            role: "assistant",
            inWindow: true,
            trimmedByWindow: false,
            hasActionCards: true,
            content: "最近回复\n\n[历史操作卡片状态]\n- 已完成",
            tokensEstimated: 20,
          },
        ],
      },
    },
    {
      seq: 2,
      ts: "2026-12-11T01:00:01.000Z",
      runId: "run-1",
      agentId: "main",
      round: 1,
      kind: "llm_request",
      title: "LLM 请求 · Round 1",
      source: {
        file: "frontend/client/runtime/ai/llm-client.ts",
        fn: "completeChat",
      },
      payloadBytes: 600,
      data: {
        url: "https://llm.test/v1/chat/completions",
        method: "POST",
        headers: {
          Authorization: "Bearer sk-visible-local-key",
          "Content-Type": "application/json",
        },
        timeoutMs: 120000,
        estimatedPromptTokens: 1180,
        body: {
          model: "glm-5.3-flash",
          messages: [
            { role: "system", content: "基础系统提示" },
            { role: "user", content: "查一下建品需求" },
          ],
        },
      },
    },
    {
      seq: 3,
      ts: "2026-12-11T01:00:02.000Z",
      runId: "run-1",
      agentId: "main",
      round: 1,
      durationMs: 1200,
      kind: "llm_response",
      title: "LLM 响应 · Round 1（HTTP 200）",
      source: {
        file: "frontend/client/runtime/ai/llm-client.ts",
        fn: "completeChat",
      },
      payloadBytes: 420,
      data: {
        ok: true,
        status: 200,
        finishReason: "tool_calls",
        thinking: "先调用 search_requirements 检索建品需求。",
        content: "已检索完成。",
        toolCalls: [{ id: "c1", name: "search_requirements", arguments: '{"keyword":"建品"}' }],
        usage: { promptTokens: 1200, completionTokens: 200 },
      },
    },
    {
      seq: 4,
      ts: "2026-12-11T01:00:03.000Z",
      runId: "run-1",
      agentId: "main",
      round: 1,
      durationMs: 85,
      kind: "tool_execution",
      title: "调用工具 search_requirements",
      source: {
        file: "frontend/client/agent-tools.ts",
        fn: "createChatAgentTools.search_requirements",
      },
      payloadBytes: 800,
      data: {
        toolName: "search_requirements",
        name: "search_requirements",
        args: { keyword: "建品" },
        rawResult: { items: [{ key: "#1001", rawMarker: "RAW_FULL_DATA_MARKER" }] },
        rawChars: 35000,
        modelVisibleContent: '{"truncated":true,"hint":"缩小范围","preview":"..."}',
        modelVisibleChars: 54,
        truncated: true,
        summary: "命中 1 条",
      },
    },
    {
      seq: 5,
      ts: "2026-12-11T01:00:04.000Z",
      runId: "run-1",
      agentId: "main",
      round: 1,
      kind: "guardrail_event",
      title: "工具返回超限，已包装为合法 JSON 截断对象",
      source: {
        file: "frontend/client/runtime/ai/chat-agent.ts",
        fn: "truncateToolOutput",
      },
      payloadBytes: 300,
      data: { rule: "P-01_tool_output_json_truncation" },
    },
  ];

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
      if (target === "/local/skills") return json({ items: [] });
      if (target.startsWith("/local/agent/context-meta")) {
        return json({
          model: "glm-5.3-flash",
          context_limit: 128000,
          context_limit_source: "known_model",
          history_window_messages: 16,
          system_prompt: { tokens: 100, chars: 200, preview: "" },
          rules: { tokens: 100, chars: 200, count: 6, preview: "" },
          skills: { tokens: 0, index_tokens: 0, active_tokens: 0, count: 0, items: [] },
          tools: { tokens: 100, count: 1, items: [] },
          mcp_tools: { tokens: 0, count: 0, items: [] },
          last_turn_usage: null,
        });
      }
      if (target.startsWith("/api/chats?page_size=")) {
        return json({
          items: [
            {
              id: "s-1",
              title: "测试对话",
              pinned: false,
              last_message_at: null,
              created_at: "",
              updated_at: "",
            },
          ],
          total: 1,
          page: 1,
          page_size: 50,
        });
      }
      if (target === "/api/chats/s-1") {
        return json({
          id: "s-1",
          title: "测试对话",
          pinned: false,
          last_message_at: null,
          created_at: "",
          updated_at: "",
          messages: [
            {
              id: "m-user-1",
              session_id: "s-1",
              seq: 1,
              role: "user",
              content_md: "查一下建品需求",
              mentions: [],
              steps: [],
              status: "completed",
              error_message: "",
              action_cards: [],
              created_at: "",
              updated_at: "",
            },
            {
              id: "m-asst-1",
              session_id: "s-1",
              seq: 2,
              role: "assistant",
              content_md: "已查到建品需求。",
              mentions: [],
              steps: [],
              status: "completed",
              error_message: "",
              action_cards: [],
              created_at: "",
              updated_at: "",
            },
          ],
        });
      }
      if (target.startsWith("/local/agent/runs?")) {
        runsRequested += 1;
        return json({ items: [sampleRun], maxRuns: 500 });
      }
      if (target.startsWith("/local/agent/runs/run-1")) {
        return json({ run: sampleRun, events: sampleEvents });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/chat/s-1"]}>
        <Routes>
          <Route path="/chat/:id" element={<ChatPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  await screen.findByText("已查到建品需求。");
  expect(runsRequested).toBe(0);
  expect(screen.queryByLabelText("Agent 全量透视台")).toBeNull();

  // Click per-message X-Ray button to open drawer focused on this message's run
  fireEvent.click(screen.getByRole("button", { name: "透视该条回复的完整运行档案" }));

  const drawer = await screen.findByLabelText("Agent 全量透视台");
  await waitFor(() => expect(runsRequested).toBeGreaterThan(0));

  // Default view is true IDE Execution Tree (Tree) with role="tree" & docked inspector
  await waitFor(() => {
    expect(within(drawer).getByRole("tree")).toBeTruthy();
    expect(within(drawer).getByText("main")).toBeTruthy();
    expect(within(drawer).getByLabelText("选中节点详情检查器")).toBeTruthy();
  });

  // Switch to Flowchart tab and verify interactive SVG + Mermaid export button
  fireEvent.click(within(drawer).getByRole("tab", { name: /流程图/ }));
  expect(within(drawer).getByRole("img", { name: "Agent 事件流交互式 SVG 流程图" })).toBeTruthy();
  expect(within(drawer).getByRole("button", { name: /复制 Mermaid 源码/ })).toBeTruthy();

  // Switch to Wire view: displays raw unredacted Authorization header, trimmed history marker, and thinking
  fireEvent.click(within(drawer).getByRole("tab", { name: /逐轮 LLM 原始报文/ }));
  await waitFor(() => {
    expect(within(drawer).getByText(/sk-visible-local-key/)).toBeTruthy();
  });
  expect(within(drawer).getByText(/已滑出窗口（未发送给模型）/)).toBeTruthy();
  expect(within(drawer).getByText(/先调用 search_requirements 检索建品需求/)).toBeTruthy();

  // Switch to Guardrails & Ledger view
  fireEvent.click(within(drawer).getByRole("tab", { name: /护栏与账本/ }));
  expect(within(drawer).getByText(/护栏触发明细/)).toBeTruthy();
  expect(
    within(drawer).getAllByText(/P-01_tool_output_json_truncation/).length,
  ).toBeGreaterThanOrEqual(1);

  // Switch to Knowledge Concept Map (8 layers) and jump directly from lit hit seq to Raw Stream
  fireEvent.click(within(drawer).getByRole("tab", { name: /知识图谱/ }));
  expect(within(drawer).getByText(/AI Agent 全链路 8 层专业知识图谱/)).toBeTruthy();
  expect(within(drawer).getByText("模型协议与流式通信层")).toBeTruthy();
  expect(within(drawer).getByText("确定性护栏与防幻觉层")).toBeTruthy();
  fireEvent.click(within(drawer).getAllByRole("button", { name: "#004" })[0]!);

  // Jumped automatically to Raw Stream with 0 hiding (all 5 events remain visible) and auto-rendered flowchart for completed run
  expect(within(drawer).getByRole("img", { name: "Agent 事件流交互式 SVG 流程图" })).toBeTruthy();
  const items = within(drawer).getAllByRole("listitem");
  expect(items).toHaveLength(5);

  // Code source badge (file ▸ fn) visible on event rows
  expect(
    within(items[3]!).getAllByText(/createChatAgentTools\.search_requirements/).length,
  ).toBeGreaterThanOrEqual(1);

  // Search highlights without hiding any of the 5 events
  fireEvent.change(within(drawer).getByLabelText("在全量事件流中高亮搜索"), {
    target: { value: "guardrail" },
  });
  expect(within(drawer).getAllByRole("listitem")).toHaveLength(5);

  // #004 was auto-expanded by jump: verify annotated JSON tree with Chinese comments + 1-click toggle to pure raw JSON
  expect(within(items[3]!).getByLabelText("带中文注释的交互式 JSON 树")).toBeTruthy();
  expect(within(items[3]!).getAllByText(/该事件对应的源码定位/).length).toBeGreaterThanOrEqual(1);
  expect(within(items[3]!).getByText(/实际喂回给 LLM 的截断包装/)).toBeTruthy();
  fireEvent.click(within(items[3]!).getByRole("button", { name: "原始 JSON" }));
  expect(within(items[3]!).getAllByText(/RAW_FULL_DATA_MARKER/).length).toBeGreaterThanOrEqual(2);

  // Toggle fullscreen and close with Escape
  fireEvent.click(within(drawer).getByRole("button", { name: "全屏展开透视台" }));
  expect(drawer.className).toContain("is-fullscreen");
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.queryByLabelText("Agent 全量透视台")).toBeNull();
});

test("执行树展示 Multi-Agent Wave 并发 Sub-Agent 内部步骤，护栏专席展示四维预算与证据账本核验明细", async () => {
  if (typeof window.localStorage?.removeItem === "function") {
    window.localStorage.removeItem("cwm.chat.xray.open");
  }
  const multiRun = {
    runId: "run-multi-1",
    source: "recorder",
    kind: "skill",
    sessionId: "s-m",
    skillId: "code-search",
    userPrompt: "全链路分析",
    model: "glm-5.3-flash",
    status: "succeeded",
    startedAt: "2026-12-11T02:00:00.000Z",
    eventCount: 6,
    totalBytes: 2048,
    stats: {
      llmCalls: 2,
      toolCalls: 1,
      guardrails: 1,
      subAgents: 1,
      promptTokens: 800,
      completionTokens: 200,
    },
    filePath: "/tmp/run-multi-1.jsonl",
  };
  const multiEvents = [
    {
      seq: 1,
      ts: "2026-12-11T02:00:00.000Z",
      runId: "run-multi-1",
      agentId: "coordinator",
      kind: "context_assembled",
      title: "code-search 目录组装完成",
      data: { readyCount: 10 },
    },
    {
      seq: 2,
      ts: "2026-12-11T02:00:01.000Z",
      runId: "run-multi-1",
      agentId: "worker:orders-ms#w1-1",
      parentAgentId: "coordinator",
      wave: 1,
      kind: "subagent_lifecycle",
      title: "派发仓级 Sub-Agent · orders-ms",
      source: {
        file: "frontend/client/skills/builtin/code-search/repo-worker.ts",
        fn: "runSingleRepoWorker",
      },
      data: { phase: "start", repo: "orders-ms", objective: "核查订单建档" },
    },
    {
      seq: 3,
      ts: "2026-12-11T02:00:02.000Z",
      runId: "run-multi-1",
      agentId: "worker:orders-ms#w1-1",
      parentAgentId: "coordinator",
      wave: 1,
      round: 1,
      kind: "tool_execution",
      title: "调用工具 read_code_slice",
      data: { name: "read_code_slice", args: { path: "src/Order.java" }, rawResult: { lines: 10 } },
    },
    {
      seq: 4,
      ts: "2026-12-11T02:00:03.000Z",
      runId: "run-multi-1",
      agentId: "worker:orders-ms#w1-1",
      parentAgentId: "coordinator",
      wave: 1,
      round: 1,
      kind: "budget_tick",
      title: "预算水位 · worker",
      data: {
        tokens: 1500,
        maxTokens: 120000,
        toolRounds: 1,
        maxToolRounds: 10,
        remainingMs: 75000,
        reserveMs: 22000,
        failed: 0,
        maxFailures: 6,
        forced: false,
        forceReasons: [],
      },
    },
    {
      seq: 5,
      ts: "2026-12-11T02:00:04.000Z",
      runId: "run-multi-1",
      agentId: "coordinator",
      kind: "evidence_ledger",
      title: "证据账本核验完成",
      data: {
        verification: {
          totalRefsChecked: 2,
          verifiedCount: 1,
          touchedRepos: ["orders-ms"],
          touchedFilesCount: 1,
          abbreviatedRefs: [],
          unverifiedRefs: [
            {
              raw: "`orders-ms:src/Fake.java:L1-L5`",
              repo: "orders-ms",
              path: "src/Fake.java",
              reason: "本机仓库中不存在该文件",
            },
          ],
        },
        observedEntries: [
          {
            repo: "orders-ms",
            path: "src/Order.java",
            source: "read_code_slice",
            startLine: 1,
            endLine: 40,
          },
        ],
      },
    },
  ];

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
      if (target === "/local/skills") return json({ items: [] });
      if (target.startsWith("/local/agent/context-meta")) {
        return json({
          model: "glm-5.3-flash",
          context_limit: 128000,
          context_limit_source: "known_model",
          history_window_messages: 16,
          system_prompt: { tokens: 100, chars: 200, preview: "" },
          rules: { tokens: 100, chars: 200, count: 6, preview: "" },
          skills: { tokens: 0, index_tokens: 0, active_tokens: 0, count: 0, items: [] },
          tools: { tokens: 100, count: 1, items: [] },
          mcp_tools: { tokens: 0, count: 0, items: [] },
          last_turn_usage: null,
        });
      }
      if (target.startsWith("/api/chats?page_size=")) {
        return json({ items: [], total: 0, page: 1, page_size: 50 });
      }
      if (target.startsWith("/local/agent/runs?")) {
        return json({ items: [multiRun], maxRuns: 500 });
      }
      if (target.startsWith("/local/agent/runs/run-multi-1")) {
        return json({ run: multiRun, events: multiEvents });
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
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  fireEvent.click(screen.getByRole("button", { name: "打开或关闭 Agent 全量透视台" }));
  const drawer = await screen.findByLabelText("Agent 全量透视台");

  // Execution Tree shows true IDE tree with Wave 1 branch, expandable Sub-Agent internal tool call & docked inspector
  const treePane = await within(drawer).findByLabelText("Agent 调用执行树");
  await waitFor(() => {
    expect(within(treePane).getByRole("tree")).toBeTruthy();
    expect(within(treePane).getByText(/Wave 1 并发 Sub-Agent 派发/)).toBeTruthy();
  });
  fireEvent.click(within(treePane).getByText("全部展开"));
  expect(within(treePane).getByText(/调用工具 read_code_slice/)).toBeTruthy();

  // Select the subagent_lifecycle node to inspect its inline concept badge in the docked inspector
  fireEvent.click(within(treePane).getByText(/派发仓级 Sub-Agent · orders-ms/));
  const inspector = within(drawer).getByLabelText("选中节点详情检查器");
  fireEvent.click(within(inspector).getAllByRole("button", { name: /波次并发多智能体编排/ })[0]!);
  expect(within(inspector).getByText(/Orchestrator-Worker Wave Dispatch/)).toBeTruthy();

  // Guardrails & Evidence Ledger tab displays 4D budget table and full observed/unverified files
  fireEvent.click(within(drawer).getByRole("tab", { name: /护栏与账本/ }));
  expect(within(drawer).getByText(/1500 \/ 120000/)).toBeTruthy();
  expect(within(drawer).getByText("src/Order.java")).toBeTruthy();
  expect(within(drawer).getByText(/本机仓库中不存在该文件/)).toBeTruthy();
});
