import { Entry } from "@napi-rs/keyring";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { atomicConfigFile, getConfig, migratedConfig, setConfig } from "./config-store.ts";
import type { WorkbenchDatabase } from "./database.ts";
const service = "com.code-workspace-manager.credentials";
function nativeEntry(ref: string) {
  return new Entry(service, ref, { linux: { store: "secret-service" } });
}
/**
 * Webhooks are stored in the workbench database. The system keychain cannot be used: a
 * container has no DBus session, and Linux secret-service rejects every write, which made
 * saving fail outright. `workbench-database` is reported to the settings page as-is.
 */
export const credentialStorage = () => "workbench-database";
/** A reference written by an earlier release that kept secrets in the OS credential store. */
const legacyRef = (ref: string) =>
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(ref);
function readLegacy(ref: string): string {
  try {
    if (process.platform !== "darwin") return nativeEntry(ref).getPassword() || "";
    return Buffer.from(
      execFileSync("/usr/bin/security", ["find-generic-password", "-s", service, "-a", ref, "-w"], {
        encoding: "utf8",
        timeout: 15000,
        stdio: ["ignore", "pipe", "pipe"],
      }).trim(),
      "base64",
    ).toString("utf8");
  } catch {
    // Unreadable outside its original machine; the user is asked to enter the webhook again.
    return "";
  }
}
export function readSecret(ref?: string): string {
  if (!ref) return "";
  return legacyRef(ref) ? readLegacy(ref) : ref;
}
export function writeSecret(value: string): string {
  return value;
}
export type StoredChannel = {
  platform: "wecom" | "feishu";
  webhookRef?: string;
  secretRef?: string;
};
export type StoredNotifications = Record<string, StoredChannel>;
/** Rewrite legacy keychain references as plain values so every platform reads them the same. */
export function migrateCredentials(db: WorkbenchDatabase) {
  const directory = path.join(os.homedir(), ".code-workspace-manager");
  for (const kind of ["notifications"] as const) {
    const file = path.join(directory, kind + ".json");
    if (!getConfig(db, kind)) {
      const old = migratedConfig<any>(file, kind);
      const value: StoredNotifications = {};
      for (const purpose of ["review", "plan"]) {
        const channel = old?.[purpose];
        // Keep the original reference when the keychain is unavailable here, rather than
        // recording an empty channel that looks unconfigured.
        const webhook = channel?.webhook || channel?.webhookRef;
        const secret = channel?.secret || channel?.secretRef;
        value[purpose] = {
          platform: channel?.platform || "wecom",
          webhookRef: readSecret(webhook) || webhook || "",
          secretRef: readSecret(secret) || secret || "",
        };
      }
      setConfig(db, kind, value);
    }
    if (fs.existsSync(file)) {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!raw.migratedTo) {
        const stored = getConfig(db, kind);
        atomicConfigFile(file + ".migrated-backup.json", {
          configuration: stored,
          database: db.name,
        });
        atomicConfigFile(file, { migratedTo: db.name });
      }
    }
  }
  rewriteLegacyReferences(db);
}
/** Legacy references survived a database carried over from an earlier release. */
function rewriteLegacyReferences(db: WorkbenchDatabase) {
  const update = (key: "webhookRef" | "secretRef", channel: StoredChannel) => {
    const ref = channel[key];
    if (!ref || !legacyRef(ref)) return channel;
    const value = readSecret(ref);
    // On a machine without the original keychain the value cannot be recovered. Keep the
    // reference so the settings page still shows it as configured, and running where the
    // keychain exists can migrate it later.
    return value ? { ...channel, [key]: value } : channel;
  };
  let changed = false;
  const rewrite = (value: StoredNotifications) => {
    for (const purpose of Object.keys(value)) {
      const next = update("webhookRef", update("secretRef", value[purpose]));
      if (next !== value[purpose]) {
        value[purpose] = next;
        changed = true;
      }
    }
  };
  const stored = getConfig<StoredNotifications>(db, "notifications");
  const global = stored || {};
  if (stored) {
    rewrite(global);
    if (changed) setConfig(db, "notifications", global);
  }
  // Channels used to be stored per account. Fold any saved account value into the shared one
  // so signing in as a different account no longer hides a webhook that was set up before.
  const rows = db
    .prepare("SELECT user_id, value_json FROM user_settings WHERE key='notifications'")
    .all() as Array<{ user_id: string; value_json: string }>;
  let folded = false;
  for (const row of rows) {
    const value = JSON.parse(row.value_json) as StoredNotifications;
    rewrite(value);
    for (const purpose of Object.keys(value)) {
      if (global[purpose]?.webhookRef || !value[purpose]?.webhookRef) continue;
      global[purpose] = value[purpose];
      folded = true;
    }
  }
  if (folded) setConfig(db, "notifications", global);
  // Drop the per-account copies, or a later start would fold a stale channel back in.
  if (rows.length) db.prepare("DELETE FROM user_settings WHERE key='notifications'").run();
}
