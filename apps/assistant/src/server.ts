import type {
  AssistantGrant,
  DeviceIdentity,
  LocalOperationIntent,
} from "@code-workspace/contracts";
import { ASSISTANT_PROTOCOL, ASSISTANT_VERSION } from "@code-workspace/contracts";
import Fastify from "fastify";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { signMessage, verifyGrant } from "../../../packages/runtime/src/assistant/tokens.ts";
import { registerDeleteRoute } from "./delete-route.ts";
import { registerImportRoutes } from "./import-routes.ts";
import { LocalJobs } from "./jobs.ts";
import { registerQueryRoutes } from "./query-routes.ts";
import { registerReviewRoute } from "./review-route.ts";
import { registerLocalRoutes } from "./routes.ts";
import { StateStore, digest } from "./state.ts";

import { registerDiagnostics } from "./diagnostics.ts";
import { syncMountReceipts } from "./mount-receipts.ts";

interface PairingRequest {
  id: string;
  origin: string;
  userId: string;
  browserId: string;
  workbenchId: string;
  csrf: string;
  expiresAt: number;
  state: "pending" | "approved" | "denied";
  result?: PairingResult;
}
interface PairingResult {
  device: DeviceIdentity;
  bindingId: string;
  secret: string;
  receipt: string;
}

const PAIRING_TTL = 300_000;

export async function buildAssistant(
  store: StateStore,
  options: Parameters<typeof registerLocalRoutes>[2] = {},
) {
  const app = Fastify({ logger: false, bodyLimit: 1024 * 1024 });
  const jobs = new LocalJobs(store);
  app.setErrorHandler((error, _request, reply) =>
    reply
      .code((error as { statusCode?: number }).statusCode || 400)
      .send({ code: "ASSISTANT_ERROR", error: (error as Error).message }),
  );
  app.addHook("onRequest", async (request, reply) => {
    const host = request.headers.host;
    if (host !== `127.0.0.1:${store.state.port}`)
      return reply.code(403).send({ error: "Host 无效" });
    if (request.url === "/control") {
      if (
        request.headers.origin ||
        request.headers.authorization !== "Bearer " + store.state.controlKey
      )
        return reply.code(403).send({ error: "控制凭据无效" });
      return;
    }
    const origin = request.headers.origin || "";
    const path = request.url.split("?")[0];
    // The pairing confirmation page is served by the assistant itself, so it lives on a
    // different origin from the workbench. A compromised workbench script can navigate the
    // user here but cannot read, restyle or click it. Top-level navigation sends no Origin.
    if (path === "/pair" || path.startsWith("/pair/")) {
      if (origin && origin !== `http://127.0.0.1:${store.state.port}`)
        return reply.code(403).send({ error: "来源无效" });
      reply.header("Cache-Control", "no-store");
      reply.header("X-Frame-Options", "DENY");
      reply.header(
        "Content-Security-Policy",
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
      );
      return;
    }
    const workbench = store.state.workbenches[origin];
    if (!workbench)
      return reply
        .code(403)
        .send({ error: "请先通过 setup 授权此工作台", code: "ORIGIN_NOT_PAIRED" });
    reply.header("Access-Control-Allow-Origin", origin);
    reply.header("Vary", "Origin");
    reply.header("Cache-Control", "no-store");
    if (request.method === "OPTIONS") {
      reply.header("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
      if (request.headers["access-control-request-private-network"] === "true")
        reply.header("Access-Control-Allow-Private-Network", "true");
      reply.header("Access-Control-Allow-Headers", "Authorization, Content-Type, X-CWM-Binding");
      return reply.code(204).send();
    }
    if (
      path === "/v1/health" ||
      path === "/v1/pairings" ||
      path === "/v1/pairings/request" ||
      /^\/v1\/pairings\/request\/[^/]+$/.test(path)
    )
      return;
    try {
      const token = request.headers.authorization?.replace(/^Bearer /, "") || "";
      const grant = verifyGrant(token, workbench.publicKey);
      const binding = store.state.bindings.find((item) => item.id === grant.bindingId);
      const proof = String(request.headers["x-cwm-binding"] || "");
      if (
        !binding ||
        grant.kind !== "session" ||
        binding.workbenchId !== workbench.id ||
        binding.origin !== origin ||
        grant.origin !== origin ||
        grant.deviceId !== store.state.identity.id ||
        grant.workbenchId !== workbench.id ||
        grant.userId !== binding.userId ||
        grant.browserId !== binding.browserId ||
        digest(proof) !== binding.secretHash
      )
        throw new Error("绑定无效");
      let response;
      try {
        response = await fetch(origin + "/api/assistant/validate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token }),
          signal: AbortSignal.timeout(5000),
        });
      } catch {
        return reply.code(503).send({
          code: "CENTER_UNAVAILABLE",
          error: "中心服务暂不可用，绑定已保留，请恢复网络后重试",
        });
      }
      if (!response.ok) throw new Error("账号授权或绑定已失效");
      (request as unknown as { assistantGrant: AssistantGrant }).assistantGrant = grant;
    } catch (error) {
      return reply.code(401).send({ error: (error as Error).message, code: "PAIRING_REQUIRED" });
    }
  });
  app.get("/v1/health", async () => ({
    protocol: ASSISTANT_PROTOCOL,
    version: ASSISTANT_VERSION,
    deviceId: store.state.identity.id,
  }));
  /**
   * Approving a pending request is a local decision, so it produces the binding directly.
   * The legacy pairing-code path below stays for scripted installs.
   */
  function approve(
    origin: string,
    grant: Pick<AssistantGrant, "userId" | "browserId" | "workbenchId">,
  ): PairingResult {
    const secret = randomBytes(32).toString("base64url"),
      id = randomUUID();
    store.state.bindings.push({
      id,
      origin,
      userId: grant.userId,
      browserId: grant.browserId,
      workbenchId: grant.workbenchId,
      secretHash: digest(secret),
    });
    store.save();
    const { privateKey, ...device } = store.state.identity;
    return {
      device,
      bindingId: id,
      secret,
      receipt: signMessage(
        {
          userId: grant.userId,
          browserId: grant.browserId,
          workbenchId: grant.workbenchId,
          deviceId: device.id,
          bindingId: id,
          exp: Date.now() + 60_000,
        },
        privateKey,
      ),
    };
  }
  app.post("/v1/pairings", async (request, reply) => {
    const origin = request.headers.origin || "";
    const body = request.body as { token: string; code: string };
    const grant = verifyGrant(body.token, store.state.workbenches[origin].publicKey);
    if (
      grant.origin !== origin ||
      grant.deviceId !== store.state.identity.id ||
      grant.workbenchId !== store.state.workbenches[origin].id ||
      grant.kind !== "session"
    )
      return reply.code(403).send({ error: "授权不匹配" });
    const pairing = store.state.pairing;
    if (!pairing || pairing.expiresAt <= Date.now() || pairing.failures >= 5)
      return reply.code(403).send({ error: "配对码已失效，请运行 cwm-assistant pair" });
    if (
      !timingSafeEqual(
        Buffer.from(pairing.hash),
        Buffer.from(digest(String(body.code).trim().toUpperCase())),
      )
    ) {
      pairing.failures++;
      store.save();
      return reply.code(403).send({ error: "配对码错误" });
    }
    delete store.state.pairing;
    return approve(origin, grant);
  });
  /**
   * Pending pairing requests live in memory only: a 5 minute window, and a restart should
   * invalidate them rather than resurrect an approval nobody is watching any more.
   */
  const requests = new Map<string, PairingRequest>();
  const pending = (id: string) => {
    const request = requests.get(id);
    if (!request) return undefined;
    if (request.expiresAt <= Date.now()) {
      requests.delete(id);
      return undefined;
    }
    return request;
  };
  const sweep = () => {
    for (const id of requests.keys()) pending(id);
  };
  app.post("/v1/pairings/request", async (request, reply) => {
    const origin = request.headers.origin || "";
    const grant = verifyGrant(
      (request.body as { token?: string })?.token || "",
      store.state.workbenches[origin].publicKey,
    );
    if (
      grant.kind !== "session" ||
      grant.origin !== origin ||
      grant.deviceId !== store.state.identity.id ||
      grant.workbenchId !== store.state.workbenches[origin].id
    )
      return reply.code(403).send({ error: "授权不匹配" });
    sweep();
    const id = randomBytes(24).toString("base64url");
    requests.set(id, {
      id,
      origin,
      userId: grant.userId,
      browserId: grant.browserId,
      workbenchId: grant.workbenchId,
      csrf: randomBytes(24).toString("base64url"),
      expiresAt: Date.now() + PAIRING_TTL,
      state: "pending",
    });
    reply.header("Cache-Control", "no-store");
    return { requestId: id, confirmUrl: `/pair/${id}`, expiresAt: Date.now() + PAIRING_TTL };
  });
  app.get("/v1/pairings/request/:id", async (request, reply) => {
    const origin = request.headers.origin || "";
    const id = (request.params as { id: string }).id;
    const entry = pending(id);
    if (!entry) return reply.code(404).send({ error: "配对请求已失效", code: "REQUEST_EXPIRED" });
    const grant = verifyGrant(
      request.headers.authorization?.replace(/^Bearer /, "") || "",
      store.state.workbenches[origin].publicKey,
    );
    if (
      grant.kind !== "session" ||
      grant.origin !== entry.origin ||
      grant.browserId !== entry.browserId ||
      grant.workbenchId !== entry.workbenchId
    )
      return reply.code(403).send({ error: "授权不匹配" });
    reply.header("Cache-Control", "no-store");
    if (entry.state === "pending") return { state: "pending" as const };
    const result = entry.result;
    // The secret is delivered exactly once; a second poll finds the request gone.
    requests.delete(id);
    if (entry.state === "denied") return { state: "denied" as const };
    return { state: "approved" as const, ...result };
  });
  // The confirmation page owns its own form encoding; keeping the parser local avoids a
  // dependency for one route.
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string" },
    (_request, body, done) => done(null, Object.fromEntries(new URLSearchParams(body as string))),
  );
  const escape = (value: string) =>
    value.replace(
      /[&<>"']/g,
      (character) =>
        ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!,
    );
  const page = (title: string, body: string) =>
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${escape(title)}</title>` +
    `<meta name="viewport" content="width=device-width,initial-scale=1"><style>` +
    `body{font:15px/1.6 system-ui,sans-serif;max-width:34rem;margin:12vh auto;padding:0 1.5rem;color:#18181b}` +
    `h1{font-size:1.25rem;margin:0 0 1rem}code{background:#f4f4f5;padding:.15em .4em;border-radius:4px}` +
    `form{display:inline}button{font:inherit;padding:.55rem 1.1rem;border-radius:6px;border:1px solid #d4d4d8;` +
    `background:#fff;cursor:pointer}button.primary{background:#18181b;color:#fff;border-color:#18181b}` +
    `.row{display:flex;gap:.6rem;margin-top:1.5rem}.muted{color:#71717a;font-size:.9rem}` +
    `</style></head><body>${body}</body></html>`;
  const notFound = "配对请求不存在或已过期。请在网页中重新发起配对。";
  app.get("/pair/:id", async (request, reply) => {
    const entry = pending((request.params as { id: string }).id);
    reply.type("text/html; charset=utf-8");
    if (!entry || entry.state !== "pending")
      return page("配对已失效", `<h1>配对已失效</h1><p>${notFound}</p>`);
    const action = `/pair/${escape(entry.id)}`;
    return page(
      "授权 CWM 助手配对",
      `<h1>授权此浏览器连接本机助手</h1>` +
        `<p>工作台 <code>${escape(entry.origin)}</code> 请求连接运行在这台电脑上的 CWM 助手。</p>` +
        `<p class="muted">批准后，该工作台可以使用这台电脑上的 Git、目录和文件操作。此请求 5 分钟内有效。</p>` +
        `<div class="row">` +
        `<form method="post" action="${action}">` +
        `<input type="hidden" name="csrf" value="${escape(entry.csrf)}">` +
        `<input type="hidden" name="decision" value="approve">` +
        `<button class="primary" type="submit">允许</button></form>` +
        `<form method="post" action="${action}">` +
        `<input type="hidden" name="csrf" value="${escape(entry.csrf)}">` +
        `<input type="hidden" name="decision" value="deny">` +
        `<button type="submit">拒绝</button></form>` +
        `</div>`,
    );
  });
  app.post("/pair/:id", async (request, reply) => {
    const id = (request.params as { id: string }).id;
    const entry = pending(id);
    reply.type("text/html; charset=utf-8");
    if (!entry || entry.state !== "pending")
      return page("配对已失效", `<h1>配对已失效</h1><p>${notFound}</p>`);
    // A cross-site form post can be forged without reading anything; the per-request token
    // is what distinguishes a real click on the page above from a submitted form.
    const body = request.body as { csrf?: string; decision?: string };
    const supplied = Buffer.from(String(body?.csrf || ""));
    if (
      supplied.length !== entry.csrf.length ||
      !timingSafeEqual(supplied, Buffer.from(entry.csrf))
    )
      return reply
        .code(403)
        .send(page("请求无效", "<h1>请求无效</h1><p>请在网页中重新发起配对。</p>"));
    if (body.decision !== "approve") {
      entry.state = "denied";
      return page("已拒绝", "<h1>已拒绝配对</h1><p>你可以关闭此页面。</p>");
    }
    entry.result = approve(entry.origin, entry);
    entry.state = "approved";
    return page("配对成功", "<h1>配对成功</h1><p>可以关闭此页面，返回工作台继续。</p>");
  });
  app.post("/v1/jobs", async (request) => {
    const intent = request.body as LocalOperationIntent;
    const session = (request as unknown as { assistantGrant: AssistantGrant }).assistantGrant;
    const grant = verifyGrant(intent.token, store.state.workbenches[session.origin].publicKey);
    if (
      grant.kind !== "operation" ||
      grant.operationId !== intent.id ||
      grant.deviceId !== session.deviceId ||
      intent.deviceId !== session.deviceId ||
      grant.userId !== session.userId ||
      intent.userId !== session.userId ||
      grant.workbenchId !== session.workbenchId ||
      intent.workbenchId !== session.workbenchId ||
      grant.browserId !== session.browserId ||
      grant.origin !== session.origin ||
      grant.bindingId !== session.bindingId ||
      grant.inputHash !== digest(JSON.stringify(intent.definition))
    )
      throw new Error("任务授权不匹配");
    const job = jobs.submit(intent);
    return { jobId: "local:" + job.id };
  });
  app.get("/v1/jobs/:id", async (request, reply) => {
    const grant = (request as unknown as { assistantGrant: AssistantGrant }).assistantGrant;
    const id = (request.params as { id: string }).id;
    const job = store.state.jobs[id] || store.state.activities[id];
    if (!job || job.userId !== grant.userId || job.workbenchId !== grant.workbenchId)
      return reply.code(404).send({ error: "任务不存在" });
    const { intent: _intent, ...summary } = {
      ...job,
      intent: "intent" in job ? job.intent : undefined,
    };
    return {
      ...summary,
      pendingSync:
        ("pendingSync" in job && job.pendingSync) ||
        Object.values(store.state.mountReceipts).some(
          (receipt) =>
            receipt.workbenchId === job.workbenchId &&
            receipt.userId === job.userId &&
            receipt.workspaceId === job.input.workspaceId,
        ),
    };
  });
  app.get("/v1/jobs", async (request) => {
    const grant = (request as unknown as { assistantGrant: AssistantGrant }).assistantGrant;
    return [...Object.values(store.state.jobs), ...Object.values(store.state.activities)]
      .filter((job) => job.userId === grant.userId && job.workbenchId === grant.workbenchId)
      .map((job) => ({
        id: "local:" + job.id,
        input: job.input,
        state: job.state,
        error: job.error,
        deviceId: store.state.identity.id,
      }));
  });
  app.get("/v1/jobs/:id/events", async (request, reply) => {
    const grant = (request as unknown as { assistantGrant: AssistantGrant }).assistantGrant;
    const id = (request.params as { id: string }).id;
    const job = store.state.jobs[id] || store.state.activities[id];
    if (!job || job.userId !== grant.userId || job.workbenchId !== grant.workbenchId)
      return reply.code(404).send({ error: "任务不存在" });
    const cursor = Math.max(0, Number((request.query as { after?: string }).after) || 0);
    const base = "logOffset" in job ? job.logOffset || 0 : 0;
    const start = Math.max(base, cursor);
    return {
      state: job.state,
      truncated: cursor < base,
      events: job.logs.slice(start - base).map((line, index) => ({ id: start + index + 1, line })),
      cursor: base + job.logs.length,
    };
  });
  app.post("/v1/jobs/:id/cancel", async (request) => {
    const grant = (request as unknown as { assistantGrant: AssistantGrant }).assistantGrant;
    const id = (request.params as { id: string }).id;
    const job = store.state.jobs[id] || store.state.activities[id];
    if (!job || job.userId !== grant.userId || job.workbenchId !== grant.workbenchId)
      throw new Error("任务不存在");
    jobs.cancel(id);
    return { ok: true };
  });
  registerDiagnostics(app, store);
  registerLocalRoutes(app, store, options);
  registerQueryRoutes(app, store);
  registerDeleteRoute(app, store, jobs);
  registerReviewRoute(app, store, jobs);
  registerImportRoutes(app, store, jobs);
  const timer = setInterval(() => {
    void syncMountReceipts(store);
    for (const job of Object.values(store.state.jobs)) if (job.pendingSync) void jobs.sync(job);
  }, 15_000);
  timer.unref();
  app.addHook("onClose", async () => {
    clearInterval(timer);
    await jobs.idle();
  });
  return { app, jobs };
}
