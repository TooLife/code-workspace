import { randomUUID } from "node:crypto";
import { signMessage } from "../../../packages/runtime/src/assistant/tokens.ts";
import type { StateStore } from "./state.ts";

export interface MountReceipt {
  id: string;
  workbenchId: string;
  userId: string;
  workspaceId: string;
  deviceId: string;
  revision: number;
  sequence: number;
  state: "ready" | "removed";
}

/** Persist with the local mount change, before attempting a network request. */
export function queueMountReceipt(
  store: StateStore,
  mount: Pick<MountReceipt, "workbenchId" | "userId" | "workspaceId" | "revision">,
  state: MountReceipt["state"],
) {
  const receipt: MountReceipt = {
    ...mount,
    id: randomUUID(),
    deviceId: store.state.identity.id,
    sequence: ++store.state.mountSequence,
    state,
  };
  store.state.mountReceipts[receipt.id] = receipt;
  store.save();
}

export async function syncMountReceipts(store: StateStore) {
  for (const receipt of Object.values(store.state.mountReceipts)) {
    const origin = Object.entries(store.state.workbenches).find(
      ([, workbench]) => workbench.id === receipt.workbenchId,
    )?.[0];
    if (!origin) continue;
    try {
      const response = await fetch(origin + "/api/assistant/mount-receipts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ receipt: signMessage(receipt, store.state.identity.privateKey) }),
        signal: AbortSignal.timeout(5000),
      });
      if (response.ok) {
        delete store.state.mountReceipts[receipt.id];
        store.save();
      }
    } catch {
      // Retry the durable receipt without repeating filesystem operations.
    }
  }
}
