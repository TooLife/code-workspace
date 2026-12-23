import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  estimateChatRequestBodyTokens,
  estimateImageTokens,
  readAgentXRayRun,
  listAgentXRayRuns,
} from "../../client/runtime/index.ts";
import { buildClient } from "../../client/server.ts";
import { writeState } from "../../client/state.ts";

function makeMinimalPng(width = 1280, height = 720, extraPaddingBytes = 0): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 2;
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrChunk = Buffer.concat([ihdrLen, Buffer.from("IHDR"), ihdrData, Buffer.alloc(4)]);
  const pad = extraPaddingBytes > 0 ? Buffer.alloc(extraPaddingBytes, 0x41) : Buffer.alloc(0);
  const iend = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  return Buffer.concat([sig, ihdrChunk, pad, iend]);
}

function startRawHttpServer(
  handler: (req: http.IncomingMessage, body: Buffer, res: http.ServerResponse) => void,
) {
  return new Promise<{ origin: string; close: () => Promise<void> }>((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => handler(req, Buffer.concat(chunks), res));
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("unexpected address");
      resolve({
        origin: `http://127.0.0.1:${address.port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function parseSseFrames(raw: string): Array<{ event: string; data: Record<string, unknown> }> {
  const frames: Array<{ event: string; data: Record<string, unknown> }> = [];
  for (const block of raw.split(/\r?\n\r?\n/)) {
    let event = "message";
    const lines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) lines.push(line.slice(5).trim());
    }
    if (!lines.length) continue;
    try {
      frames.push({ event, data: JSON.parse(lines.join("\n")) as Record<string, unknown> });
    } catch {
      // ignore non-json
    }
  }
  return frames;
}

test("proxy.ts 透明透传超 1MB 二进制图片上传、原字节下载及 ETag/304 强缓存头", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-img-proxy-"));
  const stored = new Map<string, { bytes: Buffer; mime: string; etag: string }>();

  const backend = await startRawHttpServer((req, body, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (req.method === "POST" && url.pathname === "/api/chats/attachments") {
      const id = "att-big-1";
      const etag = '"sha256-test-etag"';
      stored.set(id, {
        bytes: body,
        mime: String(req.headers["content-type"] || "image/png"),
        etag,
      });
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id,
          filename: url.searchParams.get("filename") || "big.png",
          mime_type: "image/png",
          size_bytes: body.length,
          width: 1920,
          height: 1080,
          vision_summary: "",
          vision_model: "",
          url: `/api/chats/attachments/${id}`,
        }),
      );
      return;
    }
    if (req.method === "GET" && url.pathname.startsWith("/api/chats/attachments/")) {
      const id = url.pathname.split("/").pop() || "";
      const hit = stored.get(id);
      if (!hit) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "not found" }));
        return;
      }
      const headers = {
        "Content-Type": hit.mime,
        "Cache-Control": "public, max-age=31536000, immutable",
        ETag: hit.etag,
        "X-Content-Type-Options": "nosniff",
      };
      if (req.headers["if-none-match"] === hit.etag) {
        res.writeHead(304, headers);
        res.end();
        return;
      }
      res.writeHead(200, headers);
      res.end(hit.bytes);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const app = await buildClient({ apiOrigin: backend.origin, home });
  try {
    // 构造 >1.5MB 的 PNG 验证代理突破 Fastify 默认 1MB 限制且字节零损
    const bigPng = makeMinimalPng(1920, 1080, 1_600_000);
    const uploadRes = await app.inject({
      method: "POST",
      url: "/api/chats/attachments?filename=retina.png",
      headers: { "content-type": "image/png" },
      payload: bigPng,
    });
    assert.equal(uploadRes.statusCode, 201);
    const meta = JSON.parse(uploadRes.body) as { id: string; size_bytes: number; url: string };
    assert.equal(meta.size_bytes, bigPng.length);

    const downloadRes = await app.inject({ method: "GET", url: meta.url });
    assert.equal(downloadRes.statusCode, 200);
    assert.equal(downloadRes.headers["content-type"], "image/png");
    assert.equal(downloadRes.headers["x-content-type-options"], "nosniff");
    assert.match(String(downloadRes.headers["cache-control"]), /immutable/);
    assert.ok(downloadRes.rawPayload.equals(bigPng), "二进制下载字节必须与原图逐字节一致");

    const notModRes = await app.inject({
      method: "GET",
      url: meta.url,
      headers: { "if-none-match": String(downloadRes.headers.etag) },
    });
    assert.equal(notModRes.statusCode, 304);
  } finally {
    await app.close();
    await backend.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("原生多模态主模型：首轮直传原图并后台落库 vision_summary，次轮直接复用文字描述零重传且 X-Ray 折叠 base64", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-img-direct-"));
  const pngBytes = makeMinimalPng(1440, 900);
  const attId = "att-npe-01";
  const attachments = new Map<string, Record<string, unknown>>([
    [
      attId,
      {
        id: attId,
        filename: "npe-error.png",
        mime_type: "image/png",
        size_bytes: pngBytes.length,
        width: 1440,
        height: 900,
        vision_summary: "",
        vision_model: "",
        vision_analyzed_at: null,
        url: `/api/chats/attachments/${attId}`,
      },
    ],
  ]);
  const messages: Array<Record<string, unknown>> = [];
  let sessionTitle = "新对话";
  let attachmentDownloadCount = 0;
  let visionPatchDoneResolve: (() => void) | null = null;
  const visionPatchDone = new Promise<void>((resolve) => {
    visionPatchDoneResolve = resolve;
  });

  const backend = await startRawHttpServer((req, bodyBuf, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const bodyText = bodyBuf.toString("utf8");
    if (req.method === "GET" && url.pathname === "/api/chats/sess-1") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "sess-1", title: sessionTitle, messages }));
      return;
    }
    if (req.method === "PATCH" && url.pathname === "/api/chats/sess-1") {
      const parsed = JSON.parse(bodyText) as { title?: string };
      if (parsed.title) sessionTitle = parsed.title;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "sess-1", title: sessionTitle }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/chats/sess-1/messages") {
      const parsed = JSON.parse(bodyText) as {
        role: string;
        content_md: string;
        attachment_ids?: string[];
      };
      const boundAtts = (parsed.attachment_ids || [])
        .map((id) => attachments.get(id))
        .filter(Boolean);
      const msg = {
        id: `msg-${messages.length + 1}`,
        session_id: "sess-1",
        seq: messages.length + 1,
        role: parsed.role,
        content_md: parsed.content_md || "",
        mentions: [],
        steps: [],
        status: "completed",
        error_message: "",
        action_cards: [],
        attachments: boundAtts,
      };
      messages.push(msg);
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify(msg));
      return;
    }
    if (req.method === "GET" && url.pathname === `/api/chats/attachments/${attId}`) {
      attachmentDownloadCount += 1;
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(pngBytes);
      return;
    }
    if (req.method === "PATCH" && url.pathname === `/api/chats/attachments/${attId}`) {
      const parsed = JSON.parse(bodyText) as { vision_summary: string; vision_model: string };
      const current = attachments.get(attId)!;
      current.vision_summary = parsed.vision_summary;
      current.vision_model = parsed.vision_model;
      current.vision_analyzed_at = new Date().toISOString();
      visionPatchDoneResolve?.();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(current));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/repositories") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          items: [
            {
              id: "repo-order-1",
              alias: "order-service",
              remote_url: "https://example.test/order-service.git",
              commit_compare_branch: "main",
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        }),
      );
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ items: [], total: 0 }));
  });

  const llmRequests: Array<{
    stream: boolean;
    model: string;
    messages: Array<Record<string, unknown>>;
  }> = [];
  const llm = await startRawHttpServer((_req, bodyBuf, res) => {
    const parsed = JSON.parse(bodyBuf.toString("utf8")) as {
      stream?: boolean;
      model: string;
      messages: Array<Record<string, unknown>>;
    };
    llmRequests.push({
      stream: Boolean(parsed.stream),
      model: parsed.model,
      messages: parsed.messages,
    });
    if (!parsed.stream) {
      // 后台静默提取 vision_summary
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: {
                content:
                  "图片类型：Java 报错日志截图。关键原文：NullPointerException at OrderService.java:88。",
              },
            },
          ],
          usage: { prompt_tokens: 900, completion_tokens: 40 },
        }),
      );
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const replyText =
      llmRequests.filter((r) => r.stream).length === 1
        ? "截图中显示 OrderService.java 第 88 行发生空指针异常。"
        : "结合刚才记录的 OrderService.java:88 报错，建议在调用前做判空校验。";
    res.write(
      `data: ${JSON.stringify({
        choices: [{ delta: { content: replyText }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1200, completion_tokens: 35 },
      })}\n\n`,
    );
    res.write("data: [DONE]\n\n");
    res.end();
  });

  writeState(
    {
      root: home,
      git: "git",
      tools: {},
      repositoryPaths: {},
      mounts: {},
      ai: { baseUrl: llm.origin, model: "gpt-4o", apiKey: "sk-vision-test" },
    },
    home,
  );
  const app = await buildClient({ apiOrigin: backend.origin, home });
  try {
    // Round 1：纯图片发送（content 为空）
    const turn1 = await app.inject({
      method: "POST",
      url: "/local/agent/sessions/sess-1/turns",
      payload: { content: "", mentions: [], attachment_ids: [attId] },
    });
    assert.equal(turn1.statusCode, 200);
    const frames1 = parseSseFrames(turn1.body);
    assert.ok(frames1.some((f) => f.event === "done"));
    assert.equal(messages[0]?.content_md, "", "纯图片落库 content_md 应保持空串不污染正文");
    assert.equal(sessionTitle, "图片对话 · npe-error", "首条纯图消息自动派生中文会话标题");

    // 校验 Round 1 发往 LLM 的消息为标准 OpenAI image_url 数组
    const firstStreamReq = llmRequests.find((r) => r.stream)!;
    const userWireMsg = firstStreamReq.messages[firstStreamReq.messages.length - 1]!;
    assert.ok(Array.isArray(userWireMsg.content), "含图首轮必须发送多模态 content 数组");
    const imgPart = (userWireMsg.content as Array<Record<string, unknown>>).find(
      (p) => p.type === "image_url",
    ) as { image_url: { url: string; detail: string } };
    assert.ok(imgPart.image_url.url.startsWith("data:image/png;base64,"));
    assert.equal(imgPart.image_url.detail, "auto");

    // 等待后台静默沉淀 vision_summary 完成
    await Promise.race([
      visionPatchDone,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("后台 vision_summary 超时")), 4000),
      ),
    ]);
    assert.match(String(attachments.get(attId)?.vision_summary), /OrderService\.java:88/);

    // 校验 X-Ray 飞行记录仪中已将 base64 折叠为 attachment://<id>
    const runs = listAgentXRayRuns(home, { sessionId: "sess-1" });
    assert.ok(runs.length >= 1);
    const runDetail = readAgentXRayRun(home, runs[0]!.runId);
    assert.ok(runDetail);
    const llmReqEvent = runDetail.events.find((e) => e.kind === "llm_request");
    assert.ok(llmReqEvent);
    const serializedEvent = JSON.stringify(llmReqEvent.data);
    assert.ok(!serializedEvent.includes("data:image/png;base64,"), "X-Ray JSONL 不得写入裸 base64");
    assert.ok(serializedEvent.includes(`attachment://${attId}`), "X-Ray 应保留 attachment:// 引用");

    // Round 2：纯文本追问——必须直接复用已落库的 vision_summary，不再重拉图片字节、不发 image_url
    const downloadsBeforeTurn2 = attachmentDownloadCount;
    const nonStreamCallsBeforeTurn2 = llmRequests.filter((r) => !r.stream).length;
    const turn2 = await app.inject({
      method: "POST",
      url: "/local/agent/sessions/sess-1/turns",
      payload: { content: "那该怎么修复这个空指针？", mentions: [] },
    });
    assert.equal(turn2.statusCode, 200);
    assert.equal(
      attachmentDownloadCount,
      downloadsBeforeTurn2,
      "次轮追问命中已落库 vision_summary，绝不应重新下载历史图片字节",
    );
    assert.equal(
      llmRequests.filter((r) => !r.stream).length,
      nonStreamCallsBeforeTurn2,
      "次轮追问绝不应重复调用视觉解析模型",
    );
    const secondStreamReq = llmRequests.filter((r) => r.stream)[1]!;
    const historyUserMsg = secondStreamReq.messages.find((m) => m.role === "user")!;
    assert.equal(typeof historyUserMsg.content, "string", "复用 vision_summary 后历史消息为纯文本");
    assert.match(String(historyUserMsg.content), /OrderService\.java:88/);
    assert.match(String(historyUserMsg.content), /视觉解析/);
  } finally {
    await app.close();
    await backend.close();
    await llm.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("独立 vision 角色前置解析落库后交纯文本主模型推理，且支持非视觉模型 400 友好指引与 Compaction 纯文本压缩", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-img-vision-route-"));
  const pngBytes = makeMinimalPng(800, 600);
  const attId = "att-ui-02";
  const attachments = new Map<string, Record<string, unknown>>([
    [
      attId,
      {
        id: attId,
        filename: "ui-bug.png",
        mime_type: "image/png",
        size_bytes: pngBytes.length,
        width: 800,
        height: 600,
        vision_summary: "",
        vision_model: "",
        url: `/api/chats/attachments/${attId}`,
      },
    ],
  ]);
  const messages: Array<Record<string, unknown>> = [];
  let rejectImagesOnChat = false;

  const backend = await startRawHttpServer((req, bodyBuf, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const bodyText = bodyBuf.toString("utf8");
    if (req.method === "GET" && url.pathname === "/api/chats/sess-2") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "sess-2", title: "UI 排查", messages }));
      return;
    }
    if (req.method === "PATCH" && url.pathname === "/api/chats/sess-2") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({ id: "sess-2", title: "UI 排查", compacted_at: new Date().toISOString() }),
      );
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/chats/sess-2/messages") {
      const parsed = JSON.parse(bodyText) as {
        role: string;
        content_md: string;
        attachment_ids?: string[];
      };
      const bound = (parsed.attachment_ids || []).map((id) => attachments.get(id)).filter(Boolean);
      const msg = {
        id: `msg-${messages.length + 1}`,
        session_id: "sess-2",
        seq: messages.length + 1,
        role: parsed.role,
        content_md: parsed.content_md || "",
        mentions: [],
        steps: [],
        status: "completed",
        error_message: "",
        action_cards: [],
        attachments: bound,
      };
      messages.push(msg);
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify(msg));
      return;
    }
    if (req.method === "GET" && url.pathname === `/api/chats/attachments/${attId}`) {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(pngBytes);
      return;
    }
    if (req.method === "PATCH" && url.pathname === `/api/chats/attachments/${attId}`) {
      const parsed = JSON.parse(bodyText) as { vision_summary: string; vision_model: string };
      const current = attachments.get(attId)!;
      current.vision_summary = parsed.vision_summary;
      current.vision_model = parsed.vision_model;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(current));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/repositories") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          items: [
            {
              id: "repo-order-1",
              alias: "order-service",
              remote_url: "https://example.test/order-service.git",
              commit_compare_branch: "main",
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        }),
      );
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ items: [], total: 0 }));
  });

  const calledModels: Array<{ model: string; hasImage: boolean; lastUserContent: unknown }> = [];
  const llm = await startRawHttpServer((_req, bodyBuf, res) => {
    const parsed = JSON.parse(bodyBuf.toString("utf8")) as {
      stream?: boolean;
      model: string;
      messages: Array<{ role: string; content: unknown }>;
    };
    const hasImage = parsed.messages.some(
      (m) =>
        Array.isArray(m.content) &&
        m.content.some((p: { type?: string }) => p.type === "image_url"),
    );
    const lastUser = [...parsed.messages].reverse().find((m) => m.role === "user");
    calledModels.push({ model: parsed.model, hasImage, lastUserContent: lastUser?.content });

    if (rejectImagesOnChat && hasImage) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({ error: { message: "unknown variant `image_url`, expected `text`" } }),
      );
      return;
    }
    if (!parsed.stream) {
      const text =
        parsed.model === "qwen-vl-max"
          ? "页面按钮「提交排期」被右侧抽屉遮挡，接口返回 409 CONFLICT。"
          : "### 核心实体与上下文\n包含 UI 遮挡截图与 409 冲突说明。";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: text } }] }));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(
      `data: ${JSON.stringify({
        choices: [
          {
            delta: { content: "收到视觉解析结果，已定位到按钮遮挡与 409 问题。" },
            finish_reason: "stop",
          },
        ],
      })}\n\n`,
    );
    res.write("data: [DONE]\n\n");
    res.end();
  });

  // 场景 A：主模型为纯文本 deepseek-reasoner，独立配置 vision 角色为 qwen-vl-max
  writeState(
    {
      root: home,
      git: "git",
      tools: {},
      repositoryPaths: {},
      mounts: {},
      ai: { baseUrl: llm.origin, model: "deepseek-reasoner", apiKey: "sk-test" },
      aiRouting: { vision: "primary:qwen-vl-max" },
    },
    home,
  );
  const app = await buildClient({ apiOrigin: backend.origin, home });
  try {
    const metaRes = await app.inject({ method: "GET", url: "/local/agent/context-meta" });
    const metaJson = JSON.parse(metaRes.body) as {
      routed_models: { vision?: { model: string; explicit: boolean } };
      vision_hint: unknown;
    };
    assert.equal(metaJson.routed_models.vision?.model, "qwen-vl-max");
    assert.equal(metaJson.routed_models.vision?.explicit, true);
    assert.equal(metaJson.vision_hint, null, "已配置独立 vision 角色时不应弹纯文本告警");

    const turnRes = await app.inject({
      method: "POST",
      url: "/local/agent/sessions/sess-2/turns",
      payload: { content: "帮我分析这张图的问题", mentions: [], attachment_ids: [attId] },
    });
    assert.equal(turnRes.statusCode, 200);
    const frames = parseSseFrames(turnRes.body);
    assert.ok(
      frames.some(
        (f) =>
          f.event === "step_done" &&
          String((f.data.step as { title?: string })?.title).includes("视觉解析"),
      ),
      "独立 vision 桥接应在步骤条呈现视觉解析步骤",
    );
    assert.equal(calledModels[0]?.model, "qwen-vl-max");
    assert.equal(calledModels[0]?.hasImage, true);
    assert.equal(calledModels[1]?.model, "deepseek-reasoner");
    assert.equal(
      calledModels[1]?.hasImage,
      false,
      "主纯文本模型只收结构化文字解析，绝不收 image_url",
    );
    assert.match(String(calledModels[1]?.lastUserContent), /409 CONFLICT/);
    assert.match(String(attachments.get(attId)?.vision_summary), /409 CONFLICT/);

    // 补充一条消息以触发手动 Compaction，验证压缩模型收到 vision_summary 且无 image_url
    messages.push({
      id: "msg-extra",
      seq: 3,
      role: "user",
      content_md: "继续跟进排期问题",
      attachments: [],
    });
    const compactRes = await app.inject({
      method: "POST",
      url: "/local/agent/sessions/sess-2/compact",
      payload: {},
    });
    assert.equal(compactRes.statusCode, 200);
    const compactCall = calledModels[calledModels.length - 1]!;
    assert.equal(compactCall.hasImage, false);
    assert.match(String(compactCall.lastUserContent), /409 CONFLICT/);

    // 场景 B：移除 vision 路由且主模型不支持视觉（返回 400 image_url 错）→ 清晰中文排障引导 + P-23 护栏
    writeState(
      {
        root: home,
        git: "git",
        tools: {},
        repositoryPaths: {},
        mounts: {},
        ai: { baseUrl: llm.origin, model: "deepseek-chat", apiKey: "sk-test" },
      },
      home,
    );
    const metaHintRes = await app.inject({ method: "GET", url: "/local/agent/context-meta" });
    const metaHintJson = JSON.parse(metaHintRes.body) as {
      vision_hint: { likely_text_only: boolean; model: string } | null;
    };
    assert.equal(metaHintJson.vision_hint?.likely_text_only, true);
    assert.equal(metaHintJson.vision_hint?.model, "deepseek-chat");

    rejectImagesOnChat = true;
    const errTurn = await app.inject({
      method: "POST",
      url: "/local/agent/sessions/sess-2/turns",
      payload: { content: "看这张图", mentions: [], attachment_ids: [attId] },
    });
    assert.equal(errTurn.statusCode, 200);
    const errFrames = parseSseFrames(errTurn.body);
    const errEvent = errFrames.find((f) => f.event === "error");
    assert.ok(errEvent, "网关拒图应推送 error 事件");
    assert.match(String(errEvent.data.message), /不支持图片输入/);
    assert.match(String(errEvent.data.message), /多模型分级路由/);
  } finally {
    await app.close();
    await backend.close();
    await llm.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("视觉 Token 估算按分辨率 Tile 计算且不被 base64 字符长度误估", () => {
  assert.equal(estimateImageTokens(1920, 1080, "low"), 85);
  // 1440×900 缩放短边至 768 → 1228.8×768 → ceil(1229/512)*ceil(768/512) = 3*2 = 6 tiles → 6*170+85 = 1105
  assert.equal(estimateImageTokens(1440, 900, "auto"), 1105);
  assert.equal(estimateImageTokens(0, 0, "auto"), 765);

  const hugeBase64 = "data:image/png;base64," + "A".repeat(400_000);
  const estimated = estimateChatRequestBodyTokens({
    model: "gpt-4o",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "看看这张图" },
          { type: "image_url", image_url: { url: hugeBase64, detail: "auto" } },
        ],
      },
    ],
  });
  assert.ok(estimated < 2_000, `400KB base64 图片请求 Token 估算应远小于 2000，实际=${estimated}`);
});

test("隔离 Skill /think 携带图片时支持独立 vision 角色前置解析透传，且 /stream 重连首帧 snapshot 包含 userAttachments", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-img-skill-"));
  const repoDir = path.join(home, "order-service");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, "README.md"), "# order-service\n", "utf8");
  const pngBytes = makeMinimalPng(1024, 768);
  const attId = "att-skill-01";
  const attachment = {
    id: attId,
    filename: "arch-sketch.png",
    mime_type: "image/png",
    size_bytes: pngBytes.length,
    width: 1024,
    height: 768,
    vision_summary: "",
    vision_model: "",
    url: `/api/chats/attachments/${attId}`,
  };
  const messages: Array<Record<string, unknown>> = [];

  const backend = await startRawHttpServer((req, bodyBuf, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const bodyText = bodyBuf.toString("utf8");
    if (req.method === "GET" && url.pathname === "/api/chats/sess-skill") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "sess-skill", title: "架构草图", messages }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/chats/sess-skill/messages") {
      const parsed = JSON.parse(bodyText) as {
        role: string;
        content_md: string;
        attachment_ids?: string[];
      };
      const msg = {
        id: `msg-${messages.length + 1}`,
        session_id: "sess-skill",
        seq: messages.length + 1,
        role: parsed.role,
        content_md: parsed.content_md || "",
        mentions: [],
        steps: [],
        status: "completed",
        error_message: "",
        action_cards: [],
        attachments: parsed.attachment_ids?.includes(attId) ? [attachment] : [],
      };
      messages.push(msg);
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify(msg));
      return;
    }
    if (req.method === "GET" && url.pathname === `/api/chats/attachments/${attId}`) {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(pngBytes);
      return;
    }
    if (req.method === "PATCH" && url.pathname === `/api/chats/attachments/${attId}`) {
      const parsed = JSON.parse(bodyText) as { vision_summary: string; vision_model: string };
      attachment.vision_summary = parsed.vision_summary;
      attachment.vision_model = parsed.vision_model;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(attachment));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/repositories") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          items: [
            {
              id: "repo-order-1",
              alias: "order-service",
              remote_url: "https://example.test/order-service.git",
              commit_compare_branch: "main",
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        }),
      );
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ items: [], total: 0 }));
  });

  const coordinatorPrompts: string[] = [];
  const llm = await startRawHttpServer((_req, bodyBuf, res) => {
    const parsed = JSON.parse(bodyBuf.toString("utf8")) as {
      stream?: boolean;
      model: string;
      messages: Array<{ role: string; content: unknown }>;
    };
    if (!parsed.stream && parsed.model === "qwen-vl-max") {
      setTimeout(() => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: "stop",
                message: { content: "架构草图包含订单网关与库存中心双向 MQ 链路。" },
              },
            ],
          }),
        );
      }, 120);
      return;
    }
    const lastUser = [...parsed.messages].reverse().find((m) => m.role === "user");
    coordinatorPrompts.push(String(lastUser?.content || ""));
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(
      `data: ${JSON.stringify({
        choices: [
          {
            delta: { content: "## 方案评估\n基于订单网关与库存中心链路建议异步解耦。" },
            finish_reason: "stop",
          },
        ],
      })}\n\n`,
    );
    res.write("data: [DONE]\n\n");
    res.end();
  });

  writeState(
    {
      root: home,
      git: "git",
      tools: {},
      repositoryPaths: { "repo-order-1": repoDir },
      mounts: {},
      enabledSkills: ["think"],
      ai: { baseUrl: llm.origin, model: "deepseek-reasoner", apiKey: "sk-test" },
      aiRouting: { vision: "primary:qwen-vl-max" },
    },
    home,
  );
  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  try {
    const turnPromise = fetch(`${address}/local/agent/sessions/sess-skill/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "/think 评估这个架构图",
        mentions: [],
        attachment_ids: [attId],
        skill: { id: "think" },
      }),
    }).then((r) => r.text());

    // 在 vision 解析进行期间连上 /stream 验证 snapshot 包含 userAttachments
    await new Promise((r) => setTimeout(r, 40));
    const reconnectText = await fetch(`${address}/local/agent/sessions/sess-skill/stream`).then(
      (r) => r.text(),
    );
    const turnText = await turnPromise;
    const reconnectFrames = parseSseFrames(reconnectText);
    const snap = reconnectFrames.find((f) => f.event === "snapshot");
    assert.ok(snap, "/stream 应推送首帧 snapshot");
    const snapAtts = snap.data.userAttachments as Array<{ id: string }>;
    assert.equal(snapAtts?.length, 1);
    assert.equal(snapAtts[0]?.id, attId);

    assert.ok(parseSseFrames(turnText).some((f) => f.event === "done"));
    assert.ok(
      coordinatorPrompts.some((p) => p.includes("订单网关与库存中心双向 MQ 链路")),
      "隔离 Skill /think 协调器应收到前置 vision 解析落库的图文上下文",
    );
  } finally {
    await app.close();
    await backend.close();
    await llm.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
