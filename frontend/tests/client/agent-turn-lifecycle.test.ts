import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { FileCheckpointer, type ChatAgentGraphState } from "../../client/runtime/index.ts";
import { buildClient } from "../../client/server.ts";
import { writeState } from "../../client/state.ts";

function startHttpServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
) {
  return new Promise<{ origin: string; close: () => Promise<void> }>((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => handler(req, Buffer.concat(chunks).toString("utf8"), res));
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("unexpected address");
      resolve({
        origin: `http://127.0.0.1:${address.port}`,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function writeSseChunk(res: http.ServerResponse, payload: unknown) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function createChatBackend(sessionId: string) {
  const messages: Array<Record<string, unknown>> = [];
  let seq = 0;
  return {
    messages,
    start: () =>
      startHttpServer((req, body, res) => {
        const url = req.url || "";
        const json = (status: number, data: unknown) => {
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(JSON.stringify(data));
        };
        if (req.method === "GET" && url === `/api/chats/${sessionId}`) {
          return json(200, { id: sessionId, title: "测试对话", messages });
        }
        if (req.method === "PATCH" && url === `/api/chats/${sessionId}`) {
          return json(200, { id: sessionId, title: "测试对话" });
        }
        if (req.method === "POST" && url === `/api/chats/${sessionId}/messages`) {
          const parsed = JSON.parse(body) as Record<string, unknown>;
          seq += 1;
          const record = {
            id: `m-${seq}`,
            session_id: sessionId,
            seq,
            steps: [],
            action_cards: [],
            status: "completed",
            error_message: "",
            ...parsed,
          };
          messages.push(record);
          return json(201, record);
        }
        return json(200, { items: [], total: 0, page: 1, page_size: 100 });
      }),
  };
}

test("普通对话 SSE 断开后继续执行、返回 runId 与 409 并发守卫，并支持 /stream 快照重连与落库", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-turn-reattach-"));
  const firstDeltaSent = deferred();
  const allowFinish = deferred();
  let upstreamAborted = false;

  const llm = await startHttpServer((_req, _body, res) => {
    res.on("close", () => {
      if (!res.writableEnded) upstreamAborted = true;
    });
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    writeSseChunk(res, {
      id: "cmpl-1",
      choices: [{ delta: { reasoning_content: "正在分析任务", content: "前半段回复，" } }],
    });
    firstDeltaSent.resolve();
    void allowFinish.promise.then(() => {
      if (res.writableEnded || res.destroyed) return;
      writeSseChunk(res, {
        id: "cmpl-1",
        choices: [{ delta: { content: "后半段回复。" }, finish_reason: "stop" }],
      });
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });

  const chat = createChatBackend("s-reattach");
  const backend = await chat.start();
  writeState(
    {
      root: home,
      git: "",
      tools: {},
      mounts: {},
      repositoryPaths: {},
      ai: { baseUrl: `${llm.origin}/v1`, model: "mock-chat", apiKey: "sk-test" },
    },
    home,
  );

  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  try {
    // 1. 发起普通对话并主动断开首个 SSE 连接
    const firstAbort = new AbortController();
    const firstRes = await fetch(`${address}/local/agent/sessions/s-reattach/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "请完整回答", mentions: [] }),
      signal: firstAbort.signal,
    });
    assert.equal(firstRes.status, 200);
    const reader = firstRes.body!.getReader();
    const decoder = new TextDecoder();
    let initialBuf = "";
    while (!initialBuf.includes("前半段回复，")) {
      const { done, value } = await reader.read();
      if (done) break;
      initialBuf += decoder.decode(value, { stream: true });
    }
    await firstDeltaSent.promise;
    firstAbort.abort();
    await reader.cancel().catch(() => undefined);
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(upstreamAborted, false, "SSE 断开不应中止上游 LLM 请求");

    // 2. active-sessions 仍包含该会话且带有 runId
    const active = (await (await fetch(`${address}/local/agent/active-sessions`)).json()) as {
      items: Array<{ sessionId: string; runId?: string; kind: string }>;
    };
    assert.equal(active.items.length, 1);
    assert.equal(active.items[0]!.sessionId, "s-reattach");
    assert.equal(active.items[0]!.kind, "chat");
    assert.ok(active.items[0]!.runId, "active-sessions 应返回 runId 供前端重连");

    // 3. 同会话并发提交应返回 409 且不追加第二条用户消息
    const userCountBefore = chat.messages.filter((m) => m.role === "user").length;
    const conflict = await fetch(`${address}/local/agent/sessions/s-reattach/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "重复消息", mentions: [] }),
    });
    assert.equal(conflict.status, 409);
    assert.equal(chat.messages.filter((m) => m.role === "user").length, userCountBefore);

    // 4. 通过 GET /stream 重新订阅，应先收到 snapshot，再收到后半段增量直到 done
    const reattachRes = await fetch(`${address}/local/agent/sessions/s-reattach/stream`);
    assert.equal(reattachRes.status, 200);
    const reattachReader = reattachRes.body!.getReader();
    let reattachBuf = "";
    while (!reattachBuf.includes("event: snapshot")) {
      const { done, value } = await reattachReader.read();
      if (done) break;
      reattachBuf += decoder.decode(value, { stream: true });
    }
    const snapMatch = reattachBuf.match(/event: snapshot\ndata: (\{[^\n]+\})/);
    assert.ok(snapMatch, "重连流首帧应返回 snapshot 事件");
    const snapshot = JSON.parse(snapMatch[1]!) as {
      runId: string;
      userMessageId?: string;
      userContent: string;
      assistantContent: string;
      steps: Array<{ kind: string }>;
    };
    assert.equal(snapshot.runId, active.items[0]!.runId);
    assert.equal(snapshot.userContent, "请完整回答");
    assert.ok(snapshot.userMessageId, "snapshot 应包含已落库的用户消息 ID 以便去重");
    assert.equal(snapshot.assistantContent, "前半段回复，");
    assert.ok(snapshot.steps.some((s) => s.kind === "thinking"));

    allowFinish.resolve();
    while (true) {
      const { done, value } = await reattachReader.read();
      if (done) break;
      reattachBuf += decoder.decode(value, { stream: true });
    }
    assert.match(reattachBuf, /后半段回复。/);
    assert.match(reattachBuf, /event: done/);

    // 5. 完成后正确落库、active-sessions 立即清空、/stream 返回 404
    const assistantMsg = chat.messages.find((m) => m.role === "assistant");
    assert.ok(assistantMsg);
    assert.equal(assistantMsg.status, "completed");
    assert.equal(assistantMsg.content_md, "前半段回复，后半段回复。");

    const after = (await (await fetch(`${address}/local/agent/active-sessions`)).json()) as {
      items: unknown[];
    };
    assert.deepEqual(after.items, []);
    const gone = await fetch(`${address}/local/agent/sessions/s-reattach/stream`);
    assert.equal(gone.status, 404);
  } finally {
    allowFinish.resolve();
    await app.close();
    await llm.close();
    await backend.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("POST /local/agent/sessions/:id/cancel 可在 SSE 断开后显式中止上游 LLM 并保持幂等", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-turn-cancel-"));
  const llmEntered = deferred();
  const llmClosed = deferred();

  const llmServer = http.createServer((req, res) => {
    req.resume();
    res.on("close", () => {
      if (!res.writableEnded) llmClosed.resolve();
    });
    llmEntered.resolve();
  });
  await new Promise<void>((resolve) => llmServer.listen(0, "127.0.0.1", () => resolve()));
  const llmAddr = llmServer.address();
  assert.ok(llmAddr && typeof llmAddr !== "string");

  const chat = createChatBackend("s-cancel");
  const backend = await chat.start();
  writeState(
    {
      root: home,
      git: "",
      tools: {},
      mounts: {},
      repositoryPaths: {},
      ai: { baseUrl: `http://127.0.0.1:${llmAddr.port}/v1`, model: "mock-chat", apiKey: "sk-test" },
    },
    home,
  );

  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  try {
    // 空闲会话 cancel 幂等返回 false
    const idleCancel = await fetch(`${address}/local/agent/sessions/s-cancel/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(idleCancel.status, 200);
    assert.deepEqual(await idleCancel.json(), { cancelled: false, sessionId: "s-cancel" });

    const abort = new AbortController();
    const resPromise = fetch(`${address}/local/agent/sessions/s-cancel/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "长耗时请求", mentions: [] }),
      signal: abort.signal,
    }).catch(() => undefined);

    await llmEntered.promise;
    abort.abort();
    await resPromise;

    const cancelRes = await fetch(`${address}/local/agent/sessions/s-cancel/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(cancelRes.status, 200);
    assert.deepEqual(await cancelRes.json(), { cancelled: true, sessionId: "s-cancel" });

    await Promise.race([
      llmClosed.promise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("显式 cancel 未及时中止上游 LLM")), 3000),
      ),
    ]);

    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (chat.messages.some((m) => m.role === "assistant")) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    const errMsg = chat.messages.find((m) => m.role === "assistant");
    assert.ok(errMsg);
    assert.equal(errMsg.status, "error");
    assert.equal(errMsg.error_message, "已停止本次生成");
  } finally {
    await app.close();
    llmServer.closeAllConnections?.();
    await new Promise<void>((done) => llmServer.close(() => done()));
    await backend.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("longRunning 隔离 Skill 在 SSE 断开时继续运行，但显式 /cancel 可立即中止", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-skill-cancel-"));
  const repoDir = path.join(home, "repos", "demo-orders");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, "order.ts"), "export function createOrder() { return 1; }\n");
  const llmEntered = deferred();
  const llmClosed = deferred();
  let upstreamAborted = false;

  const llmServer = http.createServer((req, res) => {
    req.resume();
    res.on("close", () => {
      if (!res.writableEnded) {
        upstreamAborted = true;
        llmClosed.resolve();
      }
    });
    llmEntered.resolve();
  });
  await new Promise<void>((resolve) => llmServer.listen(0, "127.0.0.1", () => resolve()));
  const llmAddr = llmServer.address();
  assert.ok(llmAddr && typeof llmAddr !== "string");

  const messages: Array<Record<string, unknown>> = [];
  let seq = 0;
  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url.startsWith("/api/repositories")) {
      return json(200, {
        items: [{ id: "r-1", alias: "demo-orders", name: "demo-orders" }],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && url === "/api/chats/s-skill-cancel") {
      return json(200, { id: "s-skill-cancel", title: "Skill 对话", messages });
    }
    if (req.method === "POST" && url === "/api/chats/s-skill-cancel/messages") {
      seq += 1;
      const rec = {
        id: `m-${seq}`,
        session_id: "s-skill-cancel",
        seq,
        ...(JSON.parse(body) as object),
      };
      messages.push(rec);
      return json(201, rec);
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });
  writeState(
    {
      root: home,
      git: "",
      tools: {},
      mounts: {},
      repositoryPaths: { "r-1": repoDir },
      enabledSkills: ["code-search"],
      ai: { baseUrl: `http://127.0.0.1:${llmAddr.port}/v1`, model: "mock-chat", apiKey: "sk-test" },
    },
    home,
  );

  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  try {
    const abort = new AbortController();
    let jobId = "";
    const res = await fetch(`${address}/local/agent/sessions/s-skill-cancel/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "/code-search 检索订单链路",
        mentions: [{ type: "repository", id: "r-1", label: "demo-orders" }],
        skill: { id: "code-search" },
      }),
      signal: abort.signal,
    });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    while (!jobId) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const m = buf.match(/"jobId":"([^"]+)"/);
      if (m) jobId = m[1]!;
    }
    assert.ok(jobId);

    await Promise.race([
      llmEntered.promise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("code-search 未进入上游 LLM 调用")), 3000),
      ),
    ]);

    // 先断开 SSE：不应中止上游 LLM
    abort.abort();
    await reader.cancel().catch(() => undefined);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(upstreamAborted, false, "SSE 断开不应中止 longRunning Skill");

    // 再显式 cancel：应立即中止上游 LLM 并将 Job 置为 cancelled
    const cancelRes = await fetch(`${address}/local/agent/sessions/s-skill-cancel/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(cancelRes.status, 200);
    assert.deepEqual(await cancelRes.json(), { cancelled: true, sessionId: "s-skill-cancel" });

    await Promise.race([
      llmClosed.promise,
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error("显式 cancel 未中止 longRunning Skill 的上游 LLM")),
          3000,
        ),
      ),
    ]);

    const deadline = Date.now() + 3000;
    let jobState = "";
    while (Date.now() < deadline) {
      const job = (await (
        await fetch(`${address}/local/skill-runs/${encodeURIComponent(jobId)}`)
      ).json()) as { state: string };
      jobState = job.state;
      if (jobState === "cancelled" || jobState === "failed" || jobState === "succeeded") break;
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(jobState, "cancelled");
  } finally {
    await app.close();
    llmServer.closeAllConnections?.();
    await new Promise<void>((done) => llmServer.close(() => done()));
    await backend.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("多轮工具调用回合在工具执行期间断开 SSE 后不会丢弃结果", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-turn-tool-"));
  const round2Reached = deferred();
  let llmRound = 0;

  const llm = await startHttpServer((_req, _body, res) => {
    llmRound += 1;
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    if (llmRound === 1) {
      writeSseChunk(res, {
        id: "cmpl-r1",
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call-1",
                  type: "function",
                  function: { name: "list_repositories", arguments: "{}" },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
      });
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    round2Reached.resolve();
    writeSseChunk(res, {
      id: "cmpl-r2",
      choices: [{ delta: { content: "工具查询完成，共 1 个仓库。" }, finish_reason: "stop" }],
    });
    res.write("data: [DONE]\n\n");
    res.end();
  });

  const repoGate = deferred();
  const repoEntered = deferred();
  const messages: Array<Record<string, unknown>> = [];
  let seq = 0;
  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url.startsWith("/api/repositories")) {
      repoEntered.resolve();
      void repoGate.promise.then(() =>
        json(200, {
          items: [{ id: "r-1", alias: "demo-repo", name: "demo-repo" }],
          total: 1,
          page: 1,
          page_size: 100,
        }),
      );
      return;
    }
    if (req.method === "GET" && url === "/api/chats/s-tool") {
      return json(200, { id: "s-tool", title: "工具对话", messages });
    }
    if (req.method === "POST" && url === "/api/chats/s-tool/messages") {
      seq += 1;
      const rec = { id: `m-${seq}`, session_id: "s-tool", seq, ...(JSON.parse(body) as object) };
      messages.push(rec);
      return json(201, rec);
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  writeState(
    {
      root: home,
      git: "",
      tools: {},
      mounts: {},
      repositoryPaths: {},
      ai: { baseUrl: `${llm.origin}/v1`, model: "mock-chat", apiKey: "sk-test" },
    },
    home,
  );
  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  try {
    const abort = new AbortController();
    const resPromise = fetch(`${address}/local/agent/sessions/s-tool/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "查看仓库列表", mentions: [] }),
      signal: abort.signal,
    }).catch(() => undefined);

    await repoEntered.promise;
    abort.abort();
    await resPromise;
    await new Promise((r) => setTimeout(r, 60));

    repoGate.resolve();
    await Promise.race([
      round2Reached.promise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("工具完成后未继续进入第二轮 planner")), 3000),
      ),
    ]);

    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (messages.some((m) => m.role === "assistant")) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    const assistant = messages.find((m) => m.role === "assistant");
    assert.ok(assistant);
    assert.equal(assistant.status, "completed");
    assert.equal(assistant.content_md, "工具查询完成，共 1 个仓库。");
  } finally {
    repoGate.resolve();
    await app.close();
    await llm.close();
    await backend.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("POST /local/agent/sessions/:id/resume 断开 SSE 不中止，支持 /stream 重连与显式 /cancel", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-resume-lifecycle-"));
  const cp = new FileCheckpointer<ChatAgentGraphState>(home);
  const threadId = "chat-turn-resume-1";
  cp.save({
    checkpointId: "cp-1",
    threadId,
    graphId: "chat-agent-loop",
    step: 1,
    nodeId: "execute_tools",
    edgeKind: "interrupt",
    stateKeysChanged: ["pendingApprovals"],
    nextNode: "apply_approval",
    status: "interrupted",
    createdAt: new Date().toISOString(),
    state: {
      sessionId: "s-resume",
      userMessage: "执行审批 SQL",
      messages: [
        { role: "system", content: "你是助手" },
        { role: "user", content: "执行审批 SQL" },
        {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "tc-1",
              type: "function",
              function: { name: "mcp__db__exec", arguments: "{}" },
            },
          ],
        },
      ],
      round: 1,
      toolRoundsExecuted: 1,
      seq: 1,
      pendingToolCalls: [],
      pendingApprovals: [
        {
          toolCallId: "tc-1",
          toolName: "exec",
          label: "执行 SQL",
          category: "MCP",
          kind: "mcp",
          serverName: "db",
          rawArguments: "{}",
          args: {},
          stepId: "step-1",
          cardId: "card-1",
          proposal: {
            intent: "call_mcp_tool",
            title: "执行 SQL",
            payload: { server_name: "db", tool_name: "exec", arguments: {} },
            preview: {},
          },
        },
      ],
      approvalResolutions: [],
      doomLoopForceClose: false,
      usageRounds: 1,
      totalPromptTokens: 0,
      totalCompletionTokens: 0,
      hasPromptTokens: false,
      hasCompletionTokens: false,
      phase: "awaiting_approval",
    },
  });

  const llmEntered = deferred();
  const llmClosed = deferred();
  let upstreamAborted = false;
  const llmServer = http.createServer((req, res) => {
    req.resume();
    res.on("close", () => {
      if (!res.writableEnded) {
        upstreamAborted = true;
        llmClosed.resolve();
      }
    });
    llmEntered.resolve();
  });
  await new Promise<void>((resolve) => llmServer.listen(0, "127.0.0.1", () => resolve()));
  const llmAddr = llmServer.address();
  assert.ok(llmAddr && typeof llmAddr !== "string");

  const messages: Array<Record<string, unknown>> = [];
  let seq = 0;
  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url === "/api/chats/actions/card-1") {
      return json(200, {
        id: "card-1",
        session_id: "s-resume",
        message_id: "m-0",
        intent: "call_mcp_tool",
        title: "执行 SQL",
        status: "succeeded",
        payload: { server_name: "db", tool_name: "exec", arguments: {} },
        preview: {},
        result: { server_name: "db", tool_name: "exec", text: "ok" },
        error_message: "",
      });
    }
    if (req.method === "POST" && url === "/api/chats/s-resume/messages") {
      seq += 1;
      const rec = { id: `m-${seq}`, session_id: "s-resume", seq, ...(JSON.parse(body) as object) };
      messages.push(rec);
      return json(201, rec);
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  writeState(
    {
      root: home,
      git: "",
      tools: {},
      mounts: {},
      repositoryPaths: {},
      ai: { baseUrl: `http://127.0.0.1:${llmAddr.port}/v1`, model: "mock-chat", apiKey: "sk-test" },
    },
    home,
  );
  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  try {
    const abort = new AbortController();
    const resPromise = fetch(`${address}/local/agent/sessions/s-resume/resume`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ threadId, cardId: "card-1" }),
      signal: abort.signal,
    }).catch(() => undefined);

    await llmEntered.promise;
    abort.abort();
    await resPromise;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(upstreamAborted, false, "resume 断开 SSE 不应中止上游 LLM");

    const reattach = await fetch(`${address}/local/agent/sessions/s-resume/stream`);
    assert.equal(reattach.status, 200);
    const reader = reattach.body!.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    while (!buf.includes("event: snapshot")) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
    }
    const snapMatch = buf.match(/event: snapshot\ndata: (\{[^\n]+\})/);
    assert.ok(snapMatch);
    assert.equal((JSON.parse(snapMatch[1]!) as { isResume: boolean }).isResume, true);
    await reader.cancel().catch(() => undefined);

    const cancelRes = await fetch(`${address}/local/agent/sessions/s-resume/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.deepEqual(await cancelRes.json(), { cancelled: true, sessionId: "s-resume" });
    await Promise.race([
      llmClosed.promise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("resume 显式 cancel 未中止上游 LLM")), 3000),
      ),
    ]);

    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (messages.some((m) => m.role === "assistant")) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    const errMsg = messages.find((m) => m.role === "assistant");
    assert.ok(errMsg);
    assert.equal(errMsg.error_message, "已停止本次断点恢复");
  } finally {
    await app.close();
    llmServer.closeAllConnections?.();
    await new Promise<void>((done) => llmServer.close(() => done()));
    await backend.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
