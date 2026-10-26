import {
  loadCatalog as legacyCatalog,
  loadWorkbenchSettings as legacySettings,
  type Catalog,
  type WorkbenchSettings,
} from "@code-workspace/runtime";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { WorkbenchDatabase } from "./database.ts";

export function ensureConfig(db: WorkbenchDatabase) {
  db.exec(
    `CREATE TABLE IF NOT EXISTS application_settings(key TEXT PRIMARY KEY,value_json TEXT NOT NULL,updated_at TEXT NOT NULL);CREATE TABLE IF NOT EXISTS repository_catalog(alias TEXT PRIMARY KEY,path TEXT NOT NULL,subpath TEXT NOT NULL DEFAULT '',last_form_branch TEXT NOT NULL DEFAULT '',last_from_mode TEXT NOT NULL DEFAULT 'worktree');`,
  );
}
export function getConfig<T>(db: WorkbenchDatabase, key: string): T | undefined {
  const row = db.prepare("SELECT value_json FROM application_settings WHERE key=?").get(key) as
    { value_json: string } | undefined;
  return row ? JSON.parse(row.value_json) : undefined;
}
export function setConfig(db: WorkbenchDatabase, key: string, value: unknown) {
  db.prepare(
    "INSERT INTO application_settings(key,value_json,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at",
  ).run(key, JSON.stringify(value), new Date().toISOString());
}
export function atomicConfigFile(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(temp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}
function readPointer(file: string): { database?: string } {
  if (!fs.existsSync(file)) return {};
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw new Error("启动配置无法读取，请恢复配置备份，未覆盖原文件");
  }
}
function connect(file: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma("busy_timeout = 5000");
  db.pragma("journal_mode = WAL");
  ensureConfig(db);
  try {
    fs.chmodSync(file, 0o600);
  } catch {}
  return db;
}
function completeTools(settings: WorkbenchSettings): WorkbenchSettings {
  const tools = settings.tools as Partial<WorkbenchSettings["tools"]>;
  return {
    ...settings,
    tools: {
      vscode: tools.vscode ?? "",
      cursor: tools.cursor ?? "",
      idea: tools.idea ?? "",
      claude: tools.claude ?? "",
      codex: tools.codex ?? "",
      cursorCli: tools.cursorCli ?? "",
      opencode: tools.opencode ?? "",
    },
  };
}
/**
 * Directory holding workbench.sqlite and its backups/reports.
 *
 * Normally <parentFolder>/.workbench, but the settings row records the workspace root as the
 * host's absolute path, so a container that mounts the database elsewhere must take this from
 * the pointer file instead of recomputing it from parentFolder.
 */
export function workbenchDataDirectory(file: string, fallbackParent: string): string {
  const pointer = readPointer(file);
  if (pointer.database) return path.dirname(pointer.database);
  return path.join(path.resolve(legacySettings(file, fallbackParent).parentFolder), ".workbench");
}

export function loadWorkbenchSettings(file: string, fallbackParent: string): WorkbenchSettings {
  const pointer = readPointer(file);
  if (pointer.database) {
    if (!path.isAbsolute(pointer.database) || !fs.existsSync(pointer.database))
      throw new Error("配置数据库不存在，请恢复数据库或修正启动配置");
    const db = connect(pointer.database);
    try {
      const settings = getConfig<WorkbenchSettings>(db, "workbench");
      if (!settings) throw new Error("数据库缺少工作台配置");
      return completeTools(settings);
    } finally {
      db.close();
    }
  }
  const legacy = legacySettings(file, fallbackParent),
    database = path.join(legacy.parentFolder, ".workbench", "workbench.sqlite"),
    db = connect(database);
  try {
    const settings = completeTools(getConfig<WorkbenchSettings>(db, "workbench") || legacy);
    db.transaction(() => {
      setConfig(db, "workbench", settings);
      setConfig(db, "migration.workbench", { source: file, at: new Date().toISOString() });
    })();
    if (fs.existsSync(file)) fs.copyFileSync(file, file + ".before-database-" + Date.now());
    atomicConfigFile(file, { database });
    return settings;
  } finally {
    db.close();
  }
}
export function saveWorkbenchSettings(file: string, settings: WorkbenchSettings) {
  const pointer = readPointer(file),
    database = path.join(settings.parentFolder, ".workbench", "workbench.sqlite"),
    db = connect(database);
  try {
    let inherited: Array<{ key: string; value_json: string }> = [];
    if (pointer.database && pointer.database !== database) {
      const old = connect(pointer.database);
      try {
        inherited = old
          .prepare(
            "SELECT key,value_json FROM application_settings WHERE key IN ('ai','notifications')",
          )
          .all() as typeof inherited;
      } finally {
        old.close();
      }
    }
    db.transaction(() => {
      for (const row of inherited)
        if (!getConfig(db, row.key)) setConfig(db, row.key, JSON.parse(row.value_json));
      setConfig(db, "workbench", settings);
    })();
    atomicConfigFile(file, { database });
  } finally {
    db.close();
  }
}
export function initializeCatalog(db: WorkbenchDatabase, parent: string, source: string) {
  ensureConfig(db);
  if (getConfig(db, "migration.catalog")) return;
  const catalog = legacyCatalog(parent, "origin/main", source);
  db.transaction(() => {
    saveCatalog(db, catalog);
    setConfig(db, "migration.catalog", { source, at: new Date().toISOString() });
  })();
  // The legacy YAML remains a backup, never an active source after migration.
}
export function loadCatalog(db: WorkbenchDatabase, parent: string): Catalog {
  return {
    parent,
    base: getConfig<{ base: string }>(db, "catalog")?.base || "origin/main",
    repos: db
      .prepare(
        "SELECT alias,path,subpath,last_form_branch AS lastFormBranch,last_from_mode AS lastFromMode FROM repository_catalog ORDER BY alias",
      )
      .all() as Catalog["repos"],
  };
}
export function saveCatalog(db: WorkbenchDatabase, catalog: Catalog) {
  db.transaction(() => {
    db.prepare("DELETE FROM repository_catalog").run();
    const insert = db.prepare(
      "INSERT INTO repository_catalog(alias,path,subpath,last_form_branch,last_from_mode) VALUES (?,?,?,?,?)",
    );
    for (const repo of catalog.repos)
      insert.run(
        repo.alias,
        repo.path,
        repo.subpath || "",
        repo.lastFormBranch || "",
        repo.lastFromMode || "worktree",
      );
    setConfig(db, "catalog", { base: catalog.base });
  })();
}
export function migratedConfig<T>(file: string, key: string): T | undefined {
  if (!fs.existsSync(file)) return undefined;
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!raw.migratedTo) return raw;
  const source = new Database(raw.migratedTo, { readonly: true, fileMustExist: true });
  try {
    const value = getConfig<T>(source, key);
    if (!value) throw new Error("迁移来源数据库缺少配置");
    return value;
  } finally {
    source.close();
  }
}
