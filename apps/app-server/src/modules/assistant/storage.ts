import { randomUUID } from "node:crypto";
import { createIdentityKeys } from "../../../../../packages/runtime/src/assistant/tokens.ts";
import { getConfig, setConfig } from "../../infrastructure/config-store.ts";
import type { WorkbenchDatabase } from "../../infrastructure/database.ts";

export function assistantStorage(db: WorkbenchDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS assistant_devices (
      id TEXT PRIMARY KEY, public_key TEXT NOT NULL, name TEXT NOT NULL, platform TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS assistant_bindings (
      id TEXT PRIMARY KEY, device_id TEXT NOT NULL, user_id TEXT NOT NULL,
      browser_id TEXT NOT NULL, revoked_at TEXT
    );
    CREATE TABLE IF NOT EXISTS workspace_mounts (
      workspace_id TEXT NOT NULL, device_id TEXT NOT NULL, user_id TEXT NOT NULL,
      revision INTEGER NOT NULL, state TEXT NOT NULL, verified_at TEXT NOT NULL,
      PRIMARY KEY(workspace_id, device_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS local_operations (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, device_id TEXT NOT NULL,
      binding_id TEXT NOT NULL, workspace_id TEXT NOT NULL, revision INTEGER NOT NULL,
      input_json TEXT NOT NULL, state TEXT NOT NULL, receipt_json TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workspace_requests (
      user_id TEXT NOT NULL, request_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
      input_json TEXT NOT NULL, PRIMARY KEY(user_id, request_id)
    );
  `);
  const receiptColumns = db.prepare("PRAGMA table_info(workspace_mounts)").all() as {
    name: string;
  }[];
  if (!receiptColumns.some((column) => column.name === "sequence"))
    db.exec("ALTER TABLE workspace_mounts ADD COLUMN sequence INTEGER NOT NULL DEFAULT 0");
  const columns = db.prepare("PRAGMA table_info(workspaces)").all() as { name: string }[];
  if (!columns.some((column) => column.name === "definition_revision"))
    db.exec("ALTER TABLE workspaces ADD COLUMN definition_revision INTEGER NOT NULL DEFAULT 1");
  const mountColumns = db.prepare("PRAGMA table_info(workspace_repositories)").all() as {
    name: string;
  }[];
  if (!mountColumns.some((column) => column.name === "subpath"))
    db.exec("ALTER TABLE workspace_repositories ADD COLUMN subpath TEXT");
  if (!mountColumns.some((column) => column.name === "branch_action"))
    db.exec("ALTER TABLE workspace_repositories ADD COLUMN branch_action TEXT");
  let identity = getConfig<ReturnType<typeof createIdentityKeys>>(db, "assistant.identity");
  if (!identity) {
    identity = { ...createIdentityKeys(), id: randomUUID() };
    setConfig(db, "assistant.identity", identity);
  }
  return identity;
}
