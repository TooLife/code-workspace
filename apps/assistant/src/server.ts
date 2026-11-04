import type {
  AssistantGrant,
  DeviceIdentity,
  LocalOperationIntent,
} from "@code-workspace/contracts";
import { ASSISTANT_PORT, ASSISTANT_PROTOCOL, ASSISTANT_VERSION } from "@code-workspace/contracts";
import Fastify from "fastify";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { signMessage, verifyGrant } from "../../../packages/runtime/src/assistant/tokens.ts";
import { registerBranchReviewRoute } from "./ai-branch-review-route.ts";
import { registerRepoSummaryRoute } from "./ai-repo-summary-route.ts";
import { registerAiRoutes } from "./ai-routes.ts";
import { registerDeleteRoute } from "./delete-route.ts";
import { registerAdoptRoutes } from "./adopt-routes.ts";
import { LocalJobs } from "./jobs.ts";
import { fetchWorkbenchIdentity, trustedOrigin } from "./origins.ts";
import { registerQueryRoutes } from "./query-routes.ts";
import { registerReviewRoute } from "./review-route.ts";
import { registerLocalRoutes } from "./routes.ts";
import { registerUpgradeRoutes } from "./upgrade.ts";
import { StateStore, digest } from "./state.ts";

import { syncMountReceipts } from "./mount-receipts.ts";

interface PairingResult {
  device: DeviceIdentity;
  bindingId: string;
  secret: string;
  receipt: string;
}

export async function buildAssistant(
  store: StateStore,
  options: Parameters<typeof registerLocalRoutes>[2] = {},
  entry?: string,
  upgrade: Parameters<typeof registerUpgradeRoutes>[3] = {},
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
    if (host !== `127.0.0.1:${ASSISTANT_PORT}`) return reply.code(403).send({ error: "Host 无效" });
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
    // Any web workbench may connect. What makes that safe is not the address but the identity
    // fetch below: grants are only verifiable against a center's own key, so a page that is not a
    // CWM center cannot complete a request no matter which origin it claims.
    let workbench: { id: string; publicKey: string } | undefined = store.state.workbenches[origin];
    if (!workbench && trustedOrigin(origin)) {
      try {
        workbench = await fetchWorkbenchIdentity(origin);
        store.state.workbenches[origin] = workbench;
        store.save();
      } catch {
        workbench = undefined;
      }
    }
    if (!workbench)
      return reply.code(403).send({ error: "无法识别此工作台", code: "ORIGIN_NOT_PAIRED" });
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
    if (path === "/v1/health" || path === "/v1/pairings") return;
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
    const body = request.body as { token: string; code?: string };
    // onRequest admits /v1/pairings before checking a binding, so read the workbench defensively.
    const workbench = store.state.workbenches[origin];
    if (!workbench) return reply.code(403).send({ error: "请先通过 setup 授权此工作台" });
    const grant = verifyGrant(body.token, workbench.publicKey);
    if (
      grant.origin !== origin ||
      grant.deviceId !== store.state.identity.id ||
      grant.workbenchId !== workbench.id ||
      grant.kind !== "session"
    )
      return reply.code(403).send({ error: "授权不匹配" });
    // A code is only needed when the request comes from the terminal. The browser reaches the
    // assistant on loopback, and its origin is in the setup-time allow-list above, so that
    // origin was already authorised by someone at this machine.
    if (body.code) {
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
    }
    return approve(origin, grant);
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
        // The list is used to pick the newest job per workspace, so ordering needs a timestamp.
        updatedAt: "updatedAt" in job ? job.updatedAt : undefined,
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
  registerLocalRoutes(app, store, options);
  if (entry) registerUpgradeRoutes(app, store, entry, upgrade);
  registerQueryRoutes(app, store);
  registerAiRoutes(app, store);
  registerBranchReviewRoute(app, store, jobs);
  registerRepoSummaryRoute(app, store, jobs);
  registerAdoptRoutes(app, store, jobs);
  registerDeleteRoute(app, store, jobs);
  registerReviewRoute(app, store, jobs);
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
