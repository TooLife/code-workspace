import type { FastifyInstance } from "fastify";
import fs from "node:fs";
import { disableAutostart } from "./autostart.ts";
import { StateStore } from "./state.ts";

export function registerDiagnostics(app: FastifyInstance, store: StateStore) {
  app.get("/v1/diagnostics", async () => ({
    node: process.version,
    nodePath: process.execPath,
    platform: process.platform,
    port: store.state.port,
    rootExists: Boolean(store.state.root && fs.existsSync(store.state.root)),
    autostart: store.state.autostart,
    interruptedRemovals: Object.values(store.state.removals).map((mount) => ({
      workspaceId: mount.workspaceId,
      message: "移除未完成，请核对本机文件后重新确认；助手不会自动继续删除",
    })),
    pendingReceipts:
      Object.keys(store.state.mountReceipts).length +
      Object.values(store.state.jobs).filter((job) => job.pendingSync).length,
  }));
  app.post("/v1/autostart/disable", async () => {
    if (store.state.autostart) await disableAutostart();
    store.state.autostart = false;
    store.save();
    return { autostart: false };
  });
}
