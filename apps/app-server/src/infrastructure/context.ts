import type { WorkspaceRecord } from "@code-workspace/contracts";
import { resolvePortablePath, scanWorkspacePaths, scanWorkspaces } from "@code-workspace/runtime";
import chokidar, { type FSWatcher } from "chokidar";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { JobQueue } from "../modules/jobs/queue.ts";
import {
  ensureConfig,
  getConfig,
  initializeCatalog,
  loadCatalog,
  setConfig,
} from "./config-store.ts";
import { migrateCredentials } from "./credential-store.ts";
import { backupDatabase, openDatabase, type WorkbenchDatabase } from "./database.ts";

export interface WorkbenchContextSettings {
  parentFolder: string;
  catalogFile: string;
  workspaceSources: string[];
  tools: Record<
    "vscode" | "cursor" | "idea" | "claude" | "codex" | "cursorCli" | "opencode",
    string
  >;
}

export interface WorkbenchContext {
  parent: string;
  dataDirectory: string;
  reportsDirectory: string;
  db: WorkbenchDatabase;
  queue: JobQueue;
  reindex(workspaceFiles?: string[]): {
    catalog: ReturnType<typeof loadCatalog>;
    workspaces: WorkspaceRecord[];
  };
  close(): Promise<void>;
}

export interface CreateWorkbenchContextOptions {
  central?: boolean;
  settings: WorkbenchContextSettings;
  /**
   * Where the SQLite file and its reports/backups live, when it is not <parentFolder>/.workbench.
   * A container mounts the database at a fixed path while the settings still record the
   * workspace root as the host's absolute path, so the stored parentFolder must not decide this.
   */
  dataDirectory?: string;
  watch?: boolean;
  openDatabase?: typeof openDatabase;
  backupDatabase?: typeof backupDatabase;
  watcherFactory?: typeof chokidar.watch;
}

function idFor(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 20);
}

function now(): string {
  return new Date().toISOString();
}

export async function createWorkbenchContext(
  options: CreateWorkbenchContextOptions,
): Promise<WorkbenchContext> {
  const { settings } = options;
  const parent = path.resolve(settings.parentFolder);
  const dataDirectory = path.resolve(options.dataDirectory ?? path.join(parent, ".workbench"));
  const reportsDirectory = path.join(dataDirectory, "reports");
  fs.mkdirSync(reportsDirectory, { recursive: true });
  const db = (options.openDatabase ?? openDatabase)(dataDirectory);
  let watcher: FSWatcher | undefined;
  let timer: NodeJS.Timeout | undefined;

  try {
    await (options.backupDatabase ?? backupDatabase)(db, dataDirectory);
    ensureConfig(db);
    if (!getConfig(db, "workbench")) setConfig(db, "workbench", settings);
    initializeCatalog(db, parent, settings.catalogFile);
    migrateCredentials(db);
    const queue = new JobQueue(db);

    const reindex = (workspaceFiles: string[] = []) => {
      const catalog = loadCatalog(db, parent);
      if (options.central && getConfig(db, "migration.central-index"))
        return { catalog, workspaces: [] };
      const indexed = [
        ...scanWorkspaces(parent),
        ...scanWorkspacePaths([...settings.workspaceSources, ...workspaceFiles]),
      ];
      const workspaces = [
        ...new Map(indexed.map((workspace) => [workspace.id, workspace])).values(),
      ];
      db.transaction(() => {
        const timestamp = now();
        for (const repo of catalog.repos) {
          const repoPath = resolvePortablePath(repo.path);
          const repositoryId = idFor(`${repo.alias}\0${repoPath}`);
          db.prepare(
            `
            INSERT INTO repositories(id, alias, canonical_path, subpath, source_hash, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(alias) DO UPDATE SET canonical_path=excluded.canonical_path,
              subpath=excluded.subpath, source_hash=excluded.source_hash, updated_at=excluded.updated_at
          `,
          ).run(
            repositoryId,
            repo.alias,
            repoPath,
            repo.subpath,
            idFor(JSON.stringify(repo)),
            timestamp,
          );
        }
        for (const workspace of workspaces) {
          db.prepare(
            `
            INSERT INTO workspaces(id, slug, workspace_file, description, mtime, snapshot_json, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET slug=excluded.slug, workspace_file=excluded.workspace_file,
              description=excluded.description, mtime=excluded.mtime,
              snapshot_json=excluded.snapshot_json, updated_at=excluded.updated_at
          `,
          ).run(
            workspace.id,
            workspace.slug,
            workspace.filePath,
            workspace.description,
            workspace.mtimeMs,
            JSON.stringify({ repositories: workspace.repositories }),
            timestamp,
          );
          db.prepare("DELETE FROM workspace_repositories WHERE workspace_id = ?").run(workspace.id);
          workspace.repositories.forEach((mounted, index) => {
            const folderPath = mounted.folderPath || "";
            let repository = db
              .prepare("SELECT id FROM repositories WHERE canonical_path = ? ORDER BY id LIMIT 1")
              .get(folderPath) as { id: string } | undefined;
            repository ||= db
              .prepare("SELECT id FROM repositories WHERE alias = ?")
              .get(mounted.alias) as { id: string } | undefined;
            if (!repository) {
              const repositoryId = idFor(mounted.alias + "\0" + folderPath);
              db.prepare(
                "INSERT INTO repositories(id, alias, canonical_path, subpath, source_hash, updated_at) VALUES (?, ?, ?, '', ?, ?)",
              ).run(repositoryId, mounted.alias, folderPath, "workspace-import", timestamp);
              repository = { id: repositoryId };
            }
            db.prepare(
              "INSERT INTO workspace_repositories(workspace_id, repository_id, mount_alias, folder_path, branch, from_ref, mode, path_exists, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            ).run(
              workspace.id,
              repository.id,
              mounted.alias,
              folderPath,
              mounted.branch || "",
              mounted.fromBranch || "",
              mounted.fromMode || "worktree",
              mounted.pathExists ? 1 : 0,
              index,
            );
          });
        }
        // 当前系统扫不到的本地 Workspace 保留下来，另一台系统上的目录记录还要用。
      })();
      return { catalog, workspaces };
    };

    reindex();
    if (options.central) setConfig(db, "migration.central-index", { at: now() });

    if (options.watch !== false && !options.central) {
      watcher = (options.watcherFactory ?? chokidar.watch)(parent, {
        depth: 2,
        ignoreInitial: true,
        ignored: [dataDirectory],
      });
      watcher.on("all", (_event, changedPath) => {
        const relative = path.relative(parent, changedPath);
        if (/^(cw-|requirements-).+\.code-workspace$/.test(relative.replaceAll(path.sep, "/"))) {
          clearTimeout(timer);
          timer = setTimeout(reindex, 500);
        }
      });
    }

    let closePromise: Promise<void> | undefined;
    return {
      parent,
      dataDirectory,
      reportsDirectory,
      db,
      queue,
      reindex,
      close() {
        if (!closePromise) {
          queue.seal();
          closePromise = (async () => {
            await queue.whenIdle();
            clearTimeout(timer);
            try {
              await watcher?.close();
            } finally {
              db.close();
            }
          })();
        }
        return closePromise;
      },
    };
  } catch (error) {
    clearTimeout(timer);
    try {
      await watcher?.close();
    } catch {
      // Preserve the initialization failure.
    }
    try {
      db.close();
    } catch {
      // Preserve the initialization failure.
    }
    throw error;
  }
}

export class WorkbenchSwitchingError extends Error {
  readonly code = "WORKBENCH_SWITCHING";

  constructor() {
    super("Workbench context is switching");
    this.name = "WorkbenchSwitchingError";
  }
}

export class WorkbenchClosedError extends Error {
  readonly code = "WORKBENCH_CLOSED";

  constructor() {
    super("Workbench context manager is closed");
    this.name = "WorkbenchClosedError";
  }
}

type WorkbenchContextFactory = (settings: WorkbenchContextSettings) => Promise<WorkbenchContext>;
type WorkbenchContextState = "open" | "switching" | "closing" | "closed";

export class WorkbenchContextManager {
  private active: WorkbenchContext;
  private readonly createContext: WorkbenchContextFactory;
  private state: WorkbenchContextState = "open";
  private switchOperation: Promise<WorkbenchContext> | undefined;
  private closePromise: Promise<void> | undefined;

  constructor(
    initial: WorkbenchContext,
    createContext: WorkbenchContextFactory = (settings) => createWorkbenchContext({ settings }),
  ) {
    this.active = initial;
    this.createContext = createContext;
  }

  current(): WorkbenchContext {
    return this.active;
  }

  forWrite(): WorkbenchContext {
    if (this.state === "closing" || this.state === "closed") throw new WorkbenchClosedError();
    if (this.state === "switching") throw new WorkbenchSwitchingError();
    return this.active;
  }

  switchTo(
    settings: WorkbenchContextSettings,
    persist: (settings: WorkbenchContextSettings) => void | Promise<void>,
  ): Promise<WorkbenchContext> {
    if (this.state === "closing" || this.state === "closed") {
      return Promise.reject(new WorkbenchClosedError());
    }
    if (this.state === "switching") return Promise.reject(new WorkbenchSwitchingError());
    this.state = "switching";
    const operation = this.performSwitch(settings, persist);
    this.switchOperation = operation;
    return operation;
  }

  private async performSwitch(
    settings: WorkbenchContextSettings,
    persist: (settings: WorkbenchContextSettings) => void | Promise<void>,
  ): Promise<WorkbenchContext> {
    const old = this.active;
    old.queue.pause();
    let candidate: WorkbenchContext | undefined;

    try {
      await old.queue.whenIdle();
      candidate = await this.createContext(settings);
      await persist(settings);
    } catch (error) {
      try {
        await candidate?.close();
      } catch {
        // Preserve the candidate creation or persistence failure.
      }
      if (this.state === "switching") {
        old.queue.resume();
        this.state = "open";
      }
      throw error;
    }

    if (this.state === "closing") candidate.queue.seal();
    this.active = candidate;
    if (this.state === "switching") this.state = "open";
    await old.close();
    return candidate;
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.state = "closing";
    this.active.queue.seal();
    const switching = this.switchOperation;
    this.closePromise = (async () => {
      try {
        try {
          await switching;
        } catch {
          // A failed switch leaves the old active context in place for closing.
        }
        this.active.queue.seal();
        await this.active.queue.whenIdle();
        await this.active.close();
      } finally {
        this.state = "closed";
      }
    })();
    return this.closePromise;
  }
}
