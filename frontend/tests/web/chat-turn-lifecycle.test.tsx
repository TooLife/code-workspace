import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { ensureChatTab, resetChatDraftStore } from "../../src/lib/chat-draft-store.ts";
import { ChatPage } from "../../src/pages/chat/ChatPage.tsx";

beforeEach(() => {
  resetChatDraftStore();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function json(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (): string => "application/json" },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function createControlledSseResponse() {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl;
    },
  });
  return {
    response: new Response(body, {
      status: 200,
      headers: { "Content-Type": "text/event-stream; charset=utf-8" },
    }),
    push(event: string, data: unknown) {
      controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
    },
    close() {
      controller.close();
    },
  };
}

test("切回进行中的会话时自动重连 /stream 恢复 snapshot、不重复用户气泡，且点击停止调用 /cancel", async () => {
  ensureChatTab("chat-bg");
  const sse = createControlledSseResponse();
  let cancelCalls = 0;
  let streamCalls = 0;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const target = String(url);
      if (target === "/local/settings") {
        return json({
          root: "/tmp/work",
          ai: { baseUrl: "https://llm.test", model: "deepseek-flash", apiKeySet: true },
        });
      }
      if (target === "/local/agent/active-sessions") {
        return json({
          items: [
            {
              sessionId: "chat-bg",
              runId: "run-bg-1",
              kind: "chat",
              startedAt: "2026-12-17T06:00:00Z",
            },
          ],
        });
      }
      if (target === "/api/chats/chat-bg") {
        return json({
          id: "chat-bg",
          title: "后台运行中的对话",
          pinned: false,
          last_message_at: "2026-12-17T06:00:00Z",
          created_at: "2026-12-17T06:00:00Z",
          updated_at: "2026-12-17T06:00:00Z",
          messages: [
            {
              id: "m-user-1",
              session_id: "chat-bg",
              seq: 1,
              role: "user",
              content_md: "once again",
              mentions: [],
              steps: [],
              status: "completed",
              error_message: "",
              action_cards: [],
              created_at: "2026-12-17T06:00:00Z",
              updated_at: "2026-12-17T06:00:00Z",
            },
          ],
        });
      }
      if (target === "/local/agent/sessions/chat-bg/stream") {
        streamCalls += 1;
        return sse.response;
      }
      if (target === "/local/agent/sessions/chat-bg/cancel" && init?.method === "POST") {
        cancelCalls += 1;
        return json({ cancelled: true, sessionId: "chat-bg" });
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
      <MemoryRouter initialEntries={["/chat/chat-bg"]}>
        <Routes>
          <Route path="/chat/:id" element={<ChatPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  await waitFor(() => {
    expect(streamCalls).toBe(1);
  });

  act(() => {
    sse.push("snapshot", {
      sessionId: "chat-bg",
      runId: "run-bg-1",
      kind: "chat",
      startedAt: "2026-12-17T06:00:00Z",
      isResume: false,
      userMessageId: "m-user-1",
      userContent: "once again",
      userMentions: [],
      assistantContent: "已恢复的前半段内容，",
      steps: [
        {
          id: "step-1",
          kind: "thinking",
          title: "意图分析与规划",
          subtitle: "deepseek-flash",
          duration_ms: 800,
          status: "running",
          summary: "正在分析",
          detail: "分析中",
        },
      ],
      pendingProposals: [],
      error: "",
      seq: 3,
    });
  });

  expect(await screen.findByText(/已恢复的前半段内容，/)).toBeTruthy();
  expect(screen.getAllByText("once again")).toHaveLength(1);

  act(() => {
    sse.push("text_delta", { type: "text_delta", delta: "继续流式输出。" });
  });
  expect(await screen.findByText(/继续流式输出。/)).toBeTruthy();

  const stopBtn = screen.getByRole("button", { name: "停止生成" });
  fireEvent.click(stopBtn);
  await waitFor(() => {
    expect(cancelCalls).toBe(1);
  });

  act(() => {
    sse.push("error", { message: "已停止本次生成" });
    sse.close();
  });
});

test("离开会话页仅断开订阅不调用 /cancel，切换其他标签仍可独立发送", async () => {
  ensureChatTab("chat-a");
  ensureChatTab("chat-b");
  const sseA = createControlledSseResponse();
  let sseAAborted = false;
  let cancelCalls = 0;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const target = String(url);
      if (target === "/local/settings") {
        return json({
          root: "/tmp/work",
          ai: { baseUrl: "https://llm.test", model: "deepseek-flash", apiKeySet: true },
        });
      }
      if (target === "/local/agent/sessions/chat-a/turns" && init?.method === "POST") {
        init.signal?.addEventListener("abort", () => {
          sseAAborted = true;
        });
        return sseA.response;
      }
      if (target.endsWith("/cancel")) {
        cancelCalls += 1;
        return json({ cancelled: true });
      }
      if (target === "/api/chats/chat-a" || target === "/api/chats/chat-b") {
        const id = target.endsWith("chat-a") ? "chat-a" : "chat-b";
        return json({
          id,
          title: id === "chat-a" ? "对话 A" : "对话 B",
          pinned: false,
          last_message_at: null,
          created_at: "2026-12-17T06:00:00Z",
          updated_at: "2026-12-17T06:00:00Z",
          messages: [],
        });
      }
      if (target.startsWith("/api/chats")) {
        return json({
          items: [
            { id: "chat-a", title: "对话 A", pinned: false, last_message_at: null },
            { id: "chat-b", title: "对话 B", pinned: false, last_message_at: null },
          ],
          total: 2,
          page: 1,
          page_size: 50,
        });
      }
      if (target === "/local/agent/active-sessions") {
        return json({ items: [] });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { unmount } = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/chat/chat-a"]}>
        <Routes>
          <Route path="/chat/:id" element={<ChatPage />} />
          <Route path="/workspaces" element={<div>工作台页面</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  const textarea = (await screen.findByLabelText("对话输入框")) as HTMLTextAreaElement;
  fireEvent.change(textarea, { target: { value: "任务 A" } });
  fireEvent.click(screen.getByRole("button", { name: "发送消息" }));

  await waitFor(() => {
    expect(screen.getByRole("button", { name: "停止生成" })).toBeTruthy();
  });

  // 切到对话 B：应断开 A 的订阅而不触发 /cancel，且 B 输入框可用
  fireEvent.click(screen.getByRole("tab", { name: "对话 B" }).querySelector("button")!);
  await waitFor(() => {
    expect(sseAAborted).toBe(true);
  });
  expect(cancelCalls).toBe(0);
  const textareaB = (await screen.findByLabelText("对话输入框")) as HTMLTextAreaElement;
  expect(textareaB.disabled).toBe(false);

  unmount();
  expect(cancelCalls).toBe(0);
});

test("删除正在运行的会话时会先调用 /cancel 再调用 DELETE /api/chats/:id", async () => {
  ensureChatTab("chat-del");
  const sse = createControlledSseResponse();
  const order: string[] = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const target = String(url);
      const method = (init?.method || "GET").toUpperCase();
      if (target === "/local/settings") {
        return json({
          root: "/tmp/work",
          ai: { baseUrl: "https://llm.test", model: "deepseek-flash", apiKeySet: true },
        });
      }
      if (target === "/local/agent/sessions/chat-del/turns" && method === "POST") {
        return sse.response;
      }
      if (target === "/local/agent/sessions/chat-del/cancel" && method === "POST") {
        order.push("cancel");
        return json({ cancelled: true, sessionId: "chat-del" });
      }
      if (target === "/api/chats/chat-del" && method === "DELETE") {
        order.push("delete");
        return {
          ok: true,
          status: 204,
          headers: { get: (): string => "" },
          text: async (): Promise<string> => "",
        };
      }
      if (target === "/api/chats/chat-del") {
        return json({
          id: "chat-del",
          title: "待删除对话",
          pinned: false,
          last_message_at: null,
          created_at: "2026-12-17T06:00:00Z",
          updated_at: "2026-12-17T06:00:00Z",
          messages: [],
        });
      }
      if (target.startsWith("/api/chats")) {
        return json({ items: [], total: 0, page: 1, page_size: 50 });
      }
      if (target === "/local/agent/active-sessions") {
        return json({ items: [] });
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
          <Route path="/chat" element={<ChatPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  const textarea = (await screen.findByLabelText("对话输入框")) as HTMLTextAreaElement;
  fireEvent.change(textarea, { target: { value: "执行中" } });
  fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
  await waitFor(() => {
    expect(screen.getByRole("button", { name: "停止生成" })).toBeTruthy();
  });

  fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "删除当前对话" }));

  await waitFor(() => {
    expect(order).toEqual(["cancel", "delete"]);
  });
});
