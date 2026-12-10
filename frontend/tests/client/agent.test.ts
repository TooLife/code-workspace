import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createChatAgentTools } from "../../client/agent-tools.ts";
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
        return json(409, { code: "PLAN_CONFLICT", message: "预览已过期" });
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
    assert.equal(relResult.items[0].requirements.length, 3);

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
    assert.equal(metaBefore.rules.count, 5);
    assert.ok(metaBefore.rules.tokens > 100);
    assert.equal(metaBefore.skills.count, 4);
    assert.ok(metaBefore.skills.index_tokens > 30);
    assert.equal(metaBefore.tools.count, 12);
    assert.ok(metaBefore.tools.tokens > 500);
    assert.equal(metaBefore.last_turn_usage, null);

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
