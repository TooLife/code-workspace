import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { runGit, tryGit } from "../git/commands.ts";
import { gitExecution } from "../git/context.ts";
import {
  backupPostgresBeforeMigration,
  startLocalSourceBackend,
  stopLocalSourceBackend,
  waitForBackendHealthy,
} from "./backend-topology.ts";
import { inspectTargetDiff } from "./schema-inspect.ts";
import { isValidReleaseTag } from "./semver.ts";
import type { BackendTopologyMode, UpdateDiffSummary, UpdateStage } from "./types.ts";

export type SubprocessSpec = {
  command: string;
  args: string[];
};

export type CommandRunner = (
  command: string,
  args: string[],
  options: {
    cwd: string;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    onLine?: (line: string) => void;
  },
) => Promise<string>;

export function resolveNpmInvocation(
  args: string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  execPath: string = process.execPath,
): SubprocessSpec {
  const npmExecPath = (env.npm_execpath || "").trim();
  if (npmExecPath && /\.(?:m?js|cjs)$/i.test(npmExecPath) && fs.existsSync(npmExecPath)) {
    return { command: execPath, args: [npmExecPath, ...args] };
  }
  const execDir = path.dirname(execPath);
  const candidates =
    platform === "win32"
      ? [path.join(execDir, "node_modules", "npm", "bin", "npm-cli.js")]
      : [
          path.resolve(execDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
          path.join(execDir, "node_modules", "npm", "bin", "npm-cli.js"),
        ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return { command: execPath, args: [candidate, ...args] };
    }
  }
  if (platform === "win32") {
    return { command: env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", "npm", ...args] };
  }
  return { command: "npm", args };
}

export function runSubprocess(
  command: string,
  args: string[],
  options: {
    cwd: string;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    onLine?: (line: string) => void;
  },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: options.env ?? process.env,
    });
    let output = "";
    let pendingOut = "";
    let pendingErr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
      reject(
        new Error(
          `命令执行超时（${Math.round((options.timeoutMs ?? 180_000) / 1000)}s）：${command} ${args.join(" ")}`,
        ),
      );
    }, options.timeoutMs ?? 180_000);
    timer.unref?.();

    const pushChunk = (chunk: string, isErr: boolean) => {
      output += chunk;
      if (output.length > 512 * 1024) {
        output = output.slice(-256 * 1024);
      }
      const next = (isErr ? pendingErr : pendingOut) + chunk;
      const lines = next.split(/[\r\n]+/);
      const tail = lines.pop() ?? "";
      if (isErr) pendingErr = tail;
      else pendingOut = tail;
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed) options.onLine?.(trimmed);
      }
    };

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => pushChunk(chunk, false));
    child.stderr?.on("data", (chunk: string) => pushChunk(chunk, true));

    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (pendingOut.trim()) options.onLine?.(pendingOut.trim());
      if (pendingErr.trim()) options.onLine?.(pendingErr.trim());
      if (timedOut) return;
      if (code !== 0) {
        const lastLines = output
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .slice(-6)
          .join(" | ");
        reject(
          new Error(
            `命令退出码 ${code ?? "unknown"}：${command} ${args.slice(0, 4).join(" ")}${lastLines ? ` — ${lastLines}` : ""}`,
          ),
        );
        return;
      }
      resolve(output);
    });
  });
}

async function execGit(
  repoRoot: string,
  args: string[],
  gitExe?: string,
  onLog?: (line: string) => void,
): Promise<string> {
  if (gitExe) {
    return await new Promise<string>((resolve, reject) => {
      gitExecution.run({ executable: gitExe }, () => {
        runGit(repoRoot, args, { timeoutMs: 120_000, onLog }).then(resolve, reject);
      });
    });
  }
  return await runGit(repoRoot, args, { timeoutMs: 120_000, onLog });
}

async function execTryGit(
  repoRoot: string,
  args: string[],
  gitExe?: string,
): Promise<string | undefined> {
  if (gitExe) {
    return await new Promise<string | undefined>((resolve, reject) => {
      gitExecution.run({ executable: gitExe }, () => {
        tryGit(repoRoot, args).then(resolve, reject);
      });
    });
  }
  return await tryGit(repoRoot, args);
}

export async function fetchAndInspectTag(options: {
  repoRoot: string;
  fetchTarget: string;
  targetTag: string;
  gitExe?: string;
  currentBranch: string | null;
  onLog?: (level: "info" | "warn" | "error", message: string) => void;
}): Promise<{ diff: UpdateDiffSummary; branchDiverged: boolean }> {
  if (!isValidReleaseTag(options.targetTag)) {
    throw new Error(`非法的目标发布标签：${options.targetTag}`);
  }
  const refSpec = `refs/tags/${options.targetTag}:refs/tags/${options.targetTag}`;
  options.onLog?.("info", `正在拉取发布标签 ${options.targetTag}（${options.fetchTarget}）…`);
  await execGit(
    options.repoRoot,
    ["fetch", "--force", options.fetchTarget, refSpec],
    options.gitExe,
    (line) => options.onLog?.("info", line),
  );
  const diff = await inspectTargetDiff({
    repoRoot: options.repoRoot,
    targetTag: options.targetTag,
    targetRef: `refs/tags/${options.targetTag}`,
    gitExe: options.gitExe,
  });

  let branchDiverged = false;
  if (options.currentBranch) {
    const ancestor = await execTryGit(
      options.repoRoot,
      ["merge-base", "--is-ancestor", "HEAD", diff.targetCommit],
      options.gitExe,
    );
    branchDiverged = ancestor === undefined;
  }

  return { diff, branchDiverged };
}

export type ExecuteUpdatePipelineOptions = {
  repoRoot: string;
  home: string;
  apiOrigin: string;
  targetTag: string;
  targetVersion: string;
  fromVersion: string;
  previousHead: string;
  previousBranch: string | null;
  diff: UpdateDiffSummary;
  branchDiverged: boolean;
  gitExe?: string;
  syncBackend: boolean;
  backendMode: BackendTopologyMode;
  backendPid: number | null;
  backendStartedAt: string | null;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  runCommand?: CommandRunner;
  onStage?: (stage: UpdateStage, message?: string) => void;
  onLog?: (level: "info" | "warn" | "error", message: string) => void;
  onBackupCreated?: (backupPath: string) => void;
  onMigrationsApplied?: (revisions: string[]) => void;
  backendSyncOverride?: (ctx: {
    diff: UpdateDiffSummary;
    repoRoot: string;
    onLog: (level: "info" | "warn" | "error", message: string) => void;
  }) => Promise<{ backupPath?: string; appliedMigrations: string[] }>;
};

export type ExecuteUpdatePipelineResult = {
  ok: boolean;
  rolledBack: boolean;
  error: string;
  rollbackError?: string;
  backupPath?: string;
  appliedMigrations: string[];
};

export async function executeUpdatePipeline(
  options: ExecuteUpdatePipelineOptions,
): Promise<ExecuteUpdatePipelineResult> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const runCmd = options.runCommand ?? runSubprocess;
  const log = (level: "info" | "warn" | "error", message: string) => {
    options.onLog?.(level, message);
  };

  if (options.branchDiverged) {
    const msg =
      "当前本地分支存在未推送提交或已偏离目标发布标签，为防止覆盖本地提交已中止自动更新。";
    log("error", msg);
    return { ok: false, rolledBack: false, error: msg, appliedMigrations: [] };
  }

  let headChanged = false;
  let depsTouched = false;
  let stoppedBackendInfo: { launchdLabel?: string; wasLaunchd: boolean } | null = null;
  let backupPath: string | undefined;
  let appliedMigrations: string[] = [];

  try {
    // 1. 更新本机 Git 仓库代码
    options.onStage?.("updating_code", `正在切换至 ${options.targetTag}…`);
    if (options.previousBranch) {
      await execGit(
        options.repoRoot,
        ["merge", "--ff-only", options.diff.targetCommit],
        options.gitExe,
        (line) => log("info", line),
      );
    } else {
      await execGit(
        options.repoRoot,
        ["checkout", "--detach", `refs/tags/${options.targetTag}`],
        options.gitExe,
        (line) => log("info", line),
      );
    }
    headChanged = true;
    log("info", `代码已更新至 ${options.targetTag}（${options.diff.targetCommit.slice(0, 7)}）`);

    // 2. 按需安装前端/客户端依赖
    if (options.diff.lockfileChanged) {
      options.onStage?.("installing_deps", "检测到依赖锁文件变更，正在执行 npm ci…");
      depsTouched = true;
      const npmCi = resolveNpmInvocation(["ci", "--no-audit", "--no-fund"], platform, env);
      await runCmd(npmCi.command, npmCi.args, {
        cwd: options.repoRoot,
        timeoutMs: 300_000,
        env,
        onLine: (line) => log("info", line),
      });
      log("info", "前端与客户端依赖安装完成");
    } else {
      log("info", "依赖锁文件未变更，跳过 npm ci");
    }

    // 3. 重新构建前端静态产物
    options.onStage?.("building_frontend", "正在构建前端静态产物（npm run build）…");
    const npmBuild = resolveNpmInvocation(["run", "build"], platform, env);
    await runCmd(npmBuild.command, npmBuild.args, {
      cwd: options.repoRoot,
      timeoutMs: 180_000,
      env,
      onLine: (line) => log("info", line),
    });
    log("info", "前端构建完成");

    // 4. 协同更新同机源码后端（严格置于前端构建与依赖安装之后，避免半截触碰数据库）
    const shouldSyncBackend =
      options.syncBackend && options.backendMode === "local_source" && options.diff.backendChanged;

    if (shouldSyncBackend) {
      options.onStage?.("syncing_backend", "正在同步同机源码后端依赖、表结构迁移并重启…");
      if (options.backendSyncOverride) {
        const synced = await options.backendSyncOverride({
          diff: options.diff,
          repoRoot: options.repoRoot,
          onLog: log,
        });
        backupPath = synced.backupPath;
        if (backupPath) options.onBackupCreated?.(backupPath);
        appliedMigrations = synced.appliedMigrations;
        if (appliedMigrations.length > 0) options.onMigrationsApplied?.(appliedMigrations);
      } else {
        const backendDir = path.join(options.repoRoot, "backend");
        if (options.diff.uvLockChanged) {
          log("info", "检测到后端依赖变更，正在执行 uv sync --frozen…");
          await runCmd("uv", ["sync", "--frozen"], {
            cwd: backendDir,
            timeoutMs: 180_000,
            env,
            onLine: (line) => log("info", line),
          });
        }

        if (options.diff.migrations.length > 0) {
          log(
            "info",
            `检测到 ${options.diff.migrations.length} 个 Alembic 表结构迁移脚本，先尝试备份再停旧后端执行原子迁移…`,
          );
          backupPath = await backupPostgresBeforeMigration({
            repoRoot: options.repoRoot,
            home: options.home,
            fromVersion: options.fromVersion,
            toVersion: options.targetVersion,
            onLog: log,
          });
          if (backupPath) options.onBackupCreated?.(backupPath);
        }

        if (options.backendPid !== null) {
          stoppedBackendInfo = await stopLocalSourceBackend({
            pid: options.backendPid,
            platform,
            onLog: log,
          });
        }

        if (options.diff.migrations.length > 0) {
          log("info", "正在单事务执行数据库表结构迁移（uv run alembic upgrade head）…");
          await runCmd("uv", ["run", "alembic", "upgrade", "head"], {
            cwd: backendDir,
            timeoutMs: 120_000,
            env,
            onLine: (line) => log("info", line),
          });
          appliedMigrations = options.diff.migrations.map((item) => item.revision);
          options.onMigrationsApplied?.(appliedMigrations);
          log("info", `表结构迁移完成：${appliedMigrations.join(", ")}`);
        }

        await startLocalSourceBackend({
          repoRoot: options.repoRoot,
          apiOrigin: options.apiOrigin,
          home: options.home,
          platform,
          launchdLabel: stoppedBackendInfo?.launchdLabel,
          env,
          onLog: log,
        });
        stoppedBackendInfo = null;

        const healthy = await waitForBackendHealthy({
          apiOrigin: options.apiOrigin,
          oldStartedAt: options.backendStartedAt,
          targetVersion: options.targetVersion,
          timeoutMs: 15_000,
        });
        if (!healthy.ok) {
          log(
            "warn",
            "同机后端重启后 15 秒内未返回新版健康状态，请稍后在设置页确认后端版本或查看 ~/.cwm-client/logs/backend-updater.log",
          );
        } else {
          log(
            "info",
            `同机后端已就绪（版本 v${healthy.version || options.targetVersion}，迁移状态：${healthy.schemaStatus || "unknown"}）`,
          );
        }
      }
    } else if (options.diff.backendChanged) {
      log(
        "warn",
        `本次版本包含后端变更${options.diff.migrations.length > 0 ? `及 ${options.diff.migrations.length} 个表结构迁移` : ""}，当前后端为 ${options.backendMode} 模式，已跳过后端自动变更，请在服务端同步升级。`,
      );
    }

    return {
      ok: true,
      rolledBack: false,
      error: "",
      ...(backupPath ? { backupPath } : {}),
      appliedMigrations,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log("error", `更新过程出错：${message}`);
    let rolledBack = false;
    let rollbackError: string | undefined;

    if (headChanged && options.previousHead) {
      log("warn", `正在自动回滚本机仓库至更新前提交 ${options.previousHead.slice(0, 7)}…`);
      try {
        if (options.previousBranch) {
          await execGit(
            options.repoRoot,
            ["reset", "--hard", options.previousHead],
            options.gitExe,
            (line) => log("info", line),
          );
        } else {
          await execGit(
            options.repoRoot,
            ["checkout", "--detach", options.previousHead],
            options.gitExe,
            (line) => log("info", line),
          );
        }
        if (depsTouched) {
          const npmCi = resolveNpmInvocation(["ci", "--no-audit", "--no-fund"], platform, env);
          await runCmd(npmCi.command, npmCi.args, {
            cwd: options.repoRoot,
            timeoutMs: 300_000,
            env,
            onLine: (line) => log("info", line),
          }).catch(() => undefined);
        }
        const npmBuild = resolveNpmInvocation(["run", "build"], platform, env);
        await runCmd(npmBuild.command, npmBuild.args, {
          cwd: options.repoRoot,
          timeoutMs: 180_000,
          env,
          onLine: (line) => log("info", line),
        }).catch(() => undefined);
        if (stoppedBackendInfo && !stoppedBackendInfo.wasLaunchd) {
          await startLocalSourceBackend({
            repoRoot: options.repoRoot,
            apiOrigin: options.apiOrigin,
            home: options.home,
            platform,
            env,
            onLog: log,
          }).catch(() => undefined);
        }
        rolledBack = true;
        log("warn", `已成功回滚至 ${options.fromVersion}（${options.previousHead.slice(0, 7)}）`);
      } catch (rbError) {
        rollbackError = rbError instanceof Error ? rbError.message : String(rbError);
        log("error", `自动回滚失败：${rollbackError}`);
      }
    }

    return {
      ok: false,
      rolledBack,
      error: message,
      ...(rollbackError ? { rollbackError } : {}),
      ...(backupPath ? { backupPath } : {}),
      appliedMigrations,
    };
  }
}
