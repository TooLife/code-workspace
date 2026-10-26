import type { AssistantGrant } from "@code-workspace/contracts";
import type { FastifyInstance } from "fastify";
import { createHash, randomUUID } from "node:crypto";
import {
  signMessage,
  verifyMessage,
} from "../../../../../packages/runtime/src/assistant/tokens.ts";
import type { WorkbenchContextManager } from "../../infrastructure/context.ts";
import { assistantStorage } from "./storage.ts";
import { definition } from "./workspaces.ts";

export function registerLocalOperations(app: FastifyInstance, contexts: WorkbenchContextManager) {
  app.post("/api/workspaces/:id/materialization-intents", async (request, reply) => {
    const db = contexts.forWrite().db,
      keys = assistantStorage(db);
    const userId = (request as { userId?: string }).userId;
    const { id } = request.params as { id: string };
    const body = request.body as {
      requestId: string;
      deviceId: string;
      bindingId: string;
      browserId: string;
    };
    if (!userId || !body?.requestId || !request.headers.origin)
      return reply.code(400).send({ error: "缺少任务身份" });
    if (
      !db
        .prepare(
          "SELECT id FROM assistant_bindings WHERE id=? AND device_id=? AND user_id=? AND browser_id=? AND revoked_at IS NULL",
        )
        .get(body.bindingId, body.deviceId, userId, body.browserId)
    )
      return reply.code(403).send({ error: "请先连接设备" });
    try {
      const previous = db
        .prepare("SELECT * FROM local_operations WHERE id=?")
        .get(body.requestId) as
        | { user_id: string; device_id: string; workspace_id: string; input_json: string }
        | undefined;
      if (
        previous &&
        (previous.user_id !== userId ||
          previous.device_id !== body.deviceId ||
          previous.workspace_id !== id)
      )
        return reply.code(409).send({ error: "任务身份冲突" });
      const input = previous ? JSON.parse(previous.input_json) : definition(db, id);
      const inputJson = JSON.stringify(input);
      const time = new Date().toISOString();
      if (!previous)
        db.prepare("INSERT INTO local_operations VALUES (?,?,?,?,?,?,?,'queued',NULL,?,?)").run(
          body.requestId,
          userId,
          body.deviceId,
          body.bindingId,
          id,
          input.revision,
          inputJson,
          time,
          time,
        );
      const grant: AssistantGrant = {
        kind: "operation",
        workbenchId: keys.id,
        userId,
        origin: request.headers.origin,
        browserId: body.browserId,
        deviceId: body.deviceId,
        bindingId: body.bindingId,
        operationId: body.requestId,
        inputHash: createHash("sha256").update(inputJson).digest("hex"),
        exp: Date.now() + 60_000,
        nonce: randomUUID(),
      };
      return {
        id: body.requestId,
        workbenchId: keys.id,
        userId,
        deviceId: body.deviceId,
        definition: input,
        token: signMessage(grant, keys.privateKey),
      };
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });
  app.post("/api/local-operations/:id/receipts", async (request, reply) => {
    const db = contexts.forWrite().db;
    const { id } = request.params as { id: string };
    const operation = db.prepare("SELECT * FROM local_operations WHERE id=?").get(id) as
      | {
          device_id: string;
          user_id: string;
          workspace_id: string;
          revision: number;
          state: string;
        }
      | undefined;
    if (!operation) return reply.code(404).send({ error: "任务不存在" });
    const device = db
      .prepare("SELECT public_key FROM assistant_devices WHERE id=?")
      .get(operation.device_id) as { public_key: string };
    try {
      const receipt = verifyMessage<{
        operationId: string;
        deviceId: string;
        state: string;
        revision: number;
      }>((request.body as { receipt: string }).receipt, device.public_key);
      if (
        receipt.operationId !== id ||
        receipt.deviceId !== operation.device_id ||
        receipt.revision !== operation.revision ||
        !["succeeded", "failed", "cancelled", "interrupted"].includes(receipt.state)
      )
        throw new Error();
      if (operation.state === "succeeded") return { ok: true };
      const time = new Date().toISOString();
      db.transaction(() => {
        db.prepare(
          "UPDATE local_operations SET state=?,receipt_json=?,updated_at=? WHERE id=?",
        ).run(receipt.state, JSON.stringify(receipt), time, id);
      })();
      return { ok: true };
    } catch {
      return reply.code(403).send({ error: "任务回执无效" });
    }
  });
}
