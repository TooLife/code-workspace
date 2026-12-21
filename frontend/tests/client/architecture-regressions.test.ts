import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gitExecution, readAgentXRayRun, type ChatAgentStep } from "../../client/runtime/index.ts";
import { buildClient } from "../../client/server.ts";
import { createLoopStepForwarder } from "../../client/skills/shared-tools/loop-helpers.ts";
import { createReviewTools } from "../../client/skills/shared-tools/review-tools.ts";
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

test("SSE 客户端断开不中止上游 LLM，仅显式 POST /cancel 立即中止上游请求", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-sse-abort-"));
  let upstreamAborted = false;
  let resolveUpstreamEntered!: () => void;
  const upstreamEntered = new Promise<void>((r) => {
    resolveUpstreamEntered = r;
  });
  let resolveUpstreamClosed!: () => void;
  const upstreamClosed = new Promise<void>((r) => {
    resolveUpstreamClosed = r;
  });

  const llmServer = http.createServer((req, res) => {
    req.resume();
    res.on("close", () => {
      if (!res.writableEnded) {
        upstreamAborted = true;
        resolveUpstreamClosed();
      }
    });
    resolveUpstreamEntered();
  });
  await new Promise<void>((resolve) => llmServer.listen(0, "127.0.0.1", () => resolve()));
  const llmAddr = llmServer.address();
  assert.ok(llmAddr && typeof llmAddr !== "string");

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url === "/api/chats/s-abort") {
      return json(200, { id: "s-abort", title: "新对话", messages: [] });
    }
    if (req.method === "PATCH" && url === "/api/chats/s-abort") {
      return json(200, { id: "s-abort", title: "测试中断" });
    }
    if (req.method === "POST" && url === "/api/chats/s-abort/messages") {
      const parsed = JSON.parse(body) as { role: string; content_md: string };
      return json(201, {
        id: `m-${parsed.role}`,
        session_id: "s-abort",
        seq: parsed.role === "user" ? 1 : 2,
        role: parsed.role,
        content_md: parsed.content_md,
        steps: [],
        action_cards: [],
      });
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
      ai: {
        baseUrl: `http://127.0.0.1:${llmAddr.port}/v1`,
        model: "gpt-4o-mini",
        apiKey: "sk-test-abort",
      },
    },
    home,
  );

  const app = await buildClient({ apiOrigin: backend.origin, home });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const appAddr = app.server.address();
  assert.ok(appAddr && typeof appAddr !== "string");

  try {
    const clientReq = http.request({
      host: "127.0.0.1",
      port: appAddr.port,
      method: "POST",
      path: "/local/agent/sessions/s-abort/turns",
      headers: { "Content-Type": "application/json" },
    });
    clientReq.on("error", () => {});
    clientReq.end(JSON.stringify({ content: "请长耗时响应", mentions: [] }));

    await upstreamEntered;
    clientReq.destroy();

    await new Promise((r) => setTimeout(r, 80));
    assert.equal(upstreamAborted, false, "SSE 断开不应中止上游 LLM 请求");

    const cancelRes = await fetch(
      `http://127.0.0.1:${appAddr.port}/local/agent/sessions/s-abort/cancel`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      },
    );
    assert.equal(cancelRes.status, 200);
    assert.deepEqual(await cancelRes.json(), { cancelled: true, sessionId: "s-abort" });

    await Promise.race([
      upstreamClosed,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("上游 LLM 请求未在显式 cancel 后及时中止")), 3000),
      ),
    ]);
    assert.equal(upstreamAborted, true);
  } finally {
    await app.close();
    await backend.close();
    await new Promise<void>((done) => llmServer.close(() => done()));
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("动作卡片终态守卫：已取消拒绝执行、已完成幂等返回、取消接口透传 409", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-card-guard-"));
  const cards = new Map<string, Record<string, unknown>>([
    [
      "card-cancelled",
      {
        id: "card-cancelled",
        session_id: "s-1",
        message_id: "m-1",
        intent: "create_requirement",
        title: "已取消卡片",
        status: "cancelled",
        payload: {},
        preview: {},
        result: {},
        error_message: "",
      },
    ],
    [
      "card-succeeded",
      {
        id: "card-succeeded",
        session_id: "s-1",
        message_id: "m-1",
        intent: "create_requirement",
        title: "已完成卡片",
        status: "succeeded",
        payload: {},
        preview: {},
        result: { href: "/requirements" },
        error_message: "",
      },
    ],
  ]);

  const backend = await startHttpServer((req, _body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    const id = url.split("/").pop() || "";
    if (req.method === "GET" && url.startsWith("/api/chats/actions/")) {
      const card = cards.get(id);
      return card ? json(200, card) : json(404, { message: "not found" });
    }
    if (req.method === "PATCH" && url.startsWith("/api/chats/actions/")) {
      const card = cards.get(id);
      if (!card) return json(404, { message: "not found" });
      if (card.status === "succeeded" || card.status === "cancelled") {
        return json(409, {
          code: "ACTION_CARD_FINAL",
          message: "该动作卡片已结束，不能再变更状态",
        });
      }
      return json(200, card);
    }
    return json(200, { items: [], total: 0 });
  });

  const app = await buildClient({ apiOrigin: backend.origin, home });
  try {
    const execCancelled = await app.inject({
      method: "POST",
      url: "/local/agent/actions/card-cancelled/execute",
      payload: {},
    });
    assert.equal(execCancelled.statusCode, 409);
    assert.equal(JSON.parse(execCancelled.body).code, "ACTION_CARD_CANCELLED");

    const execSucceeded = await app.inject({
      method: "POST",
      url: "/local/agent/actions/card-succeeded/execute",
      payload: {},
    });
    assert.equal(execSucceeded.statusCode, 200);
    assert.equal(JSON.parse(execSucceeded.body).status, "succeeded");

    const cancelSucceeded = await app.inject({
      method: "POST",
      url: "/local/agent/actions/card-succeeded/cancel",
    });
    assert.equal(cancelSucceeded.statusCode, 409);
    assert.equal(JSON.parse(cancelSucceeded.body).code, "ACTION_CARD_FINAL");
  } finally {
    await app.close();
    await backend.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("readAgentXRayRun 拒绝路径遍历与非法 legacy runId", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-xray-traversal-"));
  try {
    fs.writeFileSync(path.join(home, "trace.jsonl"), '{"step":"start"}\n', "utf8");
    assert.equal(readAgentXRayRun(home, "legacy:code-search:.."), null);
    assert.equal(readAgentXRayRun(home, "legacy:code-search:../outside"), null);
    assert.equal(readAgentXRayRun(home, "legacy:staging-review:..:.."), null);
    assert.equal(readAgentXRayRun(home, "../secret"), null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("createReviewTools 在传入 resolveRef 时支持本地分支与 HEAD，默认保持远端只读约束", async () => {
  const gitCalls: Array<{ cwd: string; args: string[] }> = [];
  const fakeGit = async (cwd: string, args: string[]) => {
    gitCalls.push({ cwd, args });
    if (args[0] === "diff") return "M\ta.ts\n";
    return "";
  };

  // 1. 默认版本快照模式：强约束 refs/remotes/origin/
  const snapshotTools = createReviewTools({
    git: fakeGit,
    cloneDir: () => "/tmp/repo",
    branches: () => ["feature-a", "production"],
  });
  const snapshotDiff = snapshotTools.find((t) => t.name === "diff_file_list")!;
  await snapshotDiff.execute({ repository: "r1", base: "production", head: "feature-a" });
  assert.deepEqual(gitCalls.at(-1)?.args, [
    "diff",
    "--name-status",
    "--no-ext-diff",
    "--no-textconv",
    "refs/remotes/origin/production",
    "refs/remotes/origin/feature-a",
  ]);
  await assert.rejects(
    () => snapshotDiff.execute({ repository: "r1", base: "production", head: "HEAD" }),
    /不在本次审查的远端引用中/,
  );

  // 2. 本机 Workspace 自审模式：通过 resolveRef 允许 HEAD、本地分支和 origin/基线，拒绝未登记引用
  const refMap = new Map<string, string>([
    ["HEAD", "HEAD"],
    ["feat/local-fix", "feat/local-fix"],
    ["origin/production", "origin/production"],
    ["production", "origin/production"],
  ]);
  const selfReviewTools = createReviewTools({
    git: fakeGit,
    cloneDir: () => "/tmp/ws/repo",
    branches: () => [...refMap.keys()],
    resolveRef: (_id, refName) => refMap.get(refName) || refName,
  });
  const selfDiff = selfReviewTools.find((t) => t.name === "diff_file_list")!;
  await selfDiff.execute({ repository: "r1", base: "origin/production", head: "HEAD" });
  assert.deepEqual(gitCalls.at(-1)?.args, [
    "diff",
    "--name-status",
    "--no-ext-diff",
    "--no-textconv",
    "origin/production",
    "HEAD",
  ]);

  await selfDiff.execute({ repository: "r1", base: "production", head: "feat/local-fix" });
  assert.deepEqual(gitCalls.at(-1)?.args, [
    "diff",
    "--name-status",
    "--no-ext-diff",
    "--no-textconv",
    "origin/production",
    "feat/local-fix",
  ]);

  await assert.rejects(
    () =>
      selfDiff.execute({ repository: "r1", base: "origin/production", head: "unlisted-branch" }),
    /不在本次审查的远端引用中/,
  );
});

test("createLoopStepForwarder 按 FIFO 匹配重复 (name, args) 调用，不互相覆盖", () => {
  const started: ChatAgentStep[] = [];
  const finished: ChatAgentStep[] = [];
  const forward = createLoopStepForwarder(
    {
      start: (step) => started.push(step),
      update: () => {},
      done: (step) => finished.push(step),
    },
    {
      idPrefix: "dup-test",
      subtitle: "Skill · test",
      title: (name) => `执行 ${name}`,
    },
  );

  const sameArgs = { path: "src/index.ts" };
  forward({ kind: "tool_start", name: "read_file", args: sameArgs });
  forward({ kind: "tool_start", name: "read_file", args: sameArgs });
  forward({
    kind: "tool_done",
    name: "read_file",
    args: sameArgs,
    durationMs: 12,
    summary: "第一次完成",
    result: { seq: 1 },
  });
  forward({
    kind: "tool_done",
    name: "read_file",
    args: sameArgs,
    durationMs: 25,
    summary: "第二次完成",
    result: { seq: 2 },
  });

  assert.deepEqual(
    started.map((s) => s.id),
    ["dup-test-1", "dup-test-2"],
  );
  assert.deepEqual(
    finished.map((s) => ({ id: s.id, summary: s.summary, duration: s.duration_ms })),
    [
      { id: "dup-test-1", summary: "第一次完成", duration: 12 },
      { id: "dup-test-2", summary: "第二次完成", duration: 25 },
    ],
  );
});

test("buildClient preHandler 将 state.git 透传到 gitExecution AsyncLocalStorage 上下文", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-git-ctx-"));
  const customGit = "/custom/bin/git";
  writeState({ root: home, git: customGit, tools: {}, mounts: {}, repositoryPaths: {} }, home);

  const app = await buildClient({ apiOrigin: "http://127.0.0.1:9", home });
  let seenExecutable: string | undefined;
  app.get("/local/_test-git-context", async () => {
    seenExecutable = gitExecution.getStore()?.executable;
    return { executable: seenExecutable || "" };
  });

  try {
    const res = await app.inject({ method: "GET", url: "/local/_test-git-context" });
    assert.equal(res.statusCode, 200);
    assert.equal(seenExecutable, customGit);
    assert.equal(JSON.parse(res.body).executable, customGit);
  } finally {
    await app.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
