import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { resetChatDraftStore, setChatDraft } from "../../src/lib/chat-draft-store.ts";
import { claimPasteEvent, extractImagesFromClipboard } from "../../src/lib/chat-image-upload.ts";
import { buildContextUsageSnapshot } from "../../src/lib/context-usage.ts";
import { ChatPage } from "../../src/pages/chat/ChatPage.tsx";
import { XRayWireInspector } from "../../src/pages/chat/xray/XRayWireInspector.tsx";
import { AiRoutingPanel } from "../../src/pages/settings/AiRoutingPanel.tsx";

beforeEach(() => {
  resetChatDraftStore();
});

type MockFetchResponse = {
  ok: boolean;
  status: number;
  headers: { get: () => string };
  json?: () => Promise<unknown>;
  text?: () => Promise<string>;
  body?: ReadableStream<Uint8Array>;
};

function json(body: unknown, status = 200): MockFetchResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => "application/json" },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function makeSseResponse(chunks: string[]): MockFetchResponse {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return {
    ok: true,
    status: 200,
    headers: { get: () => "text/event-stream; charset=utf-8" },
    body: stream,
  };
}

function renderChat(initialPath = "/chat/sess-img-1") {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[initialPath]}>
        <Routes>
          <Route path="/chat" element={<ChatPage />} />
          <Route path="/chat/:id" element={<ChatPage />} />
          <Route path="/settings" element={<div>设置页</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

test("ChatPage 支持截图粘贴上传、纯图片 Enter 发送、删除未发图、灯箱预览与查看 AI 解析", async () => {
  const deletedIds: string[] = [];
  let lastTurnBody: Record<string, unknown> | null = null;
  const sessionMessages: Array<Record<string, unknown>> = [
    {
      id: "msg-history-1",
      session_id: "sess-img-1",
      seq: 1,
      role: "user",
      content_md: "历史报错截图",
      mentions: [],
      steps: [],
      status: "completed",
      error_message: "",
      action_cards: [],
      attachments: [
        {
          id: "att-hist-1",
          filename: "stacktrace.png",
          mime_type: "image/png",
          size_bytes: 12040,
          width: 1280,
          height: 720,
          vision_summary: "NullPointerException at FooService.java:42",
          vision_model: "qwen-vl-max",
          url: "/api/chats/attachments/att-hist-1",
        },
      ],
      created_at: "2026-12-23T02:00:00Z",
      updated_at: "2026-12-23T02:00:00Z",
    },
  ];
  let uploadSeq = 0;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit): Promise<MockFetchResponse> => {
      const target = String(url);
      const method = (init?.method || "GET").toUpperCase();
      if (target === "/local/settings") {
        return json({
          root: "/tmp/work",
          ai: { baseUrl: "https://llm.test", model: "deepseek-chat", apiKeySet: true },
        });
      }
      if (target.startsWith("/local/agent/context-meta")) {
        return json({
          model: "deepseek-chat",
          context_limit: 128000,
          context_limit_source: "known_model",
          history_window_messages: 16,
          system_prompt: { tokens: 400, chars: 1200, preview: "" },
          rules: { tokens: 200, chars: 600, count: 3, preview: "" },
          tools: { tokens: 500, count: 5, items: [] },
          mcp_tools: { tokens: 0, count: 0, items: [] },
          vision_hint: { likely_text_only: true, model: "deepseek-chat" },
          last_turn_usage: null,
        });
      }
      if (target === "/local/agent/active-sessions") return json({ items: [] });
      if (target === "/local/skills") return json({ items: [] });
      if (target === "/local/mounts") return json({ items: [] });
      if (target.startsWith("/api/chats/attachments") && method === "POST") {
        uploadSeq += 1;
        const id = `att-up-${uploadSeq}`;
        return json(
          {
            id,
            filename: `pasted-${uploadSeq}.png`,
            mime_type: "image/png",
            size_bytes: 2048,
            width: 800,
            height: 600,
            vision_summary: "",
            vision_model: "",
            url: `/api/chats/attachments/${id}`,
          },
          201,
        );
      }
      if (target.startsWith("/api/chats/attachments/") && method === "DELETE") {
        deletedIds.push(target.split("/").pop() || "");
        return { ok: true, status: 204, headers: { get: () => "" } };
      }
      if (target.startsWith("/api/chats?page_size=")) {
        return json({
          items: [
            {
              id: "sess-img-1",
              title: "图片排查",
              pinned: false,
              last_message_at: null,
              created_at: "2026-12-23T02:00:00Z",
              updated_at: "2026-12-23T02:00:00Z",
            },
          ],
          total: 1,
          page: 1,
          page_size: 50,
        });
      }
      if (target === "/api/chats/sess-img-1") {
        return json({
          id: "sess-img-1",
          title: "图片排查",
          pinned: false,
          last_message_at: null,
          messages: sessionMessages,
          created_at: "2026-12-23T02:00:00Z",
          updated_at: "2026-12-23T02:00:00Z",
        });
      }
      if (target === "/local/agent/sessions/sess-img-1/turns" && method === "POST") {
        lastTurnBody = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        return makeSseResponse([
          'event: text_delta\ndata: {"delta":"已收到你的截图。"}\n\n',
          'event: done\ndata: {"status":"completed"}\n\n',
        ]);
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  renderChat();

  // 1. 历史消息画廊渲染，点击打开 Lightbox 并可展开查看已落库的 AI 图片解析
  const histImgBtn = await screen.findByRole("button", { name: "查看大图 stacktrace.png" });
  fireEvent.click(histImgBtn);
  const dialog = await screen.findByRole("dialog", { name: "预览图片 stacktrace.png" });
  expect(dialog).toBeTruthy();
  const visionToggle = screen.getByRole("button", { name: /AI 图片解析（qwen-vl-max）/ });
  fireEvent.click(visionToggle);
  expect(screen.getByText(/NullPointerException at FooService\.java:42/)).toBeTruthy();
  fireEvent.keyDown(window, { key: "Escape" });
  await waitFor(() => {
    expect(screen.queryByRole("dialog", { name: "预览图片 stacktrace.png" })).toBeNull();
  });

  // 2. 在输入框粘贴 PNG 截图（验证纯文本模型轻提示出现）
  const textarea = screen.getByRole("textbox", { name: "对话输入框" });
  const pngFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "bug.png", {
    type: "image/png",
  });
  fireEvent.paste(textarea, {
    clipboardData: {
      items: [{ kind: "file", type: "image/png", getAsFile: () => pngFile }],
      files: [pngFile],
      getData: () => "bug.png",
    },
  });

  await screen.findByRole("button", { name: "预览图片 pasted-1.png" });
  expect(screen.getByText(/可能不支持直接识图/)).toBeTruthy();

  // 3. 移除该图应触发 DELETE 清理未绑定草稿图
  fireEvent.click(screen.getByRole("button", { name: "移除图片 pasted-1.png" }));
  await waitFor(() => {
    expect(deletedIds).toContain("att-up-1");
  });

  // 4. 拖拽图片投放（含 SVG 被过滤）并纯图片按 Enter 发送
  const composerWrap = document.querySelector(".chat-composer-wrap")!;
  const svgFile = new File(["<svg></svg>"], "evil.svg", { type: "image/svg+xml" });
  fireEvent.dragEnter(composerWrap, { dataTransfer: { types: ["Files"] } });
  expect(screen.getByText(/松开即可添加图片/)).toBeTruthy();
  fireEvent.drop(composerWrap, {
    dataTransfer: { types: ["Files"], files: [pngFile, svgFile] },
  });
  await screen.findByRole("button", { name: "预览图片 pasted-2.png" });
  expect(screen.queryByRole("button", { name: /evil\.svg/ })).toBeNull();

  fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });

  await waitFor(() => {
    expect(lastTurnBody).not.toBeNull();
  });
  expect(lastTurnBody).toMatchObject({
    content: "",
    attachment_ids: ["att-up-2"],
  });
});

test("XRayWireInspector 渲染多模态图片报文不出现 [object Object]，Context Usage 正确统计 Images，AiRoutingPanel 展示 vision 角色", () => {
  // 1. XRayWireInspector 多模态 Wire 渲染
  render(
    <XRayWireInspector
      events={[
        {
          seq: 1,
          ts: "2026-12-23T02:00:00Z",
          runId: "run-1",
          agentId: "main",
          kind: "context_assembled",
          title: "上下文组装完成",
          data: {
            history: [
              {
                index: 0,
                role: "user",
                inWindow: true,
                trimmedByWindow: false,
                hasActionCards: false,
                attachmentCount: 1,
                attachmentMode: "vision_summary_reused",
                content: "[历史图片：err.png · 视觉解析]\nNPE",
              },
            ],
          },
        },
        {
          seq: 2,
          ts: "2026-12-23T02:00:01Z",
          runId: "run-1",
          agentId: "main",
          round: 1,
          kind: "llm_request",
          title: "LLM 请求 · Round 1",
          data: {
            url: "https://llm.test/v1/chat/completions",
            body: {
              messages: [
                {
                  role: "user",
                  content: [
                    { type: "text", text: "看看报错" },
                    {
                      type: "image_url",
                      image_url: {
                        url: "attachment://att-wire-1",
                        detail: "auto",
                        _meta: {
                          attachmentId: "att-wire-1",
                          filename: "err.png",
                          mimeType: "image/png",
                          width: 1280,
                          height: 720,
                          sizeBytes: 24576,
                        },
                      },
                    },
                  ],
                },
              ],
            },
          },
        },
      ]}
      loadingSeqs={{}}
      onLoadFullEvent={() => undefined}
    />,
  );
  expect(screen.queryByText(/\[object Object\]/)).toBeNull();
  expect(screen.getByText(/复用落库视觉解析（0 重复解析）/)).toBeTruthy();
  expect(screen.getByText("err.png")).toBeTruthy();
  expect(screen.getByText("attachment://att-wire-1")).toBeTruthy();

  // 2. Context Usage 准确统计已落库 vision_summary 与草稿图片 Token
  const snapshot = buildContextUsageSnapshot({
    fallbackModel: "gpt-4o",
    messages: [
      {
        id: "m1",
        session_id: "s1",
        seq: 1,
        role: "user",
        content_md: "",
        mentions: [],
        steps: [],
        status: "completed",
        error_message: "",
        action_cards: [],
        attachments: [
          {
            id: "a1",
            filename: "hist.png",
            mime_type: "image/png",
            size_bytes: 50000,
            width: 1440,
            height: 900,
            vision_summary: "已解析文字摘要：订单接口超时",
            url: "/api/chats/attachments/a1",
          },
        ],
        created_at: "",
        updated_at: "",
      },
    ],
    draftAttachments: [
      {
        id: "a2",
        filename: "draft.png",
        mime_type: "image/png",
        size_bytes: 12000,
        width: 1000,
        height: 800,
        url: "/api/chats/attachments/a2",
      },
    ],
  });
  const imagesCat = snapshot.categories.find((c) => c.id === "images");
  expect(imagesCat).toBeDefined();
  expect(imagesCat?.itemCount).toBe(2);
  expect((imagesCat?.tokens ?? 0) > 500).toBe(true);

  // 3. chat-draft-store 保留草稿附件元数据
  setChatDraft("sess-draft-1", (prev) => ({
    ...prev,
    attachments: [
      {
        id: "a-draft",
        filename: "clip.png",
        mime_type: "image/png",
        size_bytes: 1024,
        width: 400,
        height: 300,
        url: "/api/chats/attachments/a-draft",
      },
    ],
  }));

  // 4. AiRoutingPanel 包含 vision 视觉角色选择
  const qc = new QueryClient();
  render(
    <QueryClientProvider client={qc}>
      <AiRoutingPanel profiles={[]} routing={{}} primaryModel="deepseek-chat" />
    </QueryClientProvider>,
  );
  expect(screen.getByLabelText("角色路由 vision")).toBeTruthy();
  expect(screen.getByText("图片理解与视觉解析")).toBeTruthy();
});

test("extractImagesFromClipboard 在 items 与 files 返回不同 lastModified 的同一截图时只提取 1 张，多图复制与原生事件单次认领均正常", () => {
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
  const fromItems = new File([bytes], "image.png", {
    type: "image/png",
    lastModified: 1700000000001,
  });
  const fromFiles = new File([bytes], "image.png", {
    type: "image/png",
    lastModified: 1700000000018,
  });
  const singleShot = extractImagesFromClipboard({
    items: [{ kind: "file", type: "image/png", getAsFile: () => fromItems }],
    files: [fromFiles],
    getData: () => "",
  } as unknown as DataTransfer);
  expect(singleShot.files).toHaveLength(1);
  expect(singleShot.shouldPreventDefaultText).toBe(true);

  const imgA = new File([bytes], "a.png", { type: "image/png", lastModified: 1700000000100 });
  const imgB = new File([bytes, new Uint8Array([0x01])], "b.png", {
    type: "image/png",
    lastModified: 1700000000101,
  });
  const multiFiles = extractImagesFromClipboard({
    items: [
      { kind: "file", type: "image/png", getAsFile: () => imgA },
      { kind: "file", type: "image/png", getAsFile: () => imgB },
    ],
    files: [imgA, imgB],
    getData: () => "a.png\nb.png",
  } as unknown as DataTransfer);
  expect(multiFiles.files).toHaveLength(2);
  expect(multiFiles.files.map((file) => file.name)).toEqual(["a.png", "b.png"]);

  const nativeEvent = new Event("paste");
  const anotherEvent = new Event("paste");
  expect(claimPasteEvent(nativeEvent)).toBe(true);
  expect(claimPasteEvent(nativeEvent)).toBe(false);
  expect(claimPasteEvent(anotherEvent)).toBe(true);
});

test("ChatPage 按一次 Cmd+V 粘贴单张截图（items 与 files 的 lastModified 不同）仅上传 1 张图片", async () => {
  let uploadCount = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit): Promise<MockFetchResponse> => {
      const target = String(url);
      const method = (init?.method || "GET").toUpperCase();
      if (target === "/local/settings") {
        return json({
          root: "/tmp/work",
          ai: { baseUrl: "https://llm.test", model: "gpt-4o", apiKeySet: true },
        });
      }
      if (target.startsWith("/local/agent/context-meta")) {
        return json({
          model: "gpt-4o",
          context_limit: 128000,
          context_limit_source: "known_model",
          history_window_messages: 16,
          system_prompt: { tokens: 100, chars: 300, preview: "" },
          rules: { tokens: 50, chars: 150, count: 1, preview: "" },
          tools: { tokens: 100, count: 2, items: [] },
          mcp_tools: { tokens: 0, count: 0, items: [] },
          vision_hint: { likely_text_only: false, model: "gpt-4o" },
          last_turn_usage: null,
        });
      }
      if (target === "/local/agent/active-sessions") return json({ items: [] });
      if (target === "/local/skills") return json({ items: [] });
      if (target === "/local/mounts") return json({ items: [] });
      if (target.startsWith("/api/chats/attachments") && method === "POST") {
        uploadCount += 1;
        return json(
          {
            id: `att-once-${uploadCount}`,
            filename: `screenshot-${uploadCount}.png`,
            mime_type: "image/png",
            size_bytes: 1024,
            width: 400,
            height: 300,
            vision_summary: "",
            vision_model: "",
            url: `/api/chats/attachments/att-once-${uploadCount}`,
          },
          201,
        );
      }
      if (target === "/api/chats/sess-img-1") {
        return json({
          id: "sess-img-1",
          title: "粘贴防重",
          pinned: false,
          last_message_at: null,
          messages: [],
          created_at: "2026-12-23T02:00:00Z",
          updated_at: "2026-12-23T02:00:00Z",
        });
      }
      return json({ items: [], total: 0, page: 1, page_size: 100 });
    }),
  );

  renderChat();
  const textarea = await screen.findByRole("textbox", { name: "对话输入框" });
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const fromItems = new File([bytes], "image.png", {
    type: "image/png",
    lastModified: 1700000001001,
  });
  const fromFiles = new File([bytes], "image.png", {
    type: "image/png",
    lastModified: 1700000001025,
  });

  fireEvent.paste(textarea, {
    clipboardData: {
      items: [{ kind: "file", type: "image/png", getAsFile: () => fromItems }],
      files: [fromFiles],
      getData: () => "",
    },
  });

  await screen.findByRole("button", { name: "预览图片 screenshot-1.png" });
  expect(uploadCount).toBe(1);
  expect(screen.queryByRole("button", { name: "预览图片 screenshot-2.png" })).toBeNull();
});
