import {
  ASSISTANT_PROTOCOL,
  ASSISTANT_VERSION,
  type AssistantGrant,
  type DeviceIdentity,
} from "@code-workspace/contracts";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import {
  signMessage,
  verifyGrant,
  verifyMessage,
} from "../../../../../packages/runtime/src/assistant/tokens.ts";
import type { WorkbenchContextManager } from "../../infrastructure/context.ts";
import { assistantStorage } from "./storage.ts";

export function registerAssistantRoutes(app: FastifyInstance, contexts: WorkbenchContextManager) {
  const identity = () => assistantStorage(contexts.current().db);
  app.get("/api/assistant/identity", async () => {
    const { id, publicKey } = identity();
    return { id, publicKey, protocol: ASSISTANT_PROTOCOL };
  });
  app.get("/api/assistant/releases", async () => ({
    version: ASSISTANT_VERSION,
    protocol: ASSISTANT_PROTOCOL,
    node: "22.13",
    git: "2.38",
    package: "cwm-assistant",
    published: true,
  }));
  app.post("/api/assistant/grants", async (request, reply) => {
    const userId = (request as { userId?: string }).userId;
    if (!userId) return reply.code(401).send({ error: "请先登录", code: "LOGIN_REQUIRED" });
    const body = request.body as { browserId?: string; deviceId?: string; bindingId?: string };
    if (!body?.browserId || !body.deviceId || !request.headers.origin)
      return reply.code(400).send({ error: "缺少浏览器或设备身份" });
    if (
      body.bindingId &&
      !contexts
        .current()
        .db.prepare(
          "SELECT id FROM assistant_bindings WHERE id=? AND user_id=? AND device_id=? AND browser_id=? AND revoked_at IS NULL",
        )
        .get(body.bindingId, userId, body.deviceId, body.browserId)
    )
      return reply.code(403).send({ error: "设备绑定已撤销", code: "PAIRING_REQUIRED" });
    const keys = identity();
    const grant: AssistantGrant = {
      kind: "session",
      workbenchId: keys.id,
      userId,
      origin: request.headers.origin,
      browserId: body.browserId,
      deviceId: body.deviceId,
      bindingId: body.bindingId,
      exp: Date.now() + 60_000,
      nonce: randomUUID(),
    };
    reply.header("Cache-Control", "no-store");
    return { token: signMessage(grant, keys.privateKey) };
  });
  app.post("/api/assistant/validate", async (request, reply) => {
    try {
      const { token } = request.body as { token: string };
      const grant = verifyGrant(token, identity().publicKey);
      if (
        grant.bindingId &&
        !contexts
          .current()
          .db.prepare(
            "SELECT id FROM assistant_bindings WHERE id=? AND device_id=? AND user_id=? AND browser_id=? AND revoked_at IS NULL",
          )
          .get(grant.bindingId, grant.deviceId, grant.userId, grant.browserId)
      )
        throw new Error("设备绑定已撤销");
      return { valid: true };
    } catch {
      return reply.code(403).send({ error: "授权无效或绑定已撤销" });
    }
  });
  app.post("/api/devices", async (request, reply) => {
    const userId = (request as { userId?: string }).userId;
    const body = request.body as { device: DeviceIdentity; receipt: string };
    try {
      const receipt = verifyMessage<{
        userId: string;
        workbenchId: string;
        deviceId: string;
        bindingId: string;
        browserId: string;
        exp: number;
      }>(body.receipt, body.device.publicKey);
      if (
        receipt.userId !== userId ||
        receipt.workbenchId !== identity().id ||
        receipt.deviceId !== body.device.id ||
        receipt.exp <= Date.now()
      )
        throw new Error();
      const db = contexts.forWrite().db;
      const existing = db
        .prepare("SELECT public_key FROM assistant_devices WHERE id=?")
        .get(body.device.id) as { public_key: string } | undefined;
      if (existing && existing.public_key !== body.device.publicKey) throw new Error();
      db.transaction(() => {
        db.prepare(
          "INSERT INTO assistant_devices VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name",
        ).run(body.device.id, body.device.publicKey, body.device.name, body.device.platform);
        db.prepare(
          "INSERT INTO assistant_bindings(id,device_id,user_id,browser_id) VALUES (?,?,?,?) ON CONFLICT(id) DO NOTHING",
        ).run(receipt.bindingId, body.device.id, userId, receipt.browserId);
      })();
      return { bindingId: receipt.bindingId };
    } catch {
      return reply.code(400).send({ error: "设备配对证明无效" });
    }
  });
  app.delete("/api/devices/:id/bindings/:bindingId", async (request) => {
    const { id, bindingId } = request.params as { id: string; bindingId: string };
    contexts
      .forWrite()
      .db.prepare(
        "UPDATE assistant_bindings SET revoked_at=? WHERE id=? AND device_id=? AND user_id=?",
      )
      .run(new Date().toISOString(), bindingId, id, (request as { userId?: string }).userId || "");
    return { ok: true };
  });
}
