import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runGit, tryGit } from "../git/commands.ts";
import { gitExecution } from "../git/context.ts";
import { DEFAULT_UPDATE_REPO } from "./github.ts";
import type { RestartMode, UpdateIssue, UpdatePreflightResult } from "./types.ts";

export function resolveDefaultRepoRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  let cursor = path.resolve(here, "../../../..");
  for (let i = 0; i < 6; i += 1) {
    if (
      fs.existsSync(path.join(cursor, "package.json")) &&
      fs.existsSync(path.join(cursor, "frontend"))
    ) {
      return cursor;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return path.resolve(here, "../../../..");
}

export function readInstalledVersion(repoRoot: string): string {
  const pkgPath = path.join(repoRoot, "package.json");
  if (!fs.existsSync(pkgPath)) return "0.0.0";
  try {
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: unknown };
    const version = typeof parsed.version === "string" ? parsed.version.trim() : "";
    return version || "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export function normalizeGitHubSlugFromUrl(remoteUrl: string): string {
  const raw = remoteUrl.trim();
  if (!raw) return "";
  const sshMatch = /^[^@\s]+@github\.com:([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(raw);
  if (sshMatch) return sshMatch[1].toLowerCase();
  try {
    const parsed = new URL(raw);
    if (parsed.hostname.toLowerCase() !== "github.com") return "";
    const cleaned = parsed.pathname
      .replace(/^\/+/, "")
      .replace(/\.git$/i, "")
      .replace(/\/+$/, "");
    return cleaned.toLowerCase();
  } catch {
    return "";
  }
}

export function resolveLaunchdServiceLabel(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== "darwin") return undefined;
  const label = (env.XPC_SERVICE_NAME || "").trim();
  if (!label || label === "0" || label.startsWith("application.")) return undefined;
  return label;
}

export function detectRestartMode(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): RestartMode {
  const override = (env.CWM_RESTART_MODE || "").trim().toLowerCase();
  if (
    override === "launcher" ||
    override === "launchd" ||
    override === "detached" ||
    override === "dev_watch"
  ) {
    return override;
  }
  if (env.npm_lifecycle_event === "dev:client" || env.CWM_DEV_WATCH === "1") {
    return "dev_watch";
  }
  if (env.CWM_SUPERVISED === "1") {
    return "launcher";
  }
  if (resolveLaunchdServiceLabel(env, platform)) {
    return "launchd";
  }
  return "detached";
}

async function execGit(repoRoot: string, args: string[], gitExe?: string): Promise<string> {
  if (gitExe) {
    return await new Promise<string>((resolve, reject) => {
      gitExecution.run({ executable: gitExe }, () => {
        runGit(repoRoot, args, { timeoutMs: 15_000 }).then(resolve, reject);
      });
    });
  }
  return await runGit(repoRoot, args, { timeoutMs: 15_000 });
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

export async function resolveGitHubRemote(options: {
  repoRoot: string;
  repoSlug?: string;
  gitExe?: string;
}): Promise<{ remoteName: string; fetchTarget: string; remoteUrl: string }> {
  const repoSlug = (options.repoSlug || DEFAULT_UPDATE_REPO).toLowerCase();
  const fallbackUrl = `https://github.com/${options.repoSlug || DEFAULT_UPDATE_REPO}.git`;
  const output = (await execTryGit(options.repoRoot, ["remote", "-v"], options.gitExe)) || "";
  const candidates: Array<{ name: string; url: string }> = [];
  const seen = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    const match = /^(\S+)\s+(\S+)\s+\(fetch\)$/.exec(line.trim());
    if (!match) continue;
    const [, name, url] = match;
    if (seen.has(name)) continue;
    seen.add(name);
    candidates.push({ name, url });
  }
  const exact = candidates.find((item) => normalizeGitHubSlugFromUrl(item.url) === repoSlug);
  if (exact) {
    return { remoteName: exact.name, fetchTarget: exact.name, remoteUrl: exact.url };
  }
  return { remoteName: "", fetchTarget: fallbackUrl, remoteUrl: fallbackUrl };
}

export async function runUpdatePreflight(options: {
  repoRoot: string;
  repoSlug?: string;
  gitExe?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): Promise<UpdatePreflightResult> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const repoRoot = options.repoRoot;
  const currentVersion = readInstalledVersion(repoRoot);
  const restartMode = detectRestartMode(env, platform);
  const launchdLabel =
    restartMode === "launchd" ? resolveLaunchdServiceLabel(env, platform) : undefined;
  const blockers: UpdateIssue[] = [];
  const warnings: UpdateIssue[] = [];

  if (restartMode === "dev_watch") {
    blockers.push({
      code: "DEV_WATCH_MODE",
      message:
        "当前处于开发热重载模式（dev:client / tsx watch），自动更新会被热重载中断；请改用 npm start 运行或手动拉取更新。",
    });
  }

  let isGitRepo = false;
  let currentCommit = "";
  let currentBranch: string | null = null;
  let gitRemote = "";
  let gitRemoteUrl = `https://github.com/${options.repoSlug || DEFAULT_UPDATE_REPO}.git`;

  try {
    const inside = (
      await execGit(repoRoot, ["rev-parse", "--is-inside-work-tree"], options.gitExe)
    ).trim();
    isGitRepo = inside === "true";
  } catch {
    isGitRepo = false;
  }

  if (!isGitRepo) {
    blockers.push({
      code: "NOT_A_GIT_REPO",
      message: "当前运行目录不是有效的 Git 仓库，无法执行本机原地更新。",
    });
  } else {
    currentCommit =
      (await execTryGit(repoRoot, ["rev-parse", "--short", "HEAD"], options.gitExe))?.trim() || "";
    const branch = (
      await execTryGit(repoRoot, ["symbolic-ref", "--short", "HEAD"], options.gitExe)
    )?.trim();
    currentBranch = branch || null;

    const remoteInfo = await resolveGitHubRemote({
      repoRoot,
      repoSlug: options.repoSlug,
      gitExe: options.gitExe,
    });
    gitRemote = remoteInfo.remoteName;
    gitRemoteUrl = remoteInfo.remoteUrl;

    // 仅检查已跟踪文件的改动，忽略未跟踪的本机辅助文件；同时保证失败回滚 git reset --hard 绝对安全
    const porcelain =
      (await execTryGit(
        repoRoot,
        ["status", "--porcelain", "--untracked-files=no"],
        options.gitExe,
      )) || "";
    const dirtyLines = porcelain
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (dirtyLines.length > 0) {
      blockers.push({
        code: "DIRTY_WORKTREE",
        message: `检测到本机安装目录存在 ${dirtyLines.length} 项未提交修改，为保护本地代码已暂停自动更新；请先提交、暂存或还原后再试。`,
        details: dirtyLines.slice(0, 8),
      });
    }
  }

  return {
    canAutoUpdate: blockers.length === 0,
    isGitRepo,
    repoRoot,
    currentVersion,
    currentCommit,
    currentBranch,
    gitRemote,
    gitRemoteUrl,
    restartMode,
    ...(launchdLabel ? { launchdLabel } : {}),
    blockers,
    warnings,
  };
}
