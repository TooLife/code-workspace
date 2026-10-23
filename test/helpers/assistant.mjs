import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { ASSISTANT_PORT } from "@code-workspace/contracts";
import { StateStore, scopeKey, digest } from "../../apps/assistant/src/state.ts";
import { buildAssistant } from "../../apps/assistant/src/server.ts";
import { assistantStorage } from "../../apps/app-server/src/modules/assistant/storage.ts";
import { signMessage } from "../../packages/runtime/src/assistant/tokens.ts";

/** Real loopback protocol fixture. Seeds a binding; pairing itself has separate end-to-end tests. */
export async function attachAssistant(center, parent, options = {}) {
  const origin = await center.listen({ host: "127.0.0.1", port: 0 });
  const db = center.workbench.contexts.current().db;
  const keys = assistantStorage(db);
  const store = new StateStore(path.join(parent, ".assistant-test"));
  store.state.root = fs.realpathSync(parent);
  store.state.workbenches[origin] = keys;
  const userId = "fixture-user",
    browserId = "fixture-browser",
    bindingId = randomUUID(),
    secret = randomUUID();
  const binding = {
    id: bindingId,
    userId,
    browserId,
    workbenchId: keys.id,
    origin,
    secretHash: digest(secret),
  };
  store.state.bindings.push(binding);
  db.prepare("INSERT OR IGNORE INTO assistant_devices VALUES (?,?,?,?)").run(
    store.state.identity.id,
    store.state.identity.publicKey,
    "fixture",
    process.platform,
  );
  db.prepare(
    "INSERT INTO assistant_bindings(id,device_id,user_id,browser_id) VALUES (?,?,?,?)",
  ).run(bindingId, store.state.identity.id, userId, browserId);
  for (const row of db.prepare("SELECT id,workspace_file,slug FROM workspaces").all()) {
    if (!fs.existsSync(row.workspace_file)) continue;
    store.state.mounts[scopeKey(keys.id, userId, row.id)] = {
      workspaceId: row.id,
      workbenchId: keys.id,
      userId,
      revision: 1,
      workspaceFile: row.workspace_file,
      directory: path.dirname(row.workspace_file),
      verifiedAt: new Date().toISOString(),
    };
    const document = JSON.parse(fs.readFileSync(row.workspace_file, "utf8"));
    for (const folder of document.folders || [])
      store.state.repositories[scopeKey(keys.id, userId, folder.name || randomUUID())] =
        path.resolve(path.dirname(row.workspace_file), folder.path);
  }
  for (const repo of db.prepare("SELECT id,canonical_path FROM repositories").all()) {
    if (repo.canonical_path && fs.existsSync(repo.canonical_path))
      store.state.repositories[scopeKey(keys.id, userId, repo.id)] = fs.realpathSync(
        repo.canonical_path,
      );
  }
  store.save();
  const { app, jobs } = await buildAssistant(store, options);
  const local = (method, url, payload) =>
    app.inject({
      method,
      url: "/v1" + url,
      payload,
      headers: {
        host: `127.0.0.1:${ASSISTANT_PORT}`,
        origin,
        "x-cwm-binding": secret,
        authorization:
          "Bearer " +
          signMessage(
            {
              kind: "session",
              ...binding,
              bindingId,
              deviceId: store.state.identity.id,
              exp: Date.now() + 60_000,
              nonce: randomUUID(),
            },
            keys.privateKey,
          ),
      },
    });
  return { app, store, jobs, local, keys, userId, browserId, bindingId, origin };
}
