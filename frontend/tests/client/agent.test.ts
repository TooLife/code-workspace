import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createChatAgentTools } from "../../client/agent-tools.ts";
import { buildClient } from "../../client/server.ts";
import { readState, writeState } from "../../client/state.ts";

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
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

test("AI 对话流式识别创建需求意图并生成确认卡片，确认后落库且密钥不进后端", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-agent-home-"));
  const secretKey = "sk-test-client-only-secret";
  const backendLog: Array<{ method: string; url: string; body: string }> = [];
  const cards = new Map<string, Record<string, unknown>>();
  const messages: Array<Record<string, unknown>> = [];
  let sessionTitle = "新对话";

  const backend = await startHttpServer((req, body, res) => {
    backendLog.push({ method: req.method || "GET", url: req.url || "", body });
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url === "/api/chats/s-1") {
      return json(200, { id: "s-1", title: sessionTitle, messages });
    }
    if (req.method === "PATCH" && url === "/api/chats/s-1") {
      const parsed = JSON.parse(body) as { title?: string };
      if (parsed.title) sessionTitle = parsed.title;
      return json(200, { id: "s-1", title: sessionTitle });
    }
    if (req.method === "POST" && url === "/api/chats/s-1/messages") {
      const parsed = JSON.parse(body) as {
        role: string;
        content_md: string;
        steps?: unknown[];
        action_cards?: Array<{
          intent: string;
          title: string;
          payload: Record<string, unknown>;
          preview: Record<string, unknown>;
        }>;
      };
      const messageId = `msg-${messages.length + 1}`;
      const savedCards = (parsed.action_cards || []).map((card, idx) => {
        const id = `card-${cards.size + idx + 1}`;
        const row = {
          id,
          session_id: "s-1",
          message_id: messageId,
          intent: card.intent,
          title: card.title,
          status: "pending",
          payload: card.payload,
          preview: card.preview,
          result: {},
          error_message: "",
        };
        cards.set(id, row);
        return row;
      });
      const msg = {
        id: messageId,
        session_id: "s-1",
        seq: messages.length + 1,
        role: parsed.role,
        content_md: parsed.content_md,
        steps: parsed.steps || [],
        action_cards: savedCards,
      };
      messages.push(msg);
      return json(201, msg);
    }
    if (req.method === "GET" && url.startsWith("/api/chats/actions/")) {
      const cardId = url.split("/").pop() || "";
      const row = cards.get(cardId);
      return row ? json(200, row) : json(404, { message: "not found" });
    }
    if (req.method === "PATCH" && url.startsWith("/api/chats/actions/")) {
      const cardId = url.split("/").pop() || "";
      const row = cards.get(cardId) || {};
      const patch = JSON.parse(body) as Record<string, unknown>;
      const merged = { ...row, ...patch };
      cards.set(cardId, merged);
      return json(200, merged);
    }
    if (req.method === "GET" && url === "/api/repositories/repo-1") {
      return json(200, {
        id: "repo-1",
        alias: "orders-ms",
        remote_url: "git@host:team/orders.git",
        subpath: "",
        commit_compare_branch: "main",
      });
    }
    if (req.method === "GET" && url.startsWith("/api/repositories")) {
      return json(200, {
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
    if (req.method === "POST" && url === "/api/requirements") {
      const parsed = JSON.parse(body) as { key: string; title: string };
      return json(201, { id: "req-99", key: parsed.key, title: parsed.title });
    }
    if (req.method === "POST" && url === "/api/requirements/req-99/acceptance-items") {
      return json(200, { id: "req-99" });
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  let llmCalls = 0;
  const llm = await startHttpServer((req, _body, res) => {
    llmCalls += 1;
    assert.equal(req.headers.authorization, `Bearer ${secretKey}`);
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    if (llmCalls === 1) {
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "用户要创建需求并关联 orders-ms 仓库。" } }] })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_1",
                    function: {
                      name: "propose_create_requirement",
                      arguments: JSON.stringify({
                        key: "#41008",
                        title: "订单限流策略",
                        acceptance_items: ["限流阈值可配置"],
                        repositories: [{ alias: "orders-ms", branch: "feat/rate-limit" }],
                      }),
                    },
                  },
                ],
              },
            },
          ],
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.write(
      `data: ${JSON.stringify({ choices: [{ delta: { content: "已为你生成创建需求 #41008 的确认卡片，核对后点击确认即可落库。" } }] })}\n\n`,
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
      ai: { baseUrl: llm.origin, model: "glm-5.3-flash", apiKey: secretKey },
    },
    home,
  );

  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  try {
    const turnRes = await fetch(`${address}/local/agent/sessions/s-1/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "帮我新建需求 #41008 订单限流策略" }),
    });
    assert.equal(turnRes.status, 200);
    const sse = await turnRes.text();
    assert.match(sse, /event: step_start/);
    assert.match(sse, /event: action_card/);
    assert.match(sse, /event: persisted/);
    assert.equal(cards.size, 1);

    // 确认后端从未收到过 AI 密钥
    for (const entry of backendLog) {
      assert.ok(!entry.body.includes(secretKey), "AI API key must never reach backend");
    }

    const cardId = [...cards.keys()][0];
    const execRes = await fetch(`${address}/local/agent/actions/${cardId}/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(execRes.status, 200);
    const executed = (await execRes.json()) as {
      status: string;
      result: { id: string; href: string };
    };
    assert.equal(executed.status, "succeeded");
    assert.equal(executed.result.id, "req-99");
    assert.equal(executed.result.href, "/requirements/req-99");
    assert.ok(
      backendLog.some(
        (item) =>
          item.method === "POST" && item.url === "/api/requirements/req-99/acceptance-items",
      ),
    );
  } finally {
    await app.close();
    await backend.close();
    await llm.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("排期动作卡片遇到 409 版本变化时自动刷新预览并回到待确认状态", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-agent-sched-"));
  let card: Record<string, unknown> = {
    id: "card-sched",
    session_id: "s-1",
    message_id: "m-1",
    intent: "schedule_requirement",
    title: "排期 #41008 → 2026-12-25",
    status: "pending",
    payload: { requirement_id: "req-99", release_date: "2026-12-25", token: "stale-token" },
    preview: { summary: "旧预览", changes: [] },
    result: {},
    error_message: "",
  };
  let scheduleAttempts = 0;

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url === "/api/chats/actions/card-sched") return json(200, card);
    if (req.method === "PATCH" && url === "/api/chats/actions/card-sched") {
      card = { ...card, ...(JSON.parse(body) as Record<string, unknown>) };
      return json(200, card);
    }
    if (req.method === "POST" && url === "/api/requirements/req-99/schedule") {
      scheduleAttempts += 1;
      const parsed = JSON.parse(body) as { token: string };
      if (parsed.token === "stale-token") {
        return json(409, { code: "PLAN_TOKEN_MISMATCH", message: "发布计划已变化，请重新预览" });
      }
      return json(200, { id: "rel-2", name: "V1.9.15" });
    }
    if (req.method === "GET" && url.startsWith("/api/requirements/req-99/schedule-preview")) {
      return json(200, { summary: "新版本 V1.9.15", token: "fresh-token", changes: [] });
    }
    return json(200, {});
  });

  const app = await buildClient({ apiOrigin: backend.origin, home });
  try {
    const first = await app.inject({
      method: "POST",
      url: "/local/agent/actions/card-sched/execute",
      payload: {},
    });
    assert.equal(first.statusCode, 200);
    const refreshed = JSON.parse(first.body) as {
      status: string;
      payload: { token: string };
      error_message: string;
    };
    assert.equal(refreshed.status, "pending");
    assert.equal(refreshed.payload.token, "fresh-token");
    assert.match(refreshed.error_message, /刷新最新版本号预览/);

    const second = await app.inject({
      method: "POST",
      url: "/local/agent/actions/card-sched/execute",
      payload: {},
    });
    assert.equal(second.statusCode, 200);
    const done = JSON.parse(second.body) as { status: string; result: { href: string } };
    assert.equal(done.status, "succeeded");
    assert.equal(done.result.href, "/versions/rel-2");
    assert.equal(scheduleAttempts, 2);
  } finally {
    await app.close();
    await backend.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("批量排期透传 expected_release_id，且非排期漂移或快照未变的 409 直接失败不死循环", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-agent-sched-loop-"));
  const cards = new Map<string, Record<string, unknown>>([
    [
      "card-batch-move",
      {
        id: "card-batch-move",
        session_id: "s-1",
        message_id: "m-1",
        intent: "schedule_requirement",
        title: "关联 #34452、D-030 → 2027-01-08",
        status: "pending",
        payload: {
          requirement_id: "req-1",
          requirement_key: "#34452",
          requirement_title: "需求一",
          requirements: [
            { requirement_id: "req-1", requirement_key: "#34452", requirement_title: "需求一" },
            { requirement_id: "req-2", requirement_key: "D-030", requirement_title: "需求二" },
          ],
          release_date: "2027-01-08",
          token: "tok-1",
          expected_release_id: "rel-old-1",
        },
        preview: { summary: "将排到 2027-01-08，并新建版本", changes: [] },
        result: {},
        error_message: "",
      },
    ],
    [
      "card-non-drift-409",
      {
        id: "card-non-drift-409",
        session_id: "s-1",
        message_id: "m-2",
        intent: "schedule_requirement",
        title: "排期 #34453 → 2027-01-08",
        status: "pending",
        payload: {
          requirement_id: "req-3",
          requirement_key: "#34453",
          release_date: "2027-01-08",
          token: "tok-3",
          expected_release_id: "rel-archived",
        },
        preview: { summary: "将排到 2027-01-08", changes: [] },
        result: {},
        error_message: "",
      },
    ],
    [
      "card-identical-409",
      {
        id: "card-identical-409",
        session_id: "s-1",
        message_id: "m-3",
        intent: "schedule_requirement",
        title: "排期 #34454 → 2027-01-08",
        status: "pending",
        payload: {
          requirement_id: "req-4",
          requirement_key: "#34454",
          release_date: "2027-01-08",
          token: "tok-same",
          expected_release_id: "rel-old-4",
        },
        preview: { summary: "将排到 2027-01-08", changes: [] },
        result: {},
        error_message: "",
      },
    ],
  ]);
  const receivedBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
  let previewCallsForReq3 = 0;

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url.startsWith("/api/chats/actions/")) {
      const id = url.split("/").pop() || "";
      return json(200, cards.get(id) ?? {});
    }
    if (req.method === "PATCH" && url.startsWith("/api/chats/actions/")) {
      const id = url.split("/").pop() || "";
      const next = { ...(cards.get(id) ?? {}), ...(JSON.parse(body) as Record<string, unknown>) };
      cards.set(id, next);
      return json(200, next);
    }
    if (req.method === "GET" && url.startsWith("/api/requirements/req-2/schedule-preview")) {
      return json(200, {
        summary: "将排到 2027-01-08",
        token: "tok-2",
        expected_release_id: "rel-old-2",
        changes: [],
      });
    }
    if (req.method === "GET" && url.startsWith("/api/requirements/req-3/schedule-preview")) {
      previewCallsForReq3 += 1;
      return json(200, {
        summary: "将排到 2027-01-08",
        token: "tok-3-new",
        expected_release_id: "rel-archived",
        changes: [],
      });
    }
    if (req.method === "GET" && url.startsWith("/api/requirements/req-4/schedule-preview")) {
      return json(200, {
        summary: "将排到 2027-01-08",
        token: "tok-same",
        expected_release_id: "rel-old-4",
        changes: [],
      });
    }
    if (req.method === "POST" && /^\/api\/requirements\/req-\d+\/schedule$/.test(url)) {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      receivedBodies.push({ url, body: parsed });
      if (url.includes("/req-1/")) {
        if (parsed.expected_release_id !== "rel-old-1") {
          return json(409, {
            code: "REQUIREMENT_SCHEDULE_CHANGED",
            message: "需求排期已变化，请刷新后重试",
          });
        }
        return json(200, { id: "rel-2027-01-08", name: "2027-01-08" });
      }
      if (url.includes("/req-2/")) {
        if (parsed.expected_release_id !== "rel-old-2") {
          return json(409, {
            code: "REQUIREMENT_SCHEDULE_CHANGED",
            message: "需求排期已变化，请刷新后重试",
          });
        }
        return json(200, { id: "rel-2027-01-08", name: "2027-01-08" });
      }
      if (url.includes("/req-3/")) {
        return json(409, {
          code: "RELEASE_ARCHIVED",
          message: "已归档版本不能调整需求",
        });
      }
      if (url.includes("/req-4/")) {
        return json(409, {
          code: "REQUIREMENT_SCHEDULE_CHANGED",
          message: "需求排期已变化，请刷新后重试",
        });
      }
    }
    return json(200, {});
  });

  const app = await buildClient({ apiOrigin: backend.origin, home });
  try {
    const batchRes = await app.inject({
      method: "POST",
      url: "/local/agent/actions/card-batch-move/execute",
      payload: {},
    });
    assert.equal(batchRes.statusCode, 200);
    const batchDone = JSON.parse(batchRes.body) as { status: string; result: { id: string } };
    assert.equal(batchDone.status, "succeeded");
    assert.equal(batchDone.result.id, "rel-2027-01-08");
    assert.deepEqual(
      receivedBodies.map((entry) => [entry.url, entry.body.expected_release_id]),
      [
        ["/api/requirements/req-1/schedule", "rel-old-1"],
        ["/api/requirements/req-2/schedule", "rel-old-2"],
      ],
    );

    const nonDriftRes = await app.inject({
      method: "POST",
      url: "/local/agent/actions/card-non-drift-409/execute",
      payload: {},
    });
    assert.equal(nonDriftRes.statusCode, 200);
    const nonDriftDone = JSON.parse(nonDriftRes.body) as {
      status: string;
      error_message: string;
    };
    assert.equal(nonDriftDone.status, "failed");
    assert.equal(nonDriftDone.error_message, "已归档版本不能调整需求");
    assert.equal(previewCallsForReq3, 0);

    const identicalRes = await app.inject({
      method: "POST",
      url: "/local/agent/actions/card-identical-409/execute",
      payload: {},
    });
    assert.equal(identicalRes.statusCode, 200);
    const identicalDone = JSON.parse(identicalRes.body) as {
      status: string;
      error_message: string;
    };
    assert.equal(identicalDone.status, "failed");
    assert.equal(identicalDone.error_message, "需求排期已变化，请刷新后重试");
  } finally {
    await app.close();
    await backend.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("未配置本机 AI 模型时明确返回 AI_NOT_CONFIGURED", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-agent-noai-"));
  const app = await buildClient({ apiOrigin: "http://127.0.0.1:9", home });
  try {
    const res = await app.inject({
      method: "POST",
      url: "/local/agent/sessions/s-1/turns",
      payload: { content: "帮我查需求" },
    });
    assert.equal(res.statusCode, 400);
    const body = JSON.parse(res.body) as { code: string };
    assert.equal(body.code, "AI_NOT_CONFIGURED");
  } finally {
    await app.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("propose_delete_requirement 支持默认取消与彻底删除，并拦截已归档版本和模糊歧义", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-agent-del-req-"));
  const calls: Array<{ method: string; url: string }> = [];
  const cards = new Map<string, Record<string, unknown>>();

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    calls.push({ method: req.method || "GET", url });
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url.startsWith("/api/requirements")) {
      return json(200, {
        items: [
          { id: "req-1", key: "#51001", title: "库存盘点优化", cancelled_at: null },
          { id: "req-2", key: "#51002", title: "库存预警通知", cancelled_at: null },
          { id: "req-arch", key: "#51003", title: "历史已归档需求", cancelled_at: null },
        ],
        total: 3,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && url.startsWith("/api/releases")) {
      return json(200, {
        items: [
          {
            id: "rel-active",
            name: "V1.9.25",
            release_date: "2026-12-17",
            archived_at: null,
            requirement_ids: ["req-1"],
          },
          {
            id: "rel-archived",
            name: "V1.9.13",
            release_date: "2026-11-01",
            archived_at: "2026-11-02T00:00:00Z",
            requirement_ids: ["req-arch"],
          },
        ],
        total: 2,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && url.startsWith("/api/workspaces")) {
      return json(200, {
        items: [
          {
            id: "ws-1",
            slug: "requirement-51001",
            description: "库存盘点",
            kind: "local",
            requirement_id: "req-1",
            archived_at: null,
          },
        ],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && url.startsWith("/api/chats/actions/")) {
      const id = url.split("/").pop() || "";
      const row = cards.get(id);
      return row ? json(200, row) : json(404, { message: "not found" });
    }
    if (req.method === "PATCH" && url.startsWith("/api/chats/actions/")) {
      const id = url.split("/").pop() || "";
      const merged = { ...(cards.get(id) || {}), ...(JSON.parse(body) as Record<string, unknown>) };
      cards.set(id, merged);
      return json(200, merged);
    }
    if (req.method === "POST" && url === "/api/requirements/req-1/cancel") {
      return json(200, { id: "req-1", key: "#51001", title: "库存盘点优化" });
    }
    if (req.method === "DELETE" && url === "/api/requirements/req-1") {
      res.writeHead(204);
      res.end();
      return;
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  const tools = createChatAgentTools(backend.origin, () => ({
    root: home,
    git: "git",
    tools: {},
    repositoryPaths: {},
    mounts: {},
  }));
  const deleteReqTool = tools.find((tool) => tool.name === "propose_delete_requirement");
  assert.ok(deleteReqTool, "propose_delete_requirement tool must be registered");

  const app = await buildClient({ apiOrigin: backend.origin, home });
  try {
    // 1. 模糊匹配到多条需求时报错要求指明编号
    await assert.rejects(
      () => deleteReqTool.execute({ requirement_key_or_id: "库存" }),
      /匹配到多条需求/,
    );

    // 2. 已归档版本内的需求被提前拦截
    await assert.rejects(
      () => deleteReqTool.execute({ requirement_key_or_id: "#51003" }),
      /已归档版本 V1\.9\.13/,
    );

    // 3. 默认生成 cancel 确认卡片，确认后调用 /cancel
    const proposed = await deleteReqTool.execute({ requirement_key_or_id: "#51001" });
    assert.ok(proposed.proposal);
    assert.equal(proposed.proposal.intent, "delete_requirement");
    assert.equal(proposed.proposal.payload.mode, "cancel");
    assert.equal(
      (proposed.proposal.preview.linked_workspaces as Array<{ slug: string }>)[0]?.slug,
      "requirement-51001",
    );

    cards.set("card-del-cancel", {
      id: "card-del-cancel",
      session_id: "s-1",
      message_id: "m-1",
      intent: proposed.proposal.intent,
      title: proposed.proposal.title,
      status: "pending",
      payload: proposed.proposal.payload,
      preview: proposed.proposal.preview,
      result: {},
      error_message: "",
    });
    const cancelRes = await app.inject({
      method: "POST",
      url: "/local/agent/actions/card-del-cancel/execute",
      payload: {},
    });
    assert.equal(cancelRes.statusCode, 200);
    const cancelledCard = JSON.parse(cancelRes.body) as {
      status: string;
      result: { mode: string; href: string };
    };
    assert.equal(cancelledCard.status, "succeeded");
    assert.equal(cancelledCard.result.mode, "cancel");
    assert.equal(cancelledCard.result.href, "/versions/archives");

    // 4. 在卡片上切换为 permanent 彻底删除，确认后调用 DELETE /api/requirements/req-1
    cards.set("card-del-perm", {
      id: "card-del-perm",
      session_id: "s-1",
      message_id: "m-1",
      intent: "delete_requirement",
      title: "取消需求 #51001",
      status: "pending",
      payload: proposed.proposal.payload,
      preview: proposed.proposal.preview,
      result: {},
      error_message: "",
    });
    const permRes = await app.inject({
      method: "POST",
      url: "/local/agent/actions/card-del-perm/execute",
      payload: { payload: { mode: "permanent" } },
    });
    assert.equal(permRes.statusCode, 200);
    const permCard = JSON.parse(permRes.body) as {
      status: string;
      title: string;
      result: { mode: string; href: string };
    };
    assert.equal(permCard.status, "succeeded");
    assert.equal(permCard.title, "彻底删除需求 #51001");
    assert.equal(permCard.result.mode, "permanent");
    assert.equal(permCard.result.href, "/requirements");
    assert.ok(calls.some((c) => c.method === "DELETE" && c.url === "/api/requirements/req-1"));
  } finally {
    await app.close();
    await backend.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("propose_delete_workspace 对有未提交改动的本机副本先二次确认拦截，确认后清理副本并支持同步删除定义及单点重试", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-agent-del-ws-root-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-agent-del-ws-home-"));
  const wsDir = path.join(root, "cw-demo-local");
  const repoDir = path.join(wsDir, "orders-ms");
  const wsFile = path.join(wsDir, "demo-local.code-workspace");
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["-C", repoDir, "init"], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "Tester"]);
  fs.writeFileSync(path.join(repoDir, "README.md"), "hello\n");
  execFileSync("git", ["-C", repoDir, "add", "."], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { stdio: "ignore" });
  // 制造未提交本地改动，触发 removeLocalWorkspace 的安全二次确认
  fs.writeFileSync(path.join(repoDir, "dirty.txt"), "uncommitted change\n");
  fs.writeFileSync(wsFile, JSON.stringify({ folders: [{ path: "orders-ms" }] }));

  writeState(
    {
      root,
      git: "git",
      tools: {},
      repositoryPaths: {},
      mounts: {
        "ws-local": {
          directory: wsDir,
          workspaceFile: wsFile,
        },
      },
    },
    home,
  );

  const cards = new Map<string, Record<string, unknown>>();
  let deleteLocalWsCalls = 0;
  let deleteVirtualWsCalls = 0;

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url.startsWith("/api/workspaces")) {
      return json(200, {
        items: [
          {
            id: "ws-local",
            slug: "demo-local",
            description: "本地演示工作区",
            kind: "local",
            requirement_id: null,
            archived_at: null,
            repositories: [{ repository_id: "repo-1", branch: "main", mode: "checkout" }],
          },
          {
            id: "ws-virtual",
            slug: "demo-virtual",
            description: "虚拟工作区",
            kind: "virtual",
            requirement_id: null,
            archived_at: null,
            repositories: [],
          },
        ],
        total: 2,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && url === "/api/repositories/repo-1") {
      return json(200, {
        id: "repo-1",
        alias: "orders-ms",
        remote_url: "git@host:team/orders.git",
        subpath: "",
        commit_compare_branch: "main",
      });
    }
    if (req.method === "GET" && url.startsWith("/api/repositories")) {
      return json(200, {
        items: [
          {
            id: "repo-1",
            alias: "orders-ms",
            remote_url: "git@host:team/orders.git",
            commit_compare_branch: "main",
          },
        ],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && url.startsWith("/api/chats/actions/")) {
      const id = url.split("/").pop() || "";
      const row = cards.get(id);
      return row ? json(200, row) : json(404, { message: "not found" });
    }
    if (req.method === "PATCH" && url.startsWith("/api/chats/actions/")) {
      const id = url.split("/").pop() || "";
      const merged = { ...(cards.get(id) || {}), ...(JSON.parse(body) as Record<string, unknown>) };
      cards.set(id, merged);
      return json(200, merged);
    }
    if (req.method === "POST" && url === "/api/workspaces/ws-local/mount-receipts") {
      return json(201, { id: "rcpt-1", state: "removed" });
    }
    if (req.method === "DELETE" && url === "/api/workspaces/ws-local") {
      deleteLocalWsCalls += 1;
      if (deleteLocalWsCalls === 1) {
        return json(503, { message: "数据库暂时不可用" });
      }
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === "DELETE" && url === "/api/workspaces/ws-virtual") {
      deleteVirtualWsCalls += 1;
      res.writeHead(204);
      res.end();
      return;
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  const app = await buildClient({ apiOrigin: backend.origin, home });
  const tools = createChatAgentTools(backend.origin, () => ({
    root,
    git: "git",
    tools: {},
    repositoryPaths: {},
    mounts: {
      "ws-local": {
        directory: wsDir,
        workspaceFile: wsFile,
      },
    },
  }));
  const deleteWsTool = tools.find((tool) => tool.name === "propose_delete_workspace");
  assert.ok(deleteWsTool, "propose_delete_workspace tool must be registered");

  try {
    // 1. 虚拟 Workspace：默认直接删除定义
    const virtualProposal = await deleteWsTool.execute({ workspace_slug_or_id: "demo-virtual" });
    assert.equal(virtualProposal.proposal?.payload.delete_definition, true);
    assert.equal(virtualProposal.proposal?.preview.mounted_here, false);
    cards.set("card-del-virtual", {
      id: "card-del-virtual",
      session_id: "s-1",
      message_id: "m-1",
      intent: "delete_workspace",
      title: virtualProposal.proposal!.title,
      status: "pending",
      payload: virtualProposal.proposal!.payload,
      preview: virtualProposal.proposal!.preview,
      result: {},
      error_message: "",
    });
    const virtualExec = await app.inject({
      method: "POST",
      url: "/local/agent/actions/card-del-virtual/execute",
      payload: {},
    });
    assert.equal(virtualExec.statusCode, 200);
    assert.equal(JSON.parse(virtualExec.body).status, "succeeded");
    assert.equal(deleteVirtualWsCalls, 1);

    // 2. 本地 Workspace：默认 delete_definition = false，先执行遇到未提交改动被安全拦截
    const localProposal = await deleteWsTool.execute({ workspace_slug_or_id: "demo-local" });
    assert.equal(localProposal.proposal?.payload.delete_definition, false);
    assert.equal(localProposal.proposal?.preview.mounted_here, true);
    cards.set("card-del-local", {
      id: "card-del-local",
      session_id: "s-1",
      message_id: "m-2",
      intent: "delete_workspace",
      title: localProposal.proposal!.title,
      status: "pending",
      payload: localProposal.proposal!.payload,
      preview: localProposal.proposal!.preview,
      result: {},
      error_message: "",
    });

    const firstTry = await app.inject({
      method: "POST",
      url: "/local/agent/actions/card-del-local/execute",
      payload: { payload: { delete_definition: true, discard_changes: false } },
    });
    assert.equal(firstTry.statusCode, 200);
    const intercepted = JSON.parse(firstTry.body) as {
      status: string;
      preview: { requires_confirmation: boolean; warnings: string[] };
    };
    assert.equal(intercepted.status, "pending");
    assert.equal(intercepted.preview.requires_confirmation, true);
    assert.ok(intercepted.preview.warnings.length > 0);
    assert.equal(fs.existsSync(wsDir), true, "目录在二次确认前不得被删除");
    assert.equal(deleteLocalWsCalls, 0, "后端定义在本地拦截时不得被删除");

    // 3. 用户确认丢弃改动 + 同步删定义；若后端删除失败进入 partial_failed，保留本地已删结果
    const secondTry = await app.inject({
      method: "POST",
      url: "/local/agent/actions/card-del-local/execute",
      payload: { payload: { delete_definition: true, discard_changes: true } },
    });
    assert.equal(secondTry.statusCode, 200);
    const partial = JSON.parse(secondTry.body) as {
      status: string;
      result: { local_removed: boolean; definition_deleted: boolean };
    };
    assert.equal(fs.existsSync(wsDir), false, "二次确认后本机目录应被清理");
    assert.equal(partial.status, "partial_failed");
    assert.equal(partial.result.local_removed, true);
    assert.equal(partial.result.definition_deleted, false);

    // 4. 单点重试删除后端定义记录
    const retryRes = await app.inject({
      method: "POST",
      url: "/local/agent/actions/card-del-local/execute",
      payload: { retryDeleteDefinition: true },
    });
    assert.equal(retryRes.statusCode, 200);
    const finished = JSON.parse(retryRes.body) as {
      status: string;
      result: { local_removed: boolean; definition_deleted: boolean; href: string };
    };
    assert.equal(finished.status, "succeeded");
    assert.equal(finished.result.local_removed, true);
    assert.equal(finished.result.definition_deleted, true);
    assert.equal(finished.result.href, "/workspaces");
    assert.equal(deleteLocalWsCalls, 2);
  } finally {
    await app.close();
    await backend.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("list_releases 与 search_requirements 支持按发布日期下推筛选并带出正文和验收项，超长结果不破坏 JSON 且空回复自动补全", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-agent-rel-query-"));
  const bigMd = "详细设计说明。".repeat(200);
  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url.startsWith("/api/releases")) {
      return json(200, {
        items: [
          {
            id: "rel-24",
            name: "V1.9.24",
            release_date: "2026-12-10",
            notes_md: "双十二版本",
            archived_at: null,
            published_at: null,
            requirement_ids: ["r-1", "r-2", "r-cancelled"],
          },
          {
            id: "rel-25",
            name: "V1.9.25",
            release_date: "2026-12-22",
            notes_md: "",
            archived_at: null,
            published_at: null,
            requirement_ids: ["r-other"],
          },
        ],
        total: 2,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && url.startsWith("/api/requirements")) {
      return json(200, {
        items: [
          {
            id: "r-1",
            key: "#34416",
            title: "商品映射关系维护优化",
            content_md: bigMd,
            cancelled_at: null,
            acceptance_items: [{ content: "支持批量导出映射" }],
            repositories: [],
          },
          {
            id: "r-2",
            key: "DRAFT-1",
            title: "价格消息重推",
            content_md: "重推失败消息",
            cancelled_at: null,
            acceptance_items: [],
            repositories: [],
          },
          {
            id: "r-cancelled",
            key: "#34385",
            title: "已取消旧需求",
            content_md: "",
            cancelled_at: "2026-12-01T00:00:00Z",
            acceptance_items: [],
            repositories: [],
          },
          {
            id: "r-other",
            key: "#35000",
            title: "其他日期需求",
            content_md: "",
            cancelled_at: null,
            acceptance_items: [],
            repositories: [],
          },
        ],
        total: 4,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && url === "/api/chats/s-q") {
      return json(200, { id: "s-q", title: "新对话", messages: [] });
    }
    if (req.method === "PATCH" && url === "/api/chats/s-q") {
      return json(200, { id: "s-q", title: "查询测试" });
    }
    if (req.method === "POST" && url === "/api/chats/s-q/messages") {
      return json(201, { id: "m-1", ...(JSON.parse(body) as Record<string, unknown>) });
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  const tools = createChatAgentTools(backend.origin, () => ({
    root: home,
    git: "git",
    tools: {},
    repositoryPaths: {},
    mounts: {},
  }));
  const listRel = tools.find((t) => t.name === "list_releases")!;
  const searchReq = tools.find((t) => t.name === "search_requirements")!;

  let llmCallCount = 0;
  let seenToolPayload = "";
  const llm = await startHttpServer((_req, body, res) => {
    llmCallCount += 1;
    const parsed = JSON.parse(body) as {
      messages: Array<{ role: string; content?: string }>;
    };
    const toolMsg = parsed.messages.find((m) => m.role === "tool");
    if (toolMsg?.content) seenToolPayload = toolMsg.content;
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    if (llmCallCount === 1) {
      res.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "c1",
                    function: {
                      name: "search_requirements",
                      arguments: JSON.stringify({ release_date: "2026-12-10" }),
                    },
                  },
                ],
              },
            },
          ],
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    if (llmCallCount === 2) {
      // 模拟模型仅输出思考过程但正文为空，触发空回复兜底合成
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "已拿到需求" } }] })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.write(
      `data: ${JSON.stringify({ choices: [{ delta: { content: "2026-12-10（V1.9.24）共包含 2 条有效需求：#34416、DRAFT-1。" } }] })}\n\n`,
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
      ai: { baseUrl: llm.origin, model: "glm-5.3-flash", apiKey: "sk-test" },
    },
    home,
  );
  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  try {
    // 1. list_releases 按 release_date 下推筛选并内嵌需求标题与取消计数
    const relResult = (await listRel.execute({ release_date: "2026-12-10" })).data as {
      total: number;
      items: Array<{
        name: string;
        active_requirement_count: number;
        cancelled_requirement_count?: number;
        requirements: Array<{ key: string; cancelled?: boolean }>;
      }>;
    };
    assert.equal(relResult.total, 1);
    assert.equal(relResult.items[0].name, "V1.9.24");
    assert.equal(relResult.items[0].active_requirement_count, 2);
    assert.equal(relResult.items[0].cancelled_requirement_count, 1);
    assert.equal(relResult.items[0].requirements.length, 2);
    assert.deepEqual(
      relResult.items[0].requirements.map((item) => item.key),
      ["#34416", "DRAFT-1"],
    );

    // 2. search_requirements 按 release_date 下推筛选并默认带出正文和验收项
    const reqResult = (await searchReq.execute({ release_date: "2026-12-10" })).data as {
      total: number;
      cancelled_excluded?: number;
      items: Array<{ key: string; content_md?: string; acceptance_items?: string[] }>;
    };
    assert.equal(reqResult.total, 2);
    assert.equal(reqResult.cancelled_excluded, 1);
    assert.deepEqual(
      reqResult.items.map((item) => item.key),
      ["#34416", "DRAFT-1"],
    );
    assert.ok(reqResult.items[0].content_md?.includes("详细设计说明"));
    assert.deepEqual(reqResult.items[0].acceptance_items, ["支持批量导出映射"]);

    // 3. 端到端验证：工具返回为合法完整 JSON，且空回复时自动合成最终中文答复
    const turnRes = await fetch(`${address}/local/agent/sessions/s-q/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "列出2026-12-10发布的需求内容" }),
    });
    assert.equal(turnRes.status, 200);
    const sse = await turnRes.text();
    assert.ok(JSON.parse(seenToolPayload).total === 2, "工具输出必须是完整可解析的 JSON");
    assert.match(sse, /2026-12-10（V1\.9\.24）共包含 2 条有效需求/);
    assert.equal(llmCallCount, 3);
  } finally {
    await app.close();
    await backend.close();
    await llm.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("GET /local/agent/context-meta 返回真实提示词/规则/工具 Token 统计并记录网关 usage", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-agent-ctx-"));
  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url === "/api/chats/s-ctx") {
      return json(200, { id: "s-ctx", title: "新对话", messages: [] });
    }
    if (req.method === "PATCH" && url === "/api/chats/s-ctx") {
      return json(200, { id: "s-ctx", title: "上下文测试" });
    }
    if (req.method === "POST" && url === "/api/chats/s-ctx/messages") {
      return json(201, { id: "m-ctx", ...(JSON.parse(body) as Record<string, unknown>) });
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  const llm = await startHttpServer((_req, _body, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    res.write(
      `data: ${JSON.stringify({ choices: [{ delta: { content: "收到，已处理。" } }] })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({
        choices: [],
        usage: { prompt_tokens: 3120, completion_tokens: 145 },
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
      ai: { baseUrl: llm.origin, model: "glm-5.3-flash", apiKey: "sk-test" },
    },
    home,
  );
  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  try {
    const before = await fetch(`${address}/local/agent/context-meta?sessionId=s-ctx`);
    assert.equal(before.status, 200);
    const metaBefore = (await before.json()) as {
      model: string;
      context_limit: number;
      history_window_messages: number;
      system_prompt: { tokens: number; preview: string };
      rules: { tokens: number; count: number };
      skills: { tokens: number; index_tokens: number; count: number };
      tools: { tokens: number; count: number; items: Array<{ name: string; tokens: number }> };
      last_turn_usage: { last_prompt_tokens?: number } | null;
    };
    assert.equal(metaBefore.model, "glm-5.3-flash");
    assert.equal(metaBefore.context_limit, 200000);
    assert.equal(metaBefore.history_window_messages, 16);
    assert.ok(metaBefore.system_prompt.tokens > 20);
    // 默认单机模式（团队协作关闭）：6 条规则、3 个默认内置 Skill（code-search 已默认停用）、36 个核心对话工具（含 3 个全系统控制工具与 4 个 Workspace 产出/编排工具，不含 6 个团队协同工具）
    assert.equal(metaBefore.rules.count, 6);
    assert.ok(metaBefore.rules.tokens > 100);
    assert.equal(metaBefore.skills.count, 3);
    assert.ok(metaBefore.skills.index_tokens > 30);
    assert.equal(metaBefore.tools.count, 36);
    assert.equal(
      metaBefore.tools.items.some((item) => item.name === "execute_system_quick_action"),
      true,
    );
    assert.equal(
      metaBefore.tools.items.some((item) => item.name === "get_workspace_artifacts"),
      true,
    );
    assert.equal(
      metaBefore.tools.items.some((item) => item.name === "propose_dispatch_workers"),
      true,
    );
    assert.equal(
      metaBefore.tools.items.some((item) => item.name === "list_team_members"),
      false,
    );
    assert.equal(
      metaBefore.tools.items.some((item) => item.name === "list_agent_handoffs"),
      false,
    );
    assert.equal(
      metaBefore.tools.items.some((item) => item.name === "list_deploy_watches"),
      false,
    );
    assert.equal(
      metaBefore.tools.items.some((item) => item.name === "propose_create_handoff"),
      false,
    );
    assert.equal(
      metaBefore.tools.items.some((item) => item.name === "propose_send_team_reminder"),
      false,
    );
    assert.equal(
      metaBefore.tools.items.some((item) => item.name === "propose_start_deploy_watch"),
      false,
    );
    assert.ok(metaBefore.tools.items.some((item) => item.name === "get_workspace_git_status"));
    assert.ok(metaBefore.tools.items.some((item) => item.name === "propose_send_notification"));
    assert.ok(metaBefore.tools.items.some((item) => item.name === "propose_upsert_mcp_server"));
    assert.ok(metaBefore.tools.items.some((item) => item.name === "search_chat_history"));
    assert.ok(metaBefore.tools.items.some((item) => item.name === "search_long_term_memory"));
    assert.ok(metaBefore.tools.items.some((item) => item.name === "save_long_term_memory"));
    assert.ok(metaBefore.tools.tokens > 500);
    assert.equal(metaBefore.last_turn_usage, null);

    // 同进程热开启团队协作模式后立即解锁 7 条规则、7 个默认 Skill、42 个对话工具
    const enableTeamRes = await fetch(`${address}/local/team`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(enableTeamRes.status, 200);
    const metaTeam = (await (
      await fetch(`${address}/local/agent/context-meta?sessionId=s-ctx`)
    ).json()) as typeof metaBefore;
    assert.equal(metaTeam.rules.count, 7);
    assert.equal(metaTeam.skills.count, 7);
    assert.equal(metaTeam.tools.count, 42);
    assert.ok(metaTeam.tools.items.some((item) => item.name === "list_team_members"));
    assert.ok(metaTeam.tools.items.some((item) => item.name === "list_agent_handoffs"));
    assert.ok(metaTeam.tools.items.some((item) => item.name === "list_deploy_watches"));
    assert.ok(metaTeam.tools.items.some((item) => item.name === "propose_create_handoff"));
    assert.ok(metaTeam.tools.items.some((item) => item.name === "propose_send_team_reminder"));
    assert.ok(metaTeam.tools.items.some((item) => item.name === "propose_start_deploy_watch"));

    const turnRes = await fetch(`${address}/local/agent/sessions/s-ctx/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "测试上下文记录" }),
    });
    assert.equal(turnRes.status, 200);
    const sse = await turnRes.text();
    assert.match(sse, /event: usage/);
    assert.match(sse, /"last_prompt_tokens":3120/);

    const after = await fetch(`${address}/local/agent/context-meta?sessionId=s-ctx`);
    const metaAfter = (await after.json()) as {
      last_turn_usage: {
        last_prompt_tokens?: number;
        total_completion_tokens?: number;
        rounds: number;
      } | null;
    };
    assert.equal(metaAfter.last_turn_usage?.last_prompt_tokens, 3120);
    assert.equal(metaAfter.last_turn_usage?.total_completion_tokens, 145);
    assert.equal(metaAfter.last_turn_usage?.rounds, 1);
  } finally {
    await app.close();
    await backend.close();
    await llm.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("propose_update_requirement 与 propose_update_repository 支持增量仓库合并、临时号补录、前置拦截与确认执行", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-agent-upd-req-repo-"));
  const cards = new Map<string, Record<string, unknown>>();
  const patchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const acceptanceCalls: string[] = [];

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url.startsWith("/api/requirements")) {
      return json(200, {
        items: [
          {
            id: "req-draft",
            key: "D-001",
            title: "预包装商品校验",
            content_md: "原正文",
            cancelled_at: null,
            acceptance_items: [{ id: "a-1", content: "已有验收项" }],
            repositories: [{ repository_id: "repo-1", branch: "feat/old", mode: "worktree" }],
          },
          {
            id: "req-formal",
            key: "#60001",
            title: "正式编号需求",
            content_md: "正文",
            cancelled_at: null,
            acceptance_items: [],
            repositories: [],
          },
          {
            id: "req-cancelled",
            key: "#60002",
            title: "已取消需求",
            content_md: "",
            cancelled_at: "2026-12-01T00:00:00Z",
            acceptance_items: [],
            repositories: [],
          },
          {
            id: "req-arch",
            key: "#60003",
            title: "归档需求",
            content_md: "",
            cancelled_at: null,
            acceptance_items: [],
            repositories: [],
          },
        ],
        total: 4,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && url.startsWith("/api/releases")) {
      return json(200, {
        items: [
          {
            id: "rel-arch",
            name: "V1.9.10",
            release_date: "2026-11-01",
            archived_at: "2026-11-02T00:00:00Z",
            requirement_ids: ["req-arch"],
          },
        ],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && url === "/api/repositories/repo-1") {
      return json(200, {
        id: "repo-1",
        alias: "orders-ms",
        remote_url: "git@host:team/orders.git",
        subpath: "",
        commit_compare_branch: "main",
      });
    }
    if (req.method === "GET" && url.startsWith("/api/repositories")) {
      return json(200, {
        items: [
          {
            id: "repo-1",
            alias: "orders-ms",
            remote_url: "git@host:team/orders.git",
            subpath: "",
            commit_compare_branch: "production",
            review_enabled: true,
            ai_summary_enabled: false,
          },
          {
            id: "repo-2",
            alias: "goods-ms",
            remote_url: "git@host:team/goods.git",
            subpath: "",
            commit_compare_branch: "production",
            review_enabled: true,
            ai_summary_enabled: false,
          },
        ],
        total: 2,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && url.startsWith("/api/chats/actions/")) {
      const id = url.split("/").pop() || "";
      const row = cards.get(id);
      return row ? json(200, row) : json(404, { message: "not found" });
    }
    if (req.method === "PATCH" && url.startsWith("/api/chats/actions/")) {
      const id = url.split("/").pop() || "";
      const merged = { ...(cards.get(id) || {}), ...(JSON.parse(body) as Record<string, unknown>) };
      cards.set(id, merged);
      return json(200, merged);
    }
    if (req.method === "PATCH" && url === "/api/requirements/req-draft") {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      patchCalls.push({ url, body: parsed });
      return json(200, {
        id: "req-draft",
        key: parsed.key || "D-001",
        title: parsed.title || "预包装商品校验",
      });
    }
    if (req.method === "POST" && url === "/api/requirements/req-draft/acceptance-items") {
      const parsed = JSON.parse(body) as { content: string };
      acceptanceCalls.push(parsed.content);
      return json(200, { id: "req-draft" });
    }
    if (req.method === "PATCH" && url === "/api/repositories/repo-1") {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      patchCalls.push({ url, body: parsed });
      return json(200, { id: "repo-1", alias: "orders-ms", ...parsed });
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  const tools = createChatAgentTools(backend.origin, () => ({
    root: home,
    git: "git",
    tools: {},
    repositoryPaths: {},
    mounts: {},
  }));
  const updateReqTool = tools.find((tool) => tool.name === "propose_update_requirement");
  const updateRepoTool = tools.find((tool) => tool.name === "propose_update_repository");
  assert.ok(updateReqTool, "propose_update_requirement tool must be registered");
  assert.ok(updateRepoTool, "propose_update_repository tool must be registered");

  const app = await buildClient({ apiOrigin: backend.origin, home });
  try {
    await assert.rejects(
      () => updateReqTool.execute({ requirement_key_or_id: "#60002", title: "x" }),
      /已取消/,
    );
    await assert.rejects(
      () => updateReqTool.execute({ requirement_key_or_id: "#60003", title: "x" }),
      /已归档版本 V1\.9\.10/,
    );
    await assert.rejects(
      () => updateReqTool.execute({ requirement_key_or_id: "#60001", key: "#69999" }),
      /只有临时编号可以补录/,
    );
    await assert.rejects(
      () => updateReqTool.execute({ requirement_key_or_id: "#60001", title: "正式编号需求" }),
      /未检测到任何变更/,
    );

    // 补录正式编号 + 修改标题 + 追加验收项（需求不包含仓库映射）
    const reqProposal = await updateReqTool.execute({
      requirement_key_or_id: "D-001",
      key: "60088",
      title: "预包装商品全链路校验",
      add_acceptance_items: ["支持导出明细"],
    });
    assert.equal(reqProposal.proposal?.intent, "update_requirement");
    assert.equal(reqProposal.proposal?.payload.key, "#60088");
    assert.equal("repositories" in (reqProposal.proposal?.payload ?? {}), false);
    assert.ok((reqProposal.proposal?.preview.changes as unknown[]).length >= 3);

    cards.set("card-upd-req", {
      id: "card-upd-req",
      session_id: "s-1",
      message_id: "m-1",
      intent: "update_requirement",
      title: reqProposal.proposal!.title,
      status: "pending",
      payload: reqProposal.proposal!.payload,
      preview: reqProposal.proposal!.preview,
      result: {},
      error_message: "",
    });
    const reqExec = await app.inject({
      method: "POST",
      url: "/local/agent/actions/card-upd-req/execute",
      payload: {},
    });
    assert.equal(reqExec.statusCode, 200);
    const reqDone = JSON.parse(reqExec.body) as { status: string; result: { href: string } };
    assert.equal(reqDone.status, "succeeded");
    assert.equal(reqDone.result.href, "/requirements/req-draft");
    assert.equal(patchCalls[0]?.url, "/api/requirements/req-draft");
    assert.equal(patchCalls[0]?.body.key, "#60088");
    assert.equal("repositories" in (patchCalls[0]?.body ?? {}), false);
    assert.deepEqual(acceptanceCalls, ["支持导出明细"]);

    // 更新仓库：校验远程地址、生成 diff 并 PATCH
    await assert.rejects(
      () =>
        updateRepoTool.execute({
          repository_alias_or_id: "orders-ms",
          remote_url: "https://user:secret@host/orders.git",
        }),
      /密码或令牌/,
    );
    await assert.rejects(
      () =>
        updateRepoTool.execute({
          repository_alias_or_id: "orders-ms",
          commit_compare_branch: "production",
        }),
      /未检测到任何变更/,
    );
    const repoProposal = await updateRepoTool.execute({
      repository_alias_or_id: "orders-ms",
      commit_compare_branch: "main",
      subpath: "apps/service",
      review_enabled: false,
      ai_summary_enabled: true,
    });
    assert.equal(repoProposal.proposal?.intent, "update_repository");
    assert.equal((repoProposal.proposal?.preview.changes as unknown[]).length, 4);

    cards.set("card-upd-repo", {
      id: "card-upd-repo",
      session_id: "s-1",
      message_id: "m-2",
      intent: "update_repository",
      title: repoProposal.proposal!.title,
      status: "pending",
      payload: repoProposal.proposal!.payload,
      preview: repoProposal.proposal!.preview,
      result: {},
      error_message: "",
    });
    const repoExec = await app.inject({
      method: "POST",
      url: "/local/agent/actions/card-upd-repo/execute",
      payload: {},
    });
    assert.equal(repoExec.statusCode, 200);
    const repoDone = JSON.parse(repoExec.body) as { status: string; result: { href: string } };
    assert.equal(repoDone.status, "succeeded");
    assert.equal(repoDone.result.href, "/repositories/repo-1");
    assert.equal(patchCalls[1]?.url, "/api/repositories/repo-1");
    assert.equal(patchCalls[1]?.body.commit_compare_branch, "main");
    assert.equal(patchCalls[1]?.body.review_enabled, false);
    assert.equal(patchCalls[1]?.body.ai_summary_enabled, true);
  } finally {
    await app.close();
    await backend.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("propose_update_workspace 支持本机同步失败降级 partial_failed 与单点重试同步本机", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-agent-upd-ws-root-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-agent-upd-ws-home-"));
  const wsDir = path.join(root, "cw-demo-edit");
  const repoDir = path.join(wsDir, "orders-ms");
  const wsFile = path.join(wsDir, "demo-edit.code-workspace");
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["-C", repoDir, "init", "-b", "main"], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "Tester"]);
  fs.writeFileSync(path.join(repoDir, "README.md"), "hello\n");
  execFileSync("git", ["-C", repoDir, "add", "."], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "branch", "feat/v2"], { stdio: "ignore" });
  // 制造未提交改动，首次 apply 切分支应拦截失败
  fs.writeFileSync(path.join(repoDir, "README.md"), "dirty\n");
  fs.writeFileSync(
    wsFile,
    JSON.stringify({
      folders: [{ name: "orders-ms", path: "orders-ms" }],
      settings: {
        "codeWorkspace.name": "demo-edit",
        "codeWorkspace.description": "原说明",
        "codeWorkspace.repos": [{ alias: "orders-ms", branch: "main", from_mode: "checkout" }],
      },
    }),
  );

  writeState(
    {
      root,
      git: "git",
      tools: {},
      repositoryPaths: { "repo-1": repoDir },
      mounts: {
        "ws-local": { directory: wsDir, workspaceFile: wsFile },
      },
    },
    home,
  );

  const cards = new Map<string, Record<string, unknown>>();
  let wsPatchCount = 0;
  let currentWorkspace = {
    id: "ws-local",
    slug: "demo-edit",
    description: "原说明",
    kind: "local",
    requirement_id: null as string | null,
    archived_at: null as string | null,
    repositories: [
      {
        repository_id: "repo-1",
        branch: "main",
        from_ref: "main",
        mode: "checkout",
        subpath: "",
      },
    ],
  };

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url === "/api/workspaces/ws-local") {
      return json(200, currentWorkspace);
    }
    if (req.method === "GET" && url.startsWith("/api/workspaces")) {
      return json(200, { items: [currentWorkspace], total: 1, page: 1, page_size: 100 });
    }
    if (req.method === "GET" && url === "/api/repositories/repo-1") {
      return json(200, {
        id: "repo-1",
        alias: "orders-ms",
        remote_url: "git@host:team/orders.git",
        subpath: "",
        commit_compare_branch: "main",
      });
    }
    if (req.method === "GET" && url.startsWith("/api/repositories")) {
      return json(200, {
        items: [
          {
            id: "repo-1",
            alias: "orders-ms",
            remote_url: "git@host:team/orders.git",
            subpath: "",
            commit_compare_branch: "main",
          },
        ],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "PATCH" && url === "/api/workspaces/ws-local") {
      wsPatchCount += 1;
      const patch = JSON.parse(body) as Partial<typeof currentWorkspace>;
      currentWorkspace = { ...currentWorkspace, ...patch };
      return json(200, currentWorkspace);
    }
    if (req.method === "GET" && url.startsWith("/api/chats/actions/")) {
      const id = url.split("/").pop() || "";
      const row = cards.get(id);
      return row ? json(200, row) : json(404, { message: "not found" });
    }
    if (req.method === "PATCH" && url.startsWith("/api/chats/actions/")) {
      const id = url.split("/").pop() || "";
      const merged = { ...(cards.get(id) || {}), ...(JSON.parse(body) as Record<string, unknown>) };
      cards.set(id, merged);
      return json(200, merged);
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  const app = await buildClient({ apiOrigin: backend.origin, home });
  const tools = createChatAgentTools(backend.origin, () => ({
    root,
    git: "git",
    tools: {},
    repositoryPaths: { "repo-1": repoDir },
    mounts: { "ws-local": { directory: wsDir, workspaceFile: wsFile } },
  }));
  const updateWsTool = tools.find((tool) => tool.name === "propose_update_workspace");
  assert.ok(updateWsTool, "propose_update_workspace tool must be registered");

  try {
    const proposed = await updateWsTool.execute({
      workspace_slug_or_id: "demo-edit",
      description: "切换至 feat/v2 分支",
      update_repositories: [{ alias: "orders-ms", branch: "feat/v2", branch_action: "existing" }],
    });
    assert.equal(proposed.proposal?.intent, "update_workspace");
    assert.equal(proposed.proposal?.payload.sync_local, true);
    assert.equal(proposed.proposal?.preview.mounted_here, true);

    cards.set("card-upd-ws", {
      id: "card-upd-ws",
      session_id: "s-1",
      message_id: "m-1",
      intent: "update_workspace",
      title: proposed.proposal!.title,
      status: "pending",
      payload: proposed.proposal!.payload,
      preview: proposed.proposal!.preview,
      result: {},
      error_message: "",
    });

    // 1. 首次执行：后端 PATCH 成功，但本机因未提交改动被保护拦截 → partial_failed
    const first = await app.inject({
      method: "POST",
      url: "/local/agent/actions/card-upd-ws/execute",
      payload: {},
    });
    assert.equal(first.statusCode, 200);
    const partial = JSON.parse(first.body) as {
      status: string;
      error_message: string;
      result: { definition_updated: boolean; local_applied: boolean };
    };
    assert.equal(partial.status, "partial_failed");
    assert.equal(partial.result.definition_updated, true);
    assert.equal(partial.result.local_applied, false);
    assert.match(partial.error_message, /未提交改动/);
    assert.equal(wsPatchCount, 1);

    // 2. 清理本地未提交改动后单点重试同步本机（不重复 PATCH 后端）
    execFileSync("git", ["-C", repoDir, "checkout", "--", "README.md"], { stdio: "ignore" });
    const retry = await app.inject({
      method: "POST",
      url: "/local/agent/actions/card-upd-ws/execute",
      payload: { retryApply: true },
    });
    assert.equal(retry.statusCode, 200);
    const done = JSON.parse(retry.body) as {
      status: string;
      result: { local_applied: boolean; href: string };
    };
    assert.equal(done.status, "succeeded");
    assert.equal(done.result.local_applied, true);
    assert.equal(done.result.href, "/workspaces/ws-local");
    assert.equal(wsPatchCount, 1);
    const branchNow = execFileSync("git", ["-C", repoDir, "branch", "--show-current"], {
      encoding: "utf8",
    }).trim();
    assert.equal(branchNow, "feat/v2");
  } finally {
    await app.close();
    await backend.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("propose_update_release 支持合并预览预警、需求先 PUT 后 PATCH 顺序及 409 并发自动刷新", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-agent-upd-rel-"));
  const cards = new Map<string, Record<string, unknown>>();
  const callOrder: string[] = [];
  let patchAttempts = 0;

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url.startsWith("/api/releases/rel-1/plan-preview")) {
      const parsedUrl = new URL(url, "http://127.0.0.1");
      const nextDate = parsedUrl.searchParams.get("release_date");
      if (nextDate === "2026-12-24") {
        return json(200, {
          summary: "将把本版本 1 个需求并入 2026-12-24 · V1.9.26，并删除 V1.9.25",
          token: patchAttempts === 0 ? "stale-rel-token" : "fresh-rel-token",
          merged: true,
          name: "V1.9.26",
          changes: [],
        });
      }
      return json(200, {
        summary: "将更新版本说明",
        token: "notes-token",
        merged: false,
        name: "V1.9.25",
        changes: [],
      });
    }
    if (req.method === "GET" && url.startsWith("/api/releases")) {
      return json(200, {
        items: [
          {
            id: "rel-1",
            name: "V1.9.25",
            release_date: "2026-12-17",
            notes_md: "原说明",
            published_at: null,
            archived_at: null,
            requirement_ids: ["req-1"],
          },
          {
            id: "rel-pub",
            name: "V1.9.20",
            release_date: "2026-11-20",
            notes_md: "",
            published_at: "2026-11-20T08:00:00Z",
            archived_at: null,
            requirement_ids: [],
          },
        ],
        total: 2,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && url.startsWith("/api/requirements")) {
      return json(200, {
        items: [
          { id: "req-1", key: "#71001", title: "需求一", cancelled_at: null },
          { id: "req-2", key: "#71002", title: "需求二", cancelled_at: null },
        ],
        total: 2,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "PUT" && url === "/api/releases/rel-1/requirements") {
      callOrder.push("PUT /requirements");
      return json(200, { id: "rel-1", name: "V1.9.25", requirement_ids: ["req-1", "req-2"] });
    }
    if (req.method === "PUT" && url === "/api/releases/rel-pub/requirements") {
      callOrder.push("PUT /rel-pub/requirements");
      return json(200, { id: "rel-pub", name: "V1.9.20", requirement_ids: ["req-2"] });
    }
    if (req.method === "PATCH" && url === "/api/releases/rel-1") {
      callOrder.push("PATCH /release");
      patchAttempts += 1;
      const parsed = JSON.parse(body) as { token?: string };
      if (parsed.token === "stale-rel-token") {
        return json(409, { code: "PLAN_TOKEN_MISMATCH", message: "发布计划已变化，请重新预览" });
      }
      return json(200, { id: "rel-merged", name: "V1.9.26", release_date: "2026-12-24" });
    }
    if (req.method === "GET" && url.startsWith("/api/chats/actions/")) {
      const id = url.split("/").pop() || "";
      const row = cards.get(id);
      return row ? json(200, row) : json(404, { message: "not found" });
    }
    if (req.method === "PATCH" && url.startsWith("/api/chats/actions/")) {
      const id = url.split("/").pop() || "";
      const merged = { ...(cards.get(id) || {}), ...(JSON.parse(body) as Record<string, unknown>) };
      cards.set(id, merged);
      return json(200, merged);
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  const tools = createChatAgentTools(backend.origin, () => ({
    root: home,
    git: "git",
    tools: {},
    repositoryPaths: {},
    mounts: {},
  }));
  const updateRelTool = tools.find((tool) => tool.name === "propose_update_release");
  assert.ok(updateRelTool, "propose_update_release tool must be registered");

  const app = await buildClient({ apiOrigin: backend.origin, home });
  try {
    await assert.rejects(
      () => updateRelTool.execute({ release_name_or_date_or_id: "V1.9.20", notes_md: "改说明" }),
      /仅允许调整关联需求/,
    );

    // 已发布未归档批次支持仅调整关联需求（不调用 PATCH 修改日期或说明）
    const pubReqProposal = await updateRelTool.execute({
      release_name_or_date_or_id: "V1.9.20",
      add_requirements: ["#71002"],
    });
    assert.equal(pubReqProposal.proposal?.intent, "update_release");
    assert.equal(pubReqProposal.proposal?.payload.published_requirements_only, true);
    cards.set("card-upd-rel-pub", {
      id: "card-upd-rel-pub",
      session_id: "s-1",
      message_id: "m-0",
      intent: "update_release",
      title: pubReqProposal.proposal!.title,
      status: "pending",
      payload: pubReqProposal.proposal!.payload,
      preview: pubReqProposal.proposal!.preview,
      result: {},
      error_message: "",
    });
    const pubExec = await app.inject({
      method: "POST",
      url: "/local/agent/actions/card-upd-rel-pub/execute",
      payload: {},
    });
    assert.equal(pubExec.statusCode, 200);
    assert.equal(JSON.parse(pubExec.body).status, "succeeded");
    assert.deepEqual(callOrder, ["PUT /rel-pub/requirements"]);
    callOrder.length = 0;

    const proposed = await updateRelTool.execute({
      release_name_or_date_or_id: "V1.9.25",
      release_date: "2026-12-24",
      notes_md: "合并到双旦大版本",
      add_requirements: ["#71002"],
    });
    assert.equal(proposed.proposal?.intent, "update_release");
    assert.equal(proposed.proposal?.preview.merged, true);
    assert.deepEqual(proposed.proposal?.payload.requirement_ids, ["req-1", "req-2"]);

    cards.set("card-upd-rel", {
      id: "card-upd-rel",
      session_id: "s-1",
      message_id: "m-1",
      intent: "update_release",
      title: proposed.proposal!.title,
      status: "pending",
      payload: proposed.proposal!.payload,
      preview: proposed.proposal!.preview,
      result: {},
      error_message: "",
    });

    // 首次执行：先 PUT requirements 再 PATCH release；PATCH 遇到 409 后自动刷新 token 回到 pending
    const first = await app.inject({
      method: "POST",
      url: "/local/agent/actions/card-upd-rel/execute",
      payload: {},
    });
    assert.equal(first.statusCode, 200);
    const refreshed = JSON.parse(first.body) as {
      status: string;
      payload: { token: string };
      error_message: string;
    };
    assert.equal(refreshed.status, "pending");
    assert.equal(refreshed.payload.token, "fresh-rel-token");
    assert.match(refreshed.error_message, /刷新最新/);
    assert.deepEqual(callOrder, ["PUT /requirements", "PATCH /release"]);

    // 二次确认后成功合并并跳转到合并后的目标版本
    const second = await app.inject({
      method: "POST",
      url: "/local/agent/actions/card-upd-rel/execute",
      payload: {},
    });
    assert.equal(second.statusCode, 200);
    const done = JSON.parse(second.body) as { status: string; result: { href: string } };
    assert.equal(done.status, "succeeded");
    assert.equal(done.result.href, "/versions/rel-merged");
  } finally {
    await app.close();
    await backend.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("propose_task_plan 串联创建需求与生成本地 Workspace（含真实 git worktree 挂载）、支持参数联动与单点重试", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-task-plan-root-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-task-plan-home-"));
  const sourceRepoDir = path.join(root, "sources", "ms-price");
  fs.mkdirSync(sourceRepoDir, { recursive: true });
  execFileSync("git", ["-C", sourceRepoDir, "init", "-b", "production"], { stdio: "ignore" });
  execFileSync("git", ["-C", sourceRepoDir, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", sourceRepoDir, "config", "user.name", "Tester"]);
  fs.writeFileSync(path.join(sourceRepoDir, "README.md"), "price repo\n");
  execFileSync("git", ["-C", sourceRepoDir, "add", "."], { stdio: "ignore" });
  execFileSync("git", ["-C", sourceRepoDir, "commit", "-m", "init"], { stdio: "ignore" });

  // 初始时不配置 root，模拟第 1 次执行时 Step 2 挂载失败进入 partial_failed
  writeState(
    {
      root: "",
      git: "git",
      tools: {},
      repositoryPaths: { "repo-price": sourceRepoDir },
      mounts: {},
    },
    home,
  );

  const cards = new Map<string, Record<string, unknown>>();
  const createdRequirements: Array<Record<string, unknown>> = [];
  const createdWorkspaces: Array<Record<string, unknown>> = [];
  const workspacesById = new Map<string, Record<string, unknown>>();

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url === "/api/requirements/next-draft-key") {
      return json(200, { key: "D-022" });
    }
    if (req.method === "GET" && url.startsWith("/api/repositories/repo-price")) {
      return json(200, {
        id: "repo-price",
        alias: "ms-price",
        remote_url: "git@host:team/ms-price.git",
        subpath: "",
        commit_compare_branch: "production",
      });
    }
    if (req.method === "GET" && url.startsWith("/api/repositories")) {
      return json(200, {
        items: [
          {
            id: "repo-price",
            alias: "ms-price",
            remote_url: "git@host:team/ms-price.git",
            subpath: "",
            commit_compare_branch: "production",
          },
        ],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "POST" && url === "/api/requirements") {
      const parsed = JSON.parse(body) as { key: string; title: string; repositories?: unknown[] };
      const id = `req-${createdRequirements.length + 1}`;
      const record = {
        id,
        key: parsed.key,
        title: parsed.title,
        repositories: parsed.repositories,
      };
      createdRequirements.push(record);
      return json(201, record);
    }
    if (req.method === "POST" && url === "/api/workspaces") {
      const parsed = JSON.parse(body) as {
        slug: string;
        description: string;
        kind: string;
        requirement_id?: string;
        repositories?: unknown[];
      };
      const id = `ws-${createdWorkspaces.length + 1}`;
      const record = { id, ...parsed };
      createdWorkspaces.push(record);
      workspacesById.set(id, record);
      return json(201, record);
    }
    if (req.method === "GET" && url.startsWith("/api/workspaces/ws-")) {
      const id = url.split("/").pop() || "";
      const ws = workspacesById.get(id);
      return ws ? json(200, ws) : json(404, { message: "not found" });
    }
    if (req.method === "POST" && url.endsWith("/mount-receipts")) {
      return json(201, { id: "rcpt-1", state: "ready" });
    }
    if (req.method === "GET" && url.startsWith("/api/chats/actions/")) {
      const id = url.split("/").pop() || "";
      const row = cards.get(id);
      return row ? json(200, row) : json(404, { message: "not found" });
    }
    if (req.method === "PATCH" && url.startsWith("/api/chats/actions/")) {
      const id = url.split("/").pop() || "";
      const merged = { ...(cards.get(id) || {}), ...(JSON.parse(body) as Record<string, unknown>) };
      cards.set(id, merged);
      return json(200, merged);
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  const tools = createChatAgentTools(backend.origin, () => ({
    root,
    git: "git",
    tools: {},
    repositoryPaths: { "repo-price": sourceRepoDir },
    mounts: {},
  }));
  const planTool = tools.find((tool) => tool.name === "propose_task_plan");
  assert.ok(planTool, "propose_task_plan tool must be registered");

  const app = await buildClient({ apiOrigin: backend.origin, home });
  try {
    // 1. 单步输入自动退化为普通轻量单卡（A1）
    const singleDegraded = await planTool.execute({
      tasks: [{ intent: "create_requirement", params: { title: "单步需求" } }],
    });
    assert.equal(singleDegraded.proposal?.intent, "create_requirement");

    // 2. 多步输入生成 task_plan：Step 1 创建需求 + Step 2 生成本地 Workspace 并挂载
    const planned = await planTool.execute({
      tasks: [
        {
          id: "t1",
          intent: "create_requirement",
          params: {
            title: "零售限价策略调整",
          },
        },
        {
          id: "t2",
          intent: "create_workspace",
          params: {
            requirement_key_or_id: "$task:t1",
            kind: "local",
            repositories: [
              {
                alias: "ms-price",
                branch: "tzj_prod_retail_limit_strategy_1210",
                mode: "worktree",
              },
            ],
          },
        },
      ],
    });
    assert.equal(planned.proposal?.intent, "task_plan");
    const planTasks = planned.proposal?.payload.tasks as Array<Record<string, unknown>>;
    assert.equal(planTasks.length, 2);
    assert.deepEqual(planTasks[1].depends_on, ["t1"]);
    assert.equal(
      (planTasks[1].payload as { requirement_ref?: string }).requirement_ref,
      "$task:t1",
    );

    cards.set("card-plan-1", {
      id: "card-plan-1",
      session_id: "s-1",
      message_id: "m-1",
      intent: "task_plan",
      title: planned.proposal!.title,
      status: "pending",
      payload: planned.proposal!.payload,
      preview: planned.proposal!.preview,
      result: {},
      error_message: "",
    });

    // 3. 用户修改 Step 1 编号和 Step 2 分支后一键执行：Step 1 编号自动传递给 Step 2，但因本机未配置 root，Step 2 落到 partial_failed
    const editedTasks = structuredClone(planTasks) as Array<{
      id: string;
      payload: Record<string, unknown>;
    }>;
    editedTasks[0].payload.key = "#35100";
    (editedTasks[1].payload.repositories as Array<{ branch: string }>)[0].branch =
      "feat/retail-limit-v2";

    const firstExec = await app.inject({
      method: "POST",
      url: "/local/agent/actions/card-plan-1/execute",
      payload: { payload: { tasks: editedTasks } },
    });
    assert.equal(firstExec.statusCode, 200);
    const partialCard = JSON.parse(firstExec.body) as {
      status: string;
      payload: {
        tasks: Array<{
          id: string;
          status: string;
          result: Record<string, unknown>;
          error_message: string;
        }>;
      };
    };
    assert.equal(partialCard.status, "partial_failed");
    assert.equal(partialCard.payload.tasks[0].status, "succeeded");
    assert.equal(partialCard.payload.tasks[1].status, "partial_failed");
    assert.match(partialCard.payload.tasks[1].error_message, /选择工作目录/);
    assert.equal(createdRequirements.length, 1);
    assert.equal(createdRequirements[0].key, "#35100");
    assert.equal(createdWorkspaces.length, 1);
    assert.equal(createdWorkspaces[0].requirement_id, "req-1");
    assert.equal(createdWorkspaces[0].slug, "requirement-35100");
    assert.equal(
      (createdWorkspaces[0].repositories as Array<{ branch: string }>)[0].branch,
      "feat/retail-limit-v2",
    );

    // 4. 配好本机工作目录后单点重试：Step 1 不重复创建需求，Step 2 不重复创建 Workspace，直接真实挂载 git worktree！
    writeState(
      {
        root,
        git: "git",
        tools: {},
        repositoryPaths: { "repo-price": sourceRepoDir },
        mounts: {},
      },
      home,
    );
    const retryExec = await app.inject({
      method: "POST",
      url: "/local/agent/actions/card-plan-1/execute",
      payload: { retryTaskId: "t2" },
    });
    assert.equal(retryExec.statusCode, 200);
    const succeededCard = JSON.parse(retryExec.body) as {
      status: string;
      payload: { tasks: Array<{ status: string; result: Record<string, unknown> }> };
      result: { completed_count: number; total_count: number; links: Array<{ href: string }> };
    };
    assert.equal(succeededCard.status, "succeeded");
    assert.equal(succeededCard.result.completed_count, 2);
    assert.equal(succeededCard.result.total_count, 2);
    assert.equal(succeededCard.result.links.length, 2);
    assert.equal(createdRequirements.length, 1, "重试不得重复创建需求");
    assert.equal(createdWorkspaces.length, 1, "重试不得重复创建 Workspace 定义");

    const mountedDir = String(succeededCard.payload.tasks[1].result.path || "");
    assert.ok(mountedDir && fs.existsSync(mountedDir), "本机 Workspace 目录必须真实存在");
    const worktreeRepoDir = path.join(mountedDir, "ms-price");
    assert.ok(fs.existsSync(worktreeRepoDir), "ms-price 仓库 worktree 目录必须真实挂载");
    const checkedOutBranch = execFileSync(
      "git",
      ["-C", worktreeRepoDir, "branch", "--show-current"],
      {
        encoding: "utf8",
      },
    ).trim();
    assert.equal(checkedOutBranch, "feat/retail-limit-v2");
  } finally {
    await app.close();
    await backend.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("propose_task_plan 创建需求后排期自动暂停拉取实时版本号预览，且多轮对话历史注入操作卡片结果", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-task-plan-sched-"));
  const cards = new Map<string, Record<string, unknown>>();
  const createdReqs: Array<{ id: string; key: string; title: string }> = [];
  let scheduleCalls = 0;
  let capturedHistoryContent = "";

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url === "/api/requirements/next-draft-key") {
      return json(200, { key: "D-030" });
    }
    if (req.method === "GET" && url.startsWith("/api/requirements?")) {
      return json(200, { items: createdReqs, total: createdReqs.length, page: 1, page_size: 100 });
    }
    if (req.method === "POST" && url === "/api/requirements") {
      const parsed = JSON.parse(body) as { key: string; title: string };
      const created = { id: "req-30", key: parsed.key, title: parsed.title };
      createdReqs.push(created);
      return json(201, created);
    }
    if (req.method === "GET" && url.startsWith("/api/requirements/req-30/schedule-preview")) {
      return json(200, {
        summary: "将加入 2026-12-20 · V1.9.27",
        token: "live-preview-token",
        changes: [{ release_date: "2026-12-20", from_name: null, to_name: "V1.9.27" }],
      });
    }
    if (req.method === "POST" && url === "/api/requirements/req-30/schedule") {
      scheduleCalls += 1;
      const parsed = JSON.parse(body) as { token: string };
      assert.equal(parsed.token, "live-preview-token");
      return json(200, { id: "rel-27", name: "V1.9.27" });
    }
    if (req.method === "GET" && url.startsWith("/api/chats/actions/")) {
      const id = url.split("/").pop() || "";
      const row = cards.get(id);
      return row ? json(200, row) : json(404, { message: "not found" });
    }
    if (req.method === "PATCH" && url.startsWith("/api/chats/actions/")) {
      const id = url.split("/").pop() || "";
      const merged = { ...(cards.get(id) || {}), ...(JSON.parse(body) as Record<string, unknown>) };
      cards.set(id, merged);
      return json(200, merged);
    }
    if (req.method === "GET" && url === "/api/chats/s-hist") {
      return json(200, {
        id: "s-hist",
        title: "多轮历史测试",
        messages: [
          { id: "m-1", role: "user", content_md: "创建需求 D-030 并排期到 2026-12-20" },
          {
            id: "m-2",
            role: "assistant",
            content_md: "已生成任务计划。",
            action_cards: [cards.get("card-plan-sched")],
          },
        ],
      });
    }
    if (req.method === "POST" && url === "/api/chats/s-hist/messages") {
      return json(201, { id: "m-next", ...(JSON.parse(body) as Record<string, unknown>) });
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  const llm = await startHttpServer((_req, body, res) => {
    const parsed = JSON.parse(body) as { messages: Array<{ role: string; content?: string }> };
    const assistantHist = parsed.messages.find((m) => m.role === "assistant");
    capturedHistoryContent = String(assistantHist?.content || "");
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    res.write(
      `data: ${JSON.stringify({ choices: [{ delta: { content: "收到，已看到执行结果。" } }] })}\n\n`,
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
      ai: { baseUrl: llm.origin, model: "glm-5.3-flash", apiKey: "sk-test" },
    },
    home,
  );

  const tools = createChatAgentTools(backend.origin, () => ({
    root: home,
    git: "git",
    tools: {},
    repositoryPaths: {},
    mounts: {},
  }));
  const planTool = tools.find((tool) => tool.name === "propose_task_plan")!;
  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });

  try {
    const planned = await planTool.execute({
      tasks: [
        { id: "t1", intent: "create_requirement", params: { title: "库存对账增强" } },
        {
          id: "t2",
          intent: "schedule_requirement",
          params: { requirement_key_or_id: "$task:t1", release_date: "2026-12-20" },
        },
      ],
    });
    assert.equal(planned.proposal?.intent, "task_plan");

    cards.set("card-plan-sched", {
      id: "card-plan-sched",
      session_id: "s-hist",
      message_id: "m-2",
      intent: "task_plan",
      title: planned.proposal!.title,
      status: "pending",
      payload: planned.proposal!.payload,
      preview: planned.proposal!.preview,
      result: {},
      error_message: "",
    });

    // 1. 首次执行：创建需求成功后，在排期步骤自动拉取实时预览并暂停为 waiting_confirm
    const first = await app.inject({
      method: "POST",
      url: "/local/agent/actions/card-plan-sched/execute",
      payload: {},
    });
    assert.equal(first.statusCode, 200);
    const paused = JSON.parse(first.body) as {
      status: string;
      result: { paused_task_id?: string };
      payload: {
        tasks: Array<{
          status: string;
          payload: { token?: string };
          preview: { summary?: string };
        }>;
      };
    };
    assert.equal(paused.status, "pending");
    assert.equal(paused.result.paused_task_id, "t2");
    assert.equal(paused.payload.tasks[0].status, "succeeded");
    assert.equal(paused.payload.tasks[1].status, "waiting_confirm");
    assert.equal(paused.payload.tasks[1].payload.token, "live-preview-token");
    assert.match(paused.payload.tasks[1].preview.summary || "", /V1\.9\.27/);
    assert.equal(scheduleCalls, 0);

    // 2. 用户确认排期预览后继续执行
    const second = await app.inject({
      method: "POST",
      url: "/local/agent/actions/card-plan-sched/execute",
      payload: { confirmedTaskId: "t2" },
    });
    assert.equal(second.statusCode, 200);
    const done = JSON.parse(second.body) as { status: string; result: { completed_count: number } };
    assert.equal(done.status, "succeeded");
    assert.equal(done.result.completed_count, 2);
    assert.equal(scheduleCalls, 1);

    // 3. 下一轮对话请求 LLM 时，历史消息应注入 task_plan 执行状态与真实 ID
    const turnRes = await fetch(`${address}/local/agent/sessions/s-hist/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "刚才的需求建好了吗？" }),
    });
    assert.equal(turnRes.status, 200);
    await turnRes.text();
    assert.match(capturedHistoryContent, /\[历史操作卡片状态\]/);
    assert.match(capturedHistoryContent, /task_plan/);
    assert.match(capturedHistoryContent, /req-30/);
    assert.match(capturedHistoryContent, /V1\.9\.27/);
  } finally {
    await app.close();
    await backend.close();
    await llm.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("propose_upsert_mcp_server 生成脱敏预览并在确认后持久化到本机客户端", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-agent-mcp-upsert-"));
  const cards = new Map<string, Record<string, unknown>>();
  const backend = await startHttpServer((req, body, res) => {
    const match = req.url?.match(/^\/api\/chats\/actions\/([^?]+)/);
    if (match && req.method === "GET") {
      const card = cards.get(match[1]);
      if (!card) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "not found" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(card));
      return;
    }
    if (match && req.method === "PATCH") {
      const patch = JSON.parse(body || "{}") as Record<string, unknown>;
      const updated = { ...(cards.get(match[1]) ?? {}), ...patch };
      cards.set(match[1], updated);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(updated));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ message: "not found" }));
  });
  const app = await buildClient({ home, apiOrigin: backend.origin });
  try {
    const tools = createChatAgentTools(backend.origin, () => readState(home), { home });
    const proposeMcp = tools.find((item) => item.name === "propose_upsert_mcp_server");
    assert.ok(proposeMcp, "应注册 propose_upsert_mcp_server 工具");

    const proposed = await proposeMcp.execute({
      id: "erp-mysql-staging",
      command: "uvx",
      args: ["--with", "mcp<2", "--from", "mysql-mcp-server", "mysql_mcp_server"],
      env: {
        MYSQL_HOST: "192.0.2.10",
        MYSQL_PASSWORD: "super-secret-password",
      },
      enabled: false,
    });
    assert.ok(proposed.proposal);
    assert.equal(proposed.proposal.intent, "upsert_mcp_server");
    const maskedEnv = proposed.proposal.preview.masked_env as Record<string, string>;
    assert.equal(maskedEnv.MYSQL_HOST, "192.0.2.10");
    assert.equal(maskedEnv.MYSQL_PASSWORD, "••••••••");

    cards.set("card-mcp-1", {
      id: "card-mcp-1",
      session_id: "sess-mcp",
      message_id: "msg-mcp",
      intent: proposed.proposal.intent,
      title: proposed.proposal.title,
      status: "pending",
      payload: proposed.proposal.payload,
      preview: proposed.proposal.preview,
      result: {},
      error_message: "",
    });

    const execRes = await app.inject({
      method: "POST",
      url: "/local/agent/actions/card-mcp-1/execute",
      payload: {},
    });
    assert.equal(execRes.statusCode, 200);
    const done = JSON.parse(execRes.body) as {
      status: string;
      result: { server?: { id: string; env?: Record<string, string> }; href?: string };
    };
    assert.equal(done.status, "succeeded");
    assert.equal(done.result.href, "/settings");
    assert.equal(done.result.server?.id, "erp-mysql-staging");
    assert.notEqual(done.result.server?.env?.MYSQL_PASSWORD, "super-secret-password");

    const persisted = readState(home).mcpServers ?? [];
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].id, "erp-mysql-staging");
    assert.equal(persisted[0].env?.MYSQL_PASSWORD, "super-secret-password");
  } finally {
    await app.close();
    await backend.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("前后端 ActionIntent 联合类型与后端 Pydantic Literal 保持 100% 一致", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const backendSchemas = fs.readFileSync(
    path.join(root, "backend/app/modules/chats/schemas.py"),
    "utf8",
  );
  const clientTypes = fs.readFileSync(
    path.join(root, "frontend/client/runtime/ai/chat-agent.ts"),
    "utf8",
  );
  const webTypes = fs.readFileSync(path.join(root, "frontend/src/api/chat.ts"), "utf8");

  const extractQuoted = (block: string) =>
    [...block.matchAll(/"([a-z0-9_]+)"/g)].map((match) => match[1]).sort();

  const backendBlock = backendSchemas.match(/ActionIntent\s*=\s*Literal\[([\s\S]*?)\]/)?.[1] || "";
  const clientBlock = clientTypes.match(/export type ChatActionIntent\s*=([\s\S]*?);/)?.[1] || "";
  const webBlock = webTypes.match(/export type SingleActionIntent\s*=([\s\S]*?);/)?.[1] || "";

  const backendIntents = extractQuoted(backendBlock);
  const clientIntents = extractQuoted(clientBlock);
  const webIntents = [...extractQuoted(webBlock), "task_plan"].sort();

  assert.ok(backendIntents.length >= 18, "应解析出后端 ActionIntent 列表");
  assert.deepEqual(
    backendIntents,
    clientIntents,
    "后端 ActionIntent 必须与客户端 ChatActionIntent 完全一致",
  );
  assert.deepEqual(
    webIntents,
    clientIntents,
    "前端 SingleActionIntent + task_plan 必须与客户端一致",
  );
});

test("对话回存遇到后端 422 校验失败时，SSE 与透视台 run_end 均保留完整字段原因与原始响应体", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-agent-422-xray-"));
  const llm = await startHttpServer((_req, _body, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [
          { message: { role: "assistant", content: "测试回复正文" }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 20 },
      }),
    );
  });
  const backend = await startHttpServer((req, body, res) => {
    if (req.url === "/api/chats/s-422" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "s-422", title: "校验失败测试", messages: [] }));
      return;
    }
    if (req.url === "/api/chats/s-422/messages" && req.method === "POST") {
      const parsed = JSON.parse(body || "{}") as { role?: string; status?: string };
      if (parsed.role === "assistant" && parsed.status === "completed") {
        res.writeHead(422, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            code: "VALIDATION_ERROR",
            message: "请求参数无效",
            details: [
              {
                loc: ["body", "action_cards", 0, "intent"],
                msg: "Input should be 'call_mcp_tool'",
                input: "unknown_intent",
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: parsed.role === "user" ? "m-user" : "m-err",
          session_id: "s-422",
          seq: parsed.role === "user" ? 1 : 2,
          role: parsed.role,
          content_md: "",
          status: parsed.status || "completed",
          action_cards: [],
        }),
      );
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ items: [], total: 0, page: 1, page_size: 20 }));
  });
  writeState(
    {
      ...readState(home),
      ai: {
        baseUrl: llm.origin,
        apiKey: "test-key",
        model: "glm-test",
      },
    },
    home,
  );
  const app = await buildClient({ home, apiOrigin: backend.origin });
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  try {
    const turnRes = await fetch(`${address}/local/agent/sessions/s-422/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "触发回存 422" }),
    });
    assert.equal(turnRes.status, 200);
    const sse = await turnRes.text();
    assert.match(sse, /body\.action_cards\.0\.intent/);
    assert.match(sse, /unknown_intent/);

    const runsRes = await app.inject({ method: "GET", url: "/local/agent/runs?sessionId=s-422" });
    assert.equal(runsRes.statusCode, 200);
    const runs = (
      JSON.parse(runsRes.body) as {
        items: Array<{ runId: string; status: string; error?: string }>;
      }
    ).items;
    assert.equal(runs.length, 1);
    assert.equal(runs[0].status, "failed");
    assert.match(runs[0].error || "", /body\.action_cards\.0\.intent/);

    const detailRes = await app.inject({
      method: "GET",
      url: `/local/agent/runs/${runs[0].runId}`,
    });
    assert.equal(detailRes.statusCode, 200);
    const detail = JSON.parse(detailRes.body) as {
      events: Array<{
        kind: string;
        data: {
          errorDetail?: { stage?: string; httpStatus?: number; responseBody?: { code?: string } };
        };
      }>;
    };
    const endEvent = detail.events.find((ev) => ev.kind === "run_end");
    assert.ok(endEvent, "应记录 run_end 事件");
    assert.equal(endEvent.data.errorDetail?.stage, "persist_assistant_message");
    assert.equal(endEvent.data.errorDetail?.httpStatus, 422);
    assert.equal(endEvent.data.errorDetail?.responseBody?.code, "VALIDATION_ERROR");
  } finally {
    await app.close();
    await backend.close();
    await llm.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("两步任务计划（需求关联版本 + 版本归档）：支持多需求合批、部分失败后发送 resume 从断点继续，并实时刷新归档影响预览", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-task-plan-batch-archive-"));
  const cards = new Map<string, Record<string, unknown>>();
  let d40Calls = 0;
  let d41Calls = 0;
  let d41ShouldFail = true;
  let archiveCalls = 0;
  let llmCalls = 0;
  let releaseCreated = false;
  const linkedReqKeys: string[] = [];
  let tokenVersion = 1;

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url.startsWith("/api/requirements?")) {
      return json(200, {
        items: [
          { id: "req-40", key: "D-040", title: "特殊商品策略恢复" },
          { id: "req-41", key: "D-041", title: "渠道商品固定税率改造" },
        ],
        total: 2,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && url.startsWith("/api/releases?")) {
      return json(200, {
        items: releaseCreated
          ? [{ id: "rel-24", name: "2026-12-24", release_date: "2026-12-24", published_at: null }]
          : [],
        total: releaseCreated ? 1 : 0,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && url.startsWith("/api/requirements/req-40/schedule-preview")) {
      return json(200, {
        summary: "将排到 2026-12-24，并新建版本",
        token: `tok-v${tokenVersion}`,
        changes: [],
      });
    }
    if (req.method === "GET" && url.startsWith("/api/requirements/req-41/schedule-preview")) {
      return json(200, {
        summary: releaseCreated ? "将排到 2026-12-24" : "将排到 2026-12-24，并新建版本",
        token: `tok-v${tokenVersion}`,
        changes: [],
      });
    }
    if (req.method === "POST" && url === "/api/requirements/req-40/schedule") {
      d40Calls += 1;
      const parsed = JSON.parse(body) as { token?: string };
      if (parsed.token !== `tok-v${tokenVersion}`) {
        return json(409, { message: "发布计划已变化，请重新预览" });
      }
      releaseCreated = true;
      tokenVersion += 1;
      if (!linkedReqKeys.includes("D-040")) linkedReqKeys.push("D-040");
      return json(200, { id: "rel-24", name: "2026-12-24" });
    }
    if (req.method === "POST" && url === "/api/requirements/req-41/schedule") {
      d41Calls += 1;
      const parsed = JSON.parse(body) as { token?: string };
      if (parsed.token !== `tok-v${tokenVersion}`) {
        return json(409, { message: "发布计划已变化，请重新预览" });
      }
      if (d41ShouldFail) {
        return json(500, { message: "模拟下游短暂超时" });
      }
      tokenVersion += 1;
      if (!linkedReqKeys.includes("D-041")) linkedReqKeys.push("D-041");
      return json(200, { id: "rel-24", name: "2026-12-24" });
    }
    if (req.method === "GET" && url === "/api/releases/rel-24/archive-preview") {
      return json(200, {
        name: "2026-12-24",
        requirement_count: linkedReqKeys.length,
        workspace_count: 1,
        requirements: linkedReqKeys.map((key) => ({
          key,
          title: key === "D-040" ? "特殊商品策略恢复" : "渠道商品固定税率改造",
          workspace_slug: key === "D-041" ? "requirement-d-041" : "",
        })),
      });
    }
    if (req.method === "GET" && url === "/api/releases/rel-24/plan-preview?operation=publish") {
      return json(200, {
        summary: "确认发布并归档后，2026-12-24 将进入归档中心。",
        token: "pub-tok",
        changes: [],
      });
    }
    if (req.method === "POST" && url === "/api/releases/rel-24/archive") {
      archiveCalls += 1;
      return json(200, { id: "rel-24", name: "2026-12-24", archived_at: "2026-12-25T08:00:00Z" });
    }
    if (req.method === "GET" && url.startsWith("/api/chats/actions/")) {
      const id = url.split("/").pop() || "";
      const row = cards.get(id);
      return row ? json(200, row) : json(404, { message: "not found" });
    }
    if (req.method === "PATCH" && url.startsWith("/api/chats/actions/")) {
      const id = url.split("/").pop() || "";
      const merged = { ...(cards.get(id) || {}), ...(JSON.parse(body) as Record<string, unknown>) };
      cards.set(id, merged);
      return json(200, merged);
    }
    if (req.method === "GET" && url === "/api/chats/s-batch-archive") {
      return json(200, {
        id: "s-batch-archive",
        title: "2026-12-24版本排期",
        messages: [
          { id: "m-1", role: "user", content_md: "加到2026-12-24的版本中，之后再把2026-12-24归档" },
          {
            id: "m-2",
            role: "assistant",
            content_md: "已编排两步任务计划。",
            action_cards: [cards.get("card-batch-archive")],
          },
        ],
      });
    }
    if (req.method === "POST" && url === "/api/chats/s-batch-archive/messages") {
      return json(201, { id: `m-${Date.now()}`, ...(JSON.parse(body) as Record<string, unknown>) });
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  const llm = await startHttpServer((_req, _body, res) => {
    llmCalls += 1;
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "不应触发 LLM" } }] })}\n\n`);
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
      ai: { baseUrl: llm.origin, model: "glm-test", apiKey: "sk-test" },
    },
    home,
  );

  const tools = createChatAgentTools(backend.origin, () => ({
    root: home,
    git: "git",
    tools: {},
    repositoryPaths: {},
    mounts: {},
  }));
  const planTool = tools.find((tool) => tool.name === "propose_task_plan")!;
  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });

  try {
    // 1. 一次编排为 2 个业务 Task：t1 需求关联版本（批量 D-040、D-041） + t2 版本归档（$task:t1）
    const planned = await planTool.execute({
      tasks: [
        {
          id: "t1",
          intent: "schedule_requirement",
          params: {
            requirement_keys_or_ids: ["D-040", "D-041"],
            release_date: "2026-12-24",
          },
        },
        {
          id: "t2",
          intent: "archive_release",
          params: {
            release: "$task:t1",
          },
        },
      ],
    });
    assert.equal(planned.proposal?.intent, "task_plan");
    const plannedTasks = planned.proposal?.payload.tasks as Array<{
      id: string;
      intent: string;
      depends_on: string[];
      requires_confirm: boolean;
      payload: Record<string, unknown>;
      preview: Record<string, unknown>;
    }>;
    assert.equal(plannedTasks.length, 2);
    assert.equal(plannedTasks[0].intent, "schedule_requirement");
    assert.equal(plannedTasks[1].intent, "archive_release");
    assert.deepEqual(plannedTasks[1].depends_on, ["t1"]);
    assert.equal(plannedTasks[1].requires_confirm, true);
    assert.equal(plannedTasks[1].payload.release_ref, "$task:t1");
    assert.equal(plannedTasks[1].preview.deferred_preview, true);

    cards.set("card-batch-archive", {
      id: "card-batch-archive",
      session_id: "s-batch-archive",
      message_id: "m-2",
      intent: "task_plan",
      title: planned.proposal!.title,
      status: "pending",
      payload: planned.proposal!.payload,
      preview: planned.proposal!.preview,
      result: {},
      error_message: "",
    });

    // 2. 首次执行：D-040 成功建版，D-041 模拟失败 -> t1 进入 partial_failed（不回滚 D-040），t2 保持 pending
    const run1 = await app.inject({
      method: "POST",
      url: "/local/agent/actions/card-batch-archive/execute",
      payload: {},
    });
    assert.equal(run1.statusCode, 200);
    const partial = JSON.parse(run1.body) as {
      status: string;
      payload: {
        tasks: Array<{
          status: string;
          result: Record<string, unknown>;
          preview: Record<string, unknown>;
        }>;
      };
    };
    assert.equal(partial.status, "partial_failed");
    assert.equal(partial.payload.tasks[0].status, "partial_failed");
    assert.deepEqual(partial.payload.tasks[0].result.completed_requirement_ids, ["req-40"]);
    assert.deepEqual(partial.payload.tasks[0].result.remaining_requirement_ids, ["req-41"]);
    assert.equal(partial.payload.tasks[1].status, "pending");
    assert.equal(d40Calls, 1);
    assert.equal(d41Calls, 1);
    assert.equal(archiveCalls, 0);

    // 3. 故障恢复后，用户在对话中发送 "resume" -> 跳过已成功的 D-040、仅续跑 D-041，然后自动拉取 t2 最新归档影响预览并暂停确认
    d41ShouldFail = false;
    const resume1 = await fetch(`${address}/local/agent/sessions/s-batch-archive/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "resume" }),
    });
    assert.equal(resume1.status, 200);
    const resume1Sse = await resume1.text();
    assert.match(resume1Sse, /归档/);
    assert.equal(llmCalls, 0, "纯 resume 指令应直通任务续跑，不应消耗 LLM");
    assert.equal(d40Calls, 1, "已完成的 D-040 不得重复调用");
    assert.equal(d41Calls, 2, "仅续跑失败的 D-041");
    assert.equal(archiveCalls, 0, "未确认归档影响预览前不得直接归档");

    const afterResume1 = cards.get("card-batch-archive") as {
      status: string;
      payload: {
        tasks: Array<{
          status: string;
          payload: Record<string, unknown>;
          preview: Record<string, unknown>;
        }>;
      };
    };
    assert.equal(afterResume1.status, "pending");
    assert.equal(afterResume1.payload.tasks[0].status, "succeeded");
    assert.equal(afterResume1.payload.tasks[1].status, "waiting_confirm");
    assert.equal(afterResume1.payload.tasks[1].payload.release_id, "rel-24");
    assert.equal(afterResume1.payload.tasks[1].preview.requirement_count, 2);
    assert.equal(afterResume1.payload.tasks[1].preview.deferred_preview, false);

    // 4. 用户确认归档预览后再次发送 "继续" -> 确认执行 t2，完成整个两步计划
    const resume2 = await fetch(`${address}/local/agent/sessions/s-batch-archive/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "继续" }),
    });
    assert.equal(resume2.status, 200);
    await resume2.text();
    assert.equal(llmCalls, 0);
    assert.equal(archiveCalls, 1);

    const finalCard = cards.get("card-batch-archive") as {
      status: string;
      result: { completed_count?: number };
      payload: { tasks: Array<{ status: string }> };
    };
    assert.equal(finalCard.status, "succeeded");
    assert.equal(finalCard.result.completed_count, 2);
    assert.equal(finalCard.payload.tasks[1].status, "succeeded");
  } finally {
    await app.close();
    await backend.close();
    await llm.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
