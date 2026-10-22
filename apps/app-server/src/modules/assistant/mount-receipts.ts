import type { FastifyInstance } from "fastify";
import { verifyMessage } from "../../../../../packages/runtime/src/assistant/tokens.ts";
import type { WorkbenchContextManager } from "../../infrastructure/context.ts";
import { assistantStorage } from "./storage.ts";

export function registerMountReceipts(app: FastifyInstance, contexts: WorkbenchContextManager) {
  app.post("/api/assistant/mount-receipts", async (request, reply) => {
    const db = contexts.forWrite().db;
    const identity = assistantStorage(db);
    try {
      const token = (request.body as { receipt: string }).receipt;
      // Read only the device key selector before verifying the signature.
      const selector = JSON.parse(Buffer.from(token.split(".")[0], "base64url").toString());
      const device = db
        .prepare("SELECT public_key FROM assistant_devices WHERE id=?")
        .get(selector.deviceId) as { public_key: string } | undefined;
      if (!device) throw new Error("设备不存在");
      const receipt = verifyMessage<{
        id: string;
        deviceId: string;
        workbenchId: string;
        userId: string;
        workspaceId: string;
        revision: number;
        sequence: number;
        state: string;
      }>(token, device.public_key);
      if (
        receipt.workbenchId !== identity.id ||
        !["ready", "removed"].includes(receipt.state) ||
        !Number.isSafeInteger(receipt.sequence) ||
        receipt.sequence < 1 ||
        !Number.isSafeInteger(receipt.revision) ||
        receipt.revision < 1 ||
        !db
          .prepare(
            "SELECT id FROM assistant_bindings WHERE device_id=? AND user_id=? AND revoked_at IS NULL",
          )
          .get(receipt.deviceId, receipt.userId)
      )
        throw new Error("挂载回执身份无效");
      const workspace = db
        .prepare("SELECT definition_revision FROM workspaces WHERE id=?")
        .get(receipt.workspaceId) as { definition_revision: number } | undefined;
      if (!workspace) return { ok: true, deleted: true };
      if (receipt.revision > workspace.definition_revision) throw new Error("定义版本无效");
      db.prepare(
        `INSERT INTO workspace_mounts (workspace_id,device_id,user_id,revision,state,verified_at,sequence)
        VALUES (?,?,?,?,?,?,?) ON CONFLICT(workspace_id,device_id,user_id) DO UPDATE SET
        revision=excluded.revision,state=excluded.state,verified_at=excluded.verified_at,sequence=excluded.sequence
        WHERE excluded.sequence > workspace_mounts.sequence`,
      ).run(
        receipt.workspaceId,
        receipt.deviceId,
        receipt.userId,
        receipt.revision,
        receipt.state,
        new Date().toISOString(),
        receipt.sequence,
      );
      return { ok: true };
    } catch {
      return reply.code(403).send({ error: "挂载回执无效" });
    }
  });
}
