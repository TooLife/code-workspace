import { Entry } from "@napi-rs/keyring";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { atomicConfigFile, getConfig, migratedConfig, setConfig } from "./config-store.ts";
import type { WorkbenchDatabase } from "./database.ts";
const service = "com.code-workspace-manager.credentials";
function nativeEntry(ref: string) {
  return new Entry(service, ref, { linux: { store: "secret-service" } });
}
export const credentialStorage = () =>
  process.platform === "darwin"
    ? "macos-keychain"
    : process.platform === "win32"
      ? "windows-credential-manager"
      : "linux-secret-service";
function supported() {}
export function readSecret(ref?: string): string {
  if (!ref) return "";
  supported();
  if (!/^[a-f0-9-]{36}$/.test(ref)) throw new Error("凭证引用无效");
  if (process.platform !== "darwin") return nativeEntry(ref).getPassword() || "";
  try {
    return Buffer.from(
      execFileSync("/usr/bin/security", ["find-generic-password", "-s", service, "-a", ref, "-w"], {
        encoding: "utf8",
        timeout: 15000,
        stdio: ["ignore", "pipe", "pipe"],
      }).trim(),
      "base64",
    ).toString("utf8");
  } catch {
    throw new Error("无法读取系统钥匙串，请解锁登录钥匙串并允许访问");
  }
}
export function writeSecret(value: string): string {
  if (!value) return "";
  supported();
  const ref = randomUUID(),
    encoded = Buffer.from(value, "utf8").toString("base64");
  if (process.platform !== "darwin") {
    const entry = nativeEntry(ref);
    entry.setPassword(value);
    if (entry.getPassword() !== value) throw new Error("系统凭证库写入失败");
    return ref;
  }
  // Feed the credential through stdin, never shell arguments, logs, or environment variables.
  const result = spawnSync("/usr/bin/security", ["-i"], {
    input: `add-generic-password -s ${service} -a ${ref} -w ${encoded}\n`,
    encoding: "utf8",
    timeout: 15000,
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (result.error || result.status !== 0) throw new Error("系统钥匙串写入失败，原配置保持不变");
  if (readSecret(ref) !== value) throw new Error("钥匙串凭证保存未确认，原配置保持不变");
  return ref;
}
export type StoredChannel = {
  platform: "wecom" | "feishu";
  webhookRef?: string;
  secretRef?: string;
};
export type StoredNotifications = Record<string, StoredChannel>;
export function migrateCredentials(db: WorkbenchDatabase) {
  const directory = path.join(os.homedir(), ".code-workspace-manager");
  for (const kind of ["notifications"] as const) {
    const file = path.join(directory, kind + ".json");
    if (!getConfig(db, kind)) {
      const old = migratedConfig<any>(file, kind);
      const value: StoredNotifications = {};
      for (const purpose of ["review", "plan"]) {
        const channel = old?.[purpose];
        value[purpose] = {
          platform: channel?.platform || "wecom",
          webhookRef: channel?.webhook ? writeSecret(channel.webhook) : channel?.webhookRef || "",
          secretRef: channel?.secret ? writeSecret(channel.secret) : channel?.secretRef || "",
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
          credentialStorage: "macos-keychain",
          database: db.name,
        });
        atomicConfigFile(file, { migratedTo: db.name, credentialStorage: "macos-keychain" });
      }
    }
  }
}
