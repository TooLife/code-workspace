import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { isNewerVersion } from "./semver.ts";
import type { BackendSchemaStatus, BackendTopologyMode, BackendVersionStatus } from "./types.ts";

const execFileAsync = promisify(execFile);

type BackendVersionApiResponse = {
  version?: string;
  commit?: string;
  runtime_mode?: string;
  repo_root?: string;
  pid?: number | null;
  started_at?: string;
  alembic_current?: string | null;
  alembic_head?: string | null;
  schema_status?: string;
};

export function isLoopbackOrigin(apiOrigin: string): boolean {
  try {
    const parsed = new URL(apiOrigin);
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

export function isLocalMachineOrigin(
  apiOrigin: string,
  machineHostname: string = os.hostname(),
): boolean {
  if (isLoopbackOrigin(apiOrigin)) return true;
  try {
    const parsed = new URL(apiOrigin);
    const host = parsed.hostname.toLowerCase();
    const localName = machineHostname.trim().toLowerCase();
    if (!localName) return false;
    const bare = localName.replace(/\.local$/i, "");
    return host === localName || host === bare || host === `${bare}.local`;
  } catch {
    return false;
  }
}

export function normalizeComparablePath(
  target: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const trimmed = target.trim();
  if (!trimmed) return "";
  let resolved = trimmed;
  try {
    resolved = fs.existsSync(trimmed) ? fs.realpathSync(trimmed) : path.resolve(trimmed);
  } catch {
    resolved = path.resolve(trimmed);
  }
  const normalized = resolved.replace(/[\\/]+$/, "");
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

function normalizeSchemaStatus(value?: string): BackendSchemaStatus {
  if (value === "up_to_date" || value === "pending_migration") return value;
  return "unknown";
}

export async function probeBackendTopology(options: {
  apiOrigin: string;
  apiHeaders?: Record<string, string>;
  clientRepoRoot: string;
  clientVersion: string;
  fetchImpl?: typeof fetch;
  platform?: NodeJS.Platform;
  isPidAlive?: (pid: number) => boolean;
  timeoutMs?: number;
}): Promise<BackendVersionStatus> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const platform = options.platform ?? process.platform;
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const loopback = isLocalMachineOrigin(options.apiOrigin);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 3000);
  timer.unref?.();

  try {
    const url = new URL("/api/system/version", options.apiOrigin).toString();
    const response = await fetchImpl(url, {
      method: "GET",
      ...(options.apiHeaders ? { headers: options.apiHeaders } : {}),
      signal: controller.signal,
    });
    if (!response.ok) {
      // 老版本后端可能尚未提供 /api/system/version，再补查 /health 判断是否可达
      const healthRes = await fetchImpl(new URL("/health", options.apiOrigin).toString(), {
        method: "GET",
        signal: controller.signal,
      }).catch(() => null);
      if (healthRes?.ok) {
        return {
          reachable: true,
          mode: loopback ? "unknown" : "remote",
          version: null,
          commit: null,
          pid: null,
          repoRoot: "",
          startedAt: null,
          alembicCurrent: null,
          alembicHead: null,
          schemaStatus: "unknown",
          versionMismatch: true,
          willSyncBackend: false,
          upgradeHint:
            "服务端尚未升级到支持版本自报的新版本，请按部署方式手动更新后端并执行 make migrate。",
        };
      }
      return unreachableBackendStatus();
    }

    const body = (await response.json()) as BackendVersionApiResponse;
    const backendVersion =
      typeof body.version === "string" && body.version.trim() ? body.version.trim() : null;
    const backendCommit =
      typeof body.commit === "string" && body.commit.trim() ? body.commit.trim() : null;
    const runtimeMode = body.runtime_mode === "docker" ? "docker" : "source";
    const backendRepoRoot = typeof body.repo_root === "string" ? body.repo_root.trim() : "";
    const backendPid = typeof body.pid === "number" && Number.isInteger(body.pid) ? body.pid : null;
    const startedAt = typeof body.started_at === "string" ? body.started_at : null;
    const alembicCurrent =
      typeof body.alembic_current === "string" && body.alembic_current.trim()
        ? body.alembic_current.trim()
        : null;
    const alembicHead =
      typeof body.alembic_head === "string" && body.alembic_head.trim()
        ? body.alembic_head.trim()
        : null;
    const schemaStatus = normalizeSchemaStatus(body.schema_status);

    let mode: BackendTopologyMode = "remote";
    if (loopback && runtimeMode === "docker") {
      mode = "docker_local";
    } else if (
      loopback &&
      runtimeMode === "source" &&
      backendRepoRoot &&
      backendPid !== null &&
      normalizeComparablePath(backendRepoRoot, platform) ===
        normalizeComparablePath(options.clientRepoRoot, platform) &&
      isPidAlive(backendPid)
    ) {
      mode = "local_source";
    } else if (!loopback) {
      mode = "remote";
    } else {
      mode = "unknown";
    }

    const versionMismatch = Boolean(
      backendVersion &&
      options.clientVersion &&
      (isNewerVersion(options.clientVersion, backendVersion) ||
        isNewerVersion(backendVersion, options.clientVersion)),
    );

    const upgradeHint =
      mode === "local_source"
        ? "检测到同机源码后端，更新时可自动同步依赖、执行 Alembic 表结构迁移并重启服务端。"
        : mode === "docker_local"
          ? "后端运行在本机 Docker 容器中，客户端不会直接操作容器；如需更新服务端请执行：docker compose -f deploy/docker-compose.yml pull && docker compose -f deploy/docker-compose.yml up -d && make migrate"
          : mode === "remote"
            ? "后端运行在远程服务端机器，客户端仅更新本机；如目标版本含后端或表结构变更，请同步升级服务端并执行 make migrate。"
            : "无法确认后端是否与本机客户端共享源码目录，更新时仅更新客户端；如有后端变更请手动同步服务端。";

    return {
      reachable: true,
      mode,
      version: backendVersion,
      commit: backendCommit,
      pid: backendPid,
      repoRoot: backendRepoRoot,
      startedAt,
      alembicCurrent,
      alembicHead,
      schemaStatus,
      versionMismatch,
      willSyncBackend: mode === "local_source",
      upgradeHint,
    };
  } catch {
    return unreachableBackendStatus();
  } finally {
    clearTimeout(timer);
  }
}

function unreachableBackendStatus(): BackendVersionStatus {
  return {
    reachable: false,
    mode: "unknown",
    version: null,
    commit: null,
    pid: null,
    repoRoot: "",
    startedAt: null,
    alembicCurrent: null,
    alembicHead: null,
    schemaStatus: "unknown",
    versionMismatch: false,
    willSyncBackend: false,
    upgradeHint: "当前无法连接后端服务，本次仅更新本机客户端。",
  };
}

export function resolvePostgresDsn(repoRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = (env.POSTGRES_DSN || env.CWM_POSTGRES_DSN || "").trim();
  if (fromEnv) return fromEnv;
  const envFile = path.join(repoRoot, ".env");
  if (fs.existsSync(envFile)) {
    try {
      const text = fs.readFileSync(envFile, "utf8");
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) continue;
        const match = /^(?:POSTGRES_DSN|CWM_POSTGRES_DSN)\s*=\s*(.+)$/.exec(line);
        if (!match) continue;
        return match[1].trim().replace(/^['"]|['"]$/g, "");
      }
    } catch {
      // ignore unreadable .env
    }
  }
  return "postgresql+asyncpg://postgres:postgres@127.0.0.1:5433/cwm";
}

function toLibpqDsn(sqlalchemyDsn: string): string {
  return sqlalchemyDsn
    .replace(/^postgresql\+asyncpg:\/\//i, "postgresql://")
    .replace(/^postgresql\+psycopg:\/\//i, "postgresql://");
}

export async function backupPostgresBeforeMigration(options: {
  repoRoot: string;
  home: string;
  fromVersion: string;
  toVersion: string;
  onLog?: (level: "info" | "warn" | "error", message: string) => void;
}): Promise<string | undefined> {
  const dsn = resolvePostgresDsn(options.repoRoot);
  if (!/^postgresql/i.test(dsn)) {
    options.onLog?.("info", "当前数据库非 PostgreSQL，跳过 pg_dump 逻辑备份");
    return undefined;
  }
  const libpqDsn = toLibpqDsn(dsn);
  const backupsDir = path.join(options.home, "backups");
  fs.mkdirSync(backupsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const safeFrom = options.fromVersion.replace(/[^A-Za-z0-9._-]/g, "_");
  const safeTo = options.toVersion.replace(/[^A-Za-z0-9._-]/g, "_");
  const targetFile = path.join(backupsDir, `before-upgrade-${safeFrom}-to-${safeTo}-${stamp}.sql`);

  try {
    await execFileAsync("pg_dump", ["--no-owner", "--no-privileges", "-f", targetFile, libpqDsn], {
      timeout: 60_000,
      windowsHide: true,
    });
    options.onLog?.("info", `已通过 pg_dump 创建升级前数据库备份：${targetFile}`);
    return targetFile;
  } catch {
    if (fs.existsSync(targetFile)) {
      try {
        fs.unlinkSync(targetFile);
      } catch {
        // ignore cleanup error
      }
    }
  }

  // 回退尝试通过本机开发态 docker compose postgres 容器导出逻辑备份
  const devCompose = path.join(options.repoRoot, "deploy", "docker-compose.dev.yml");
  if (fs.existsSync(devCompose)) {
    try {
      const { stdout } = await execFileAsync(
        "docker",
        ["compose", "-f", devCompose, "exec", "-T", "postgres", "pg_dump", "-U", "postgres", "cwm"],
        {
          timeout: 60_000,
          maxBuffer: 64 * 1024 * 1024,
          windowsHide: true,
        },
      );
      if (stdout.trim()) {
        fs.writeFileSync(targetFile, stdout, "utf8");
        options.onLog?.("info", `已通过本机开发容器创建升级前数据库备份：${targetFile}`);
        return targetFile;
      }
    } catch {
      // fall through to honest notice
    }
  }

  options.onLog?.(
    "warn",
    "本机未检测到可用 pg_dump 或开发容器，已跳过物理备份；Alembic 迁移仍由 PostgreSQL 单事务原子回滚保护。",
  );
  return undefined;
}

export async function findMacosLaunchdLabelByPid(pid: number): Promise<string | undefined> {
  if (process.platform !== "darwin" || !Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    const { stdout } = await execFileAsync("launchctl", ["list"], {
      timeout: 3000,
      encoding: "utf8",
    });
    for (const line of stdout.split(/\r?\n/)) {
      const match = /^(\d+)\s+\S+\s+(\S+)$/.exec(line.trim());
      if (match && Number(match[1]) === pid) {
        return match[2];
      }
    }
  } catch {
    // ignore launchctl inspection errors
  }
  return undefined;
}

async function waitPidExited(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!defaultIsPidAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return !defaultIsPidAlive(pid);
}

export async function stopLocalSourceBackend(options: {
  pid: number;
  platform?: NodeJS.Platform;
  onLog?: (level: "info" | "warn" | "error", message: string) => void;
}): Promise<{ launchdLabel?: string; wasLaunchd: boolean }> {
  const platform = options.platform ?? process.platform;
  if (platform === "darwin") {
    const label = await findMacosLaunchdLabelByPid(options.pid);
    if (label) {
      // launchd 若配 KeepAlive，直接杀进程会被立即拉起；因此在迁移前由 launchd 控制保持重启语义，
      // 这里记录 label，迁移完成后通过 launchctl kickstart -k 原子重启至新代码。
      options.onLog?.(
        "info",
        `检测到本机后端由 launchd 托管（${label}），迁移完成后将执行平滑重启`,
      );
      return { launchdLabel: label, wasLaunchd: true };
    }
  }

  options.onLog?.("info", `正在停止旧版同机后端进程（PID ${options.pid}）…`);
  if (platform === "win32") {
    try {
      await execFileAsync("taskkill", ["/PID", String(options.pid), "/T", "/F"], {
        timeout: 10_000,
        windowsHide: true,
      });
    } catch {
      try {
        process.kill(options.pid, "SIGTERM");
      } catch {
        // already exited
      }
    }
  } else {
    try {
      process.kill(options.pid, "SIGTERM");
    } catch {
      // already exited
    }
    const exited = await waitPidExited(options.pid, 6000);
    if (!exited) {
      try {
        process.kill(options.pid, "SIGKILL");
      } catch {
        // already exited
      }
    }
  }
  await waitPidExited(options.pid, 4000);
  return { wasLaunchd: false };
}

export async function startLocalSourceBackend(options: {
  repoRoot: string;
  apiOrigin: string;
  home: string;
  platform?: NodeJS.Platform;
  launchdLabel?: string;
  env?: NodeJS.ProcessEnv;
  onLog?: (level: "info" | "warn" | "error", message: string) => void;
}): Promise<void> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const customCmd = (env.CWM_BACKEND_RESTART_CMD || "").trim();
  if (customCmd) {
    options.onLog?.("info", "正在执行自定义后端重启指令（CWM_BACKEND_RESTART_CMD）…");
    const shellExe = platform === "win32" ? env.ComSpec || "cmd.exe" : "/bin/sh";
    const shellArgs = platform === "win32" ? ["/d", "/s", "/c", customCmd] : ["-lc", customCmd];
    await execFileAsync(shellExe, shellArgs, {
      cwd: options.repoRoot,
      timeout: 30_000,
      windowsHide: true,
    });
    return;
  }

  if (platform === "darwin" && options.launchdLabel) {
    const uid = typeof process.getuid === "function" ? process.getuid() : 501;
    const target = `gui/${uid}/${options.launchdLabel}`;
    options.onLog?.("info", `正在通过 launchctl 重启本机后端（${target}）…`);
    await execFileAsync("launchctl", ["kickstart", "-k", target], { timeout: 15_000 });
    return;
  }

  let host = "0.0.0.0";
  let port = "8000";
  try {
    const parsed = new URL(options.apiOrigin);
    if (parsed.port) port = parsed.port;
    if (parsed.hostname && parsed.hostname !== "localhost") host = parsed.hostname;
  } catch {
    // keep defaults
  }

  const backendDir = path.join(options.repoRoot, "backend");
  const logsDir = path.join(options.home, "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const logFile = path.join(logsDir, "backend-updater.log");
  const outFd = fs.openSync(logFile, "a");

  options.onLog?.("info", `正在启动新版同机后端（uvicorn ${host}:${port}）…`);
  try {
    const child = spawn("uv", ["run", "uvicorn", "app.main:app", "--host", host, "--port", port], {
      cwd: backendDir,
      detached: true,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", outFd, outFd],
      env: { ...env },
    });
    child.unref();
  } finally {
    fs.closeSync(outFd);
  }
}

export async function waitForBackendHealthy(options: {
  apiOrigin: string;
  oldStartedAt?: string | null;
  targetVersion?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; version?: string; schemaStatus?: string }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const deadline = Date.now() + (options.timeoutMs ?? 15_000);
  const url = new URL("/api/system/version", options.apiOrigin).toString();
  while (Date.now() < deadline) {
    try {
      const res = await fetchImpl(url, { method: "GET" });
      if (res.ok) {
        const body = (await res.json()) as BackendVersionApiResponse;
        const restarted =
          !options.oldStartedAt || (body.started_at && body.started_at !== options.oldStartedAt);
        const versionMatched = !options.targetVersion || body.version === options.targetVersion;
        if (restarted && versionMatched) {
          return {
            ok: true,
            version: body.version,
            schemaStatus: body.schema_status,
          };
        }
      }
    } catch {
      // backend still restarting
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return { ok: false };
}
