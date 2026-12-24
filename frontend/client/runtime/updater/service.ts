import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  executeUpdatePipeline,
  fetchAndInspectTag,
  type CommandRunner,
  type ExecuteUpdatePipelineOptions,
} from "./apply.ts";
import { probeBackendTopology } from "./backend-topology.ts";
import { fetchLatestGitHubRelease, resolveUpdateRepo } from "./github.ts";
import { readInstalledVersion, resolveDefaultRepoRoot, runUpdatePreflight } from "./preflight.ts";
import { isNewerVersion, isValidReleaseTag, normalizeVersionString } from "./semver.ts";
import type {
  ActiveTasksSummary,
  ClientRestartRequest,
  GitHubReleaseInfo,
  UpdateCheckState,
  UpdateDiffSummary,
  UpdateJobSnapshot,
  UpdatePlanSnapshot,
  UpdaterPreferences,
  UpdateStage,
  UpdateStatusSnapshot,
} from "./types.ts";

export const DEFAULT_UPDATER_PREFERENCES: UpdaterPreferences = {
  autoCheck: true,
  checkIntervalMinutes: 30,
  ignoredVersion: "",
};

const ACTIVE_STAGES = new Set<UpdateStage>([
  "preflight",
  "fetching",
  "checking_changes",
  "updating_code",
  "installing_deps",
  "building_frontend",
  "syncing_backend",
  "restarting",
]);

export type UpdateManagerOptions = {
  home: string;
  apiOrigin: string;
  getApiOrigin?: () => string;
  getApiHeaders?: () => Record<string, string>;
  repoRoot?: string;
  repoSlug?: string;
  listenConfig?: { host: string; port: number };
  getGitExecutable?: () => string;
  getPreferences?: () => Partial<UpdaterPreferences> | undefined;
  savePreferences?: (next: UpdaterPreferences) => void;
  getActiveTasks?: () => ActiveTasksSummary;
  cancelActiveTasks?: () => void;
  onRequestRestart?: (request: ClientRestartRequest) => Promise<void> | void;
  fetchImpl?: typeof fetch;
  githubApiBaseUrl?: string;
  gitFetchTargetOverride?: string;
  runCommandOverride?: CommandRunner;
  backendSyncOverride?: ExecuteUpdatePipelineOptions["backendSyncOverride"];
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  disableAutoTimer?: boolean;
};

export type StartInstallInput = {
  targetTag?: string;
  syncBackend?: boolean;
  forceCancelActiveTasks?: boolean;
  actionCardId?: string;
};

export class UpdateConflictError extends Error {
  readonly code: "UPDATE_IN_PROGRESS" | "ACTIVE_TASKS_RUNNING";
  readonly activeTasks?: ActiveTasksSummary;

  constructor(
    code: "UPDATE_IN_PROGRESS" | "ACTIVE_TASKS_RUNNING",
    message: string,
    activeTasks?: ActiveTasksSummary,
  ) {
    super(message);
    this.name = "UpdateConflictError";
    this.code = code;
    this.activeTasks = activeTasks;
  }
}

export function normalizeUpdaterPreferences(raw?: Partial<UpdaterPreferences>): UpdaterPreferences {
  const autoCheck = raw?.autoCheck !== false;
  const rawMinutes = Number(raw?.checkIntervalMinutes);
  const checkIntervalMinutes =
    Number.isFinite(rawMinutes) && rawMinutes >= 5 && rawMinutes <= 1440
      ? Math.round(rawMinutes)
      : DEFAULT_UPDATER_PREFERENCES.checkIntervalMinutes;
  const ignoredVersion =
    typeof raw?.ignoredVersion === "string" ? normalizeVersionString(raw.ignoredVersion) : "";
  return { autoCheck, checkIntervalMinutes, ignoredVersion };
}

export function createUpdateManager(options: UpdateManagerOptions) {
  const bootId = crypto.randomUUID();
  const repoRoot = options.repoRoot || resolveDefaultRepoRoot();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const repoSlug = options.repoSlug || resolveUpdateRepo(env);
  const fetchImpl = options.fetchImpl ?? fetch;
  const jobFilePath = path.join(options.home, "update-job.json");

  let checkState: UpdateCheckState = "idle";
  let noReleases = false;
  let etag = "";
  let lastCheckedAt: string | undefined;
  let checkError = "";
  let latestRelease: GitHubReleaseInfo | null = null;
  let activeJob: UpdateJobSnapshot | null = loadDiskJob();
  let checkInFlight: Promise<UpdateStatusSnapshot> | null = null;
  let startupTimer: ReturnType<typeof setTimeout> | null = null;
  let intervalTimer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;

  function loadDiskJob(): UpdateJobSnapshot | null {
    if (!fs.existsSync(jobFilePath)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(jobFilePath, "utf8")) as UpdateJobSnapshot;
      return parsed && typeof parsed.jobId === "string" ? parsed : null;
    } catch {
      return null;
    }
  }

  function persistJob(job: UpdateJobSnapshot | null) {
    activeJob = job;
    if (!job) return;
    try {
      fs.mkdirSync(path.dirname(jobFilePath), { recursive: true });
      fs.writeFileSync(jobFilePath, JSON.stringify(job, null, 2), "utf8");
    } catch {
      // ignore persistence failure on read-only test dirs
    }
  }

  function appendJobLog(job: UpdateJobSnapshot, level: "info" | "warn" | "error", message: string) {
    job.logs.push({ at: new Date().toISOString(), stage: job.stage, level, message });
    if (job.logs.length > 200) job.logs = job.logs.slice(-200);
    persistJob(job);
  }

  function currentPreferences(): UpdaterPreferences {
    return normalizeUpdaterPreferences(options.getPreferences?.());
  }

  function currentActiveTasks(): ActiveTasksSummary {
    return (
      options.getActiveTasks?.() ?? {
        chatTurns: 0,
        skillJobs: 0,
        managedCliRuns: 0,
        total: 0,
      }
    );
  }

  function computeHasUpdate(
    release: GitHubReleaseInfo | null,
    currentVersion: string,
    currentCommit: string,
    prefs: UpdaterPreferences,
  ): boolean {
    if (!release) return false;
    if (!isNewerVersion(release.version, currentVersion)) return false;
    if (prefs.ignoredVersion && normalizeVersionString(release.version) === prefs.ignoredVersion) {
      return false;
    }
    if (
      release.targetCommitish &&
      currentCommit &&
      release.targetCommitish.toLowerCase().startsWith(currentCommit.toLowerCase())
    ) {
      return false;
    }
    return true;
  }

  async function finalizeActionCard(job: UpdateJobSnapshot) {
    if (!job.actionCardId || job.actionCardFinalized) return;
    const succeeded = job.stage === "completed";
    const status = succeeded ? "succeeded" : "failed";
    const result = succeeded
      ? {
          from_version: job.fromVersion,
          to_version: job.targetVersion,
          target_tag: job.targetTag,
          target_commit: job.targetCommit.slice(0, 7),
          applied_migrations: job.appliedMigrations,
          ...(job.backupPath ? { backup_path: job.backupPath } : {}),
        }
      : {
          from_version: job.fromVersion,
          target_tag: job.targetTag,
          rolled_back: job.rolledBack,
          ...(job.rollbackError ? { rollback_error: job.rollbackError } : {}),
        };
    const errorMessage = succeeded
      ? ""
      : job.error + (job.rolledBack ? "（已自动回滚至原版本）" : "");

    const resolvedApiOrigin = options.getApiOrigin?.() || options.apiOrigin;
    const apiHeaders = options.getApiHeaders?.() ?? {};
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const res = await fetchImpl(
          new URL(`/api/chats/actions/${encodeURIComponent(job.actionCardId)}`, resolvedApiOrigin),
          {
            method: "PATCH",
            headers: { "Content-Type": "application/json", ...apiHeaders },
            body: JSON.stringify({ status, result, error_message: errorMessage }),
          },
        );
        if (res.ok) {
          job.actionCardFinalized = true;
          persistJob(job);
          return;
        }
      } catch {
        // backend may still be coming up right after restart
      }
      await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
    }
  }

  async function reconcilePostRestart(): Promise<void> {
    const job = loadDiskJob();
    if (!job) return;
    activeJob = job;

    if (job.previousBootId && job.previousBootId !== bootId) {
      const installed = readInstalledVersion(repoRoot);
      if (job.stage === "restarting") {
        if (
          normalizeVersionString(installed) === normalizeVersionString(job.targetVersion) ||
          job.offlineApplied
        ) {
          job.stage = "completed";
          job.finishedAt = new Date().toISOString();
          appendJobLog(job, "info", `新版客户端已就绪（当前版本 v${installed}）`);
        } else {
          job.stage = "failed";
          job.finishedAt = new Date().toISOString();
          job.error =
            job.error || `重启后检测到版本仍为 v${installed}，未切换至 v${job.targetVersion}`;
          appendJobLog(job, "error", job.error);
        }
      } else if (ACTIVE_STAGES.has(job.stage)) {
        job.stage = "failed";
        job.finishedAt = new Date().toISOString();
        job.error = job.error || "更新过程中客户端进程意外中断";
        appendJobLog(job, "error", job.error);
      }

      if (
        (job.stage === "completed" || job.stage === "rolled_back" || job.stage === "failed") &&
        job.actionCardId &&
        !job.actionCardFinalized
      ) {
        await finalizeActionCard(job);
      }
    }
  }

  async function buildStatusSnapshot(): Promise<UpdateStatusSnapshot> {
    const gitExe = options.getGitExecutable?.() || "git";
    const prefs = currentPreferences();
    const preflight = await runUpdatePreflight({
      repoRoot,
      repoSlug,
      gitExe,
      env,
      platform,
    });
    const resolvedApiOrigin = options.getApiOrigin?.() || options.apiOrigin;
    const backend = await probeBackendTopology({
      apiOrigin: resolvedApiOrigin,
      apiHeaders: options.getApiHeaders?.(),
      clientRepoRoot: repoRoot,
      clientVersion: preflight.currentVersion,
      fetchImpl,
      platform,
    });
    const hasUpdate = computeHasUpdate(
      latestRelease,
      preflight.currentVersion,
      preflight.currentCommit,
      prefs,
    );
    const derivedCheckState: UpdateCheckState =
      checkState === "checking"
        ? "checking"
        : checkError
          ? "error"
          : latestRelease
            ? hasUpdate
              ? "available"
              : "up_to_date"
            : checkState;

    return {
      bootId,
      repo: repoSlug,
      currentVersion: preflight.currentVersion,
      currentCommit: preflight.currentCommit,
      currentBranch: preflight.currentBranch,
      checkState: derivedCheckState,
      hasUpdate,
      noReleases,
      ...(lastCheckedAt ? { lastCheckedAt } : {}),
      checkError,
      latestRelease,
      preflight,
      activeTasks: currentActiveTasks(),
      backend,
      job: activeJob ? { ...activeJob, logs: [...activeJob.logs] } : null,
      settings: prefs,
    };
  }

  async function checkNow(): Promise<UpdateStatusSnapshot> {
    if (checkInFlight) return checkInFlight;
    checkInFlight = (async () => {
      checkState = "checking";
      checkError = "";
      try {
        const result = await fetchLatestGitHubRelease({
          repo: repoSlug,
          etag,
          fetchImpl,
          apiBaseUrl: options.githubApiBaseUrl,
        });
        lastCheckedAt = new Date().toISOString();
        if (result.status === "ok") {
          etag = result.etag;
          latestRelease = result.release;
          noReleases = false;
          checkState = "available";
        } else if (result.status === "not_modified") {
          etag = result.etag;
          checkState = latestRelease ? "available" : "up_to_date";
        } else if (result.status === "no_releases") {
          etag = result.etag;
          latestRelease = null;
          noReleases = true;
          checkState = "up_to_date";
        } else {
          checkError = result.message;
          checkState = "error";
        }
      } finally {
        checkInFlight = null;
      }
      return buildStatusSnapshot();
    })();
    return checkInFlight;
  }

  function shouldUseOfflineHandoff(
    lockfileChanged: boolean,
    restartMode: UpdateStatusSnapshot["preflight"]["restartMode"],
  ): boolean {
    if (!lockfileChanged) return false;
    if (restartMode === "launcher") return true;
    if (platform === "win32" && restartMode === "detached") return true;
    return false;
  }

  async function inspectUpgradePlan(requestedTag?: string): Promise<UpdatePlanSnapshot> {
    if (!latestRelease && !requestedTag) {
      await checkNow();
    }
    const status = await buildStatusSnapshot();
    const targetTag = (requestedTag || status.latestRelease?.tagName || "").trim();
    const targetVersion = normalizeVersionString(targetTag);
    const blockers = [...status.preflight.blockers];
    const warnings = [...status.preflight.warnings];

    if (!targetTag || !isValidReleaseTag(targetTag)) {
      blockers.push({
        code: "NO_TARGET_RELEASE",
        message: status.noReleases
          ? "GitHub 仓库尚未发布任何正式 Release 版本。"
          : "未找到可用的目标发布版本，请先检查更新。",
      });
      return {
        targetTag,
        targetVersion,
        currentVersion: status.currentVersion,
        currentCommit: status.currentCommit,
        release: status.latestRelease,
        preflight: status.preflight,
        backend: status.backend,
        activeTasks: status.activeTasks,
        diff: null,
        branchDiverged: false,
        needsOfflineHandoff: false,
        canProceed: false,
        blockers,
        warnings,
      };
    }

    let diff: UpdateDiffSummary | null = null;
    let branchDiverged = false;
    if (status.preflight.isGitRepo) {
      const fetchTarget =
        options.gitFetchTargetOverride ||
        status.preflight.gitRemote ||
        status.preflight.gitRemoteUrl;
      const fetched = await fetchAndInspectTag({
        repoRoot,
        fetchTarget,
        targetTag,
        gitExe: options.getGitExecutable?.() || "git",
        currentBranch: status.preflight.currentBranch,
      });
      diff = fetched.diff;
      branchDiverged = fetched.branchDiverged;
      if (branchDiverged) {
        blockers.push({
          code: "BRANCH_DIVERGED",
          message:
            "当前本地分支包含未推送提交或已偏离目标发布标签，无法安全 fast-forward 更新；请先提交推送或切换至干净的发布分支。",
        });
      }
      if (diff.migrations.length > 0 && status.backend.mode !== "local_source") {
        warnings.push({
          code: "REMOTE_SCHEMA_MIGRATION",
          message: `目标版本包含 ${diff.migrations.length} 个数据库表结构迁移，但当前后端为 ${status.backend.mode} 模式，客户端无法代执行迁移；请同步升级服务端并执行 make migrate。`,
        });
      }
      if (diff.hasDestructiveMigration) {
        warnings.push({
          code: "DESTRUCTIVE_MIGRATION",
          message:
            "检测到目标版本表结构迁移包含删除/修改列或表等高危 DDL 操作，请确认已做好备份后再升级。",
        });
      }
    }

    const needsOfflineHandoff = shouldUseOfflineHandoff(
      Boolean(diff?.lockfileChanged),
      status.preflight.restartMode,
    );

    return {
      targetTag,
      targetVersion,
      currentVersion: status.currentVersion,
      currentCommit: status.currentCommit,
      release: status.latestRelease,
      preflight: status.preflight,
      backend: status.backend,
      activeTasks: status.activeTasks,
      diff,
      branchDiverged,
      needsOfflineHandoff,
      canProceed: blockers.length === 0,
      blockers,
      warnings,
    };
  }

  async function triggerRestart(
    job: UpdateJobSnapshot,
    restartMode: UpdateStatusSnapshot["preflight"]["restartMode"],
    launchdLabel?: string,
    offlineHandoff = false,
  ) {
    const host = options.listenConfig?.host || "127.0.0.1";
    const port = options.listenConfig?.port || 4317;
    job.host = host;
    job.port = port;
    persistJob(job);

    let mode: ClientRestartRequest["mode"];
    if (restartMode === "launcher") {
      mode = offlineHandoff ? "launcher_offline_update" : "launcher_restart";
    } else if (restartMode === "launchd") {
      mode = "launchd";
    } else {
      mode = offlineHandoff ? "detached_offline_update" : "detached_restart";
    }

    if (options.onRequestRestart) {
      await options.onRequestRestart({
        mode,
        jobFilePath,
        host,
        port,
        ...(launchdLabel ? { serviceLabel: launchdLabel } : {}),
      });
    }
  }

  async function startInstall(input: StartInstallInput = {}): Promise<UpdateJobSnapshot> {
    if (activeJob && ACTIVE_STAGES.has(activeJob.stage)) {
      throw new UpdateConflictError(
        "UPDATE_IN_PROGRESS",
        "当前已有系统更新任务正在执行中，请等待完成",
      );
    }

    const tasks = currentActiveTasks();
    if (tasks.total > 0 && !input.forceCancelActiveTasks) {
      throw new UpdateConflictError(
        "ACTIVE_TASKS_RUNNING",
        `当前有 ${tasks.total} 个进行中的本机任务（对话 ${tasks.chatTurns}、Skill ${tasks.skillJobs}、CLI Agent ${tasks.managedCliRuns}），确认中止后才能安装并重启。`,
        tasks,
      );
    }

    const plan = await inspectUpgradePlan(input.targetTag);
    if (!plan.canProceed || !plan.diff) {
      throw new Error(plan.blockers[0]?.message || "更新前置检查未通过");
    }

    if (tasks.total > 0 && input.forceCancelActiveTasks) {
      options.cancelActiveTasks?.();
    }

    const syncBackend =
      input.syncBackend !== undefined
        ? Boolean(input.syncBackend)
        : plan.backend.mode === "local_source";
    const gitExe = options.getGitExecutable?.() || "git";
    const fetchTarget =
      options.gitFetchTargetOverride || plan.preflight.gitRemote || plan.preflight.gitRemoteUrl;

    const job: UpdateJobSnapshot = {
      jobId: crypto.randomUUID(),
      stage: "preflight",
      targetTag: plan.targetTag,
      targetVersion: plan.targetVersion,
      fromVersion: plan.currentVersion,
      previousHead: plan.currentCommit,
      previousBranch: plan.preflight.currentBranch,
      targetCommit: plan.diff.targetCommit,
      startedAt: new Date().toISOString(),
      error: "",
      rolledBack: false,
      syncBackend,
      needsOfflineHandoff: plan.needsOfflineHandoff,
      appliedMigrations: [],
      diffSummary: plan.diff,
      ...(input.actionCardId ? { actionCardId: input.actionCardId } : {}),
      previousBootId: bootId,
      host: options.listenConfig?.host || "127.0.0.1",
      port: options.listenConfig?.port || 4317,
      repoRoot,
      apiOrigin: options.getApiOrigin?.() || options.apiOrigin,
      gitExe,
      gitFetchTarget: fetchTarget,
      backendPid: plan.backend.pid,
      backendStartedAt: plan.backend.startedAt,
      backendMode: plan.backend.mode,
      logs: [],
    };
    appendJobLog(
      job,
      "info",
      `开始更新：v${job.fromVersion} → ${job.targetTag}（重启模式：${plan.preflight.restartMode}，后端拓扑：${plan.backend.mode}）`,
    );

    // 异步推进更新流水线，立即返回 job 给调用方开始轮询进度
    void (async () => {
      try {
        if (plan.needsOfflineHandoff) {
          job.stage = "installing_deps";
          appendJobLog(
            job,
            "info",
            "检测到依赖锁文件变更，正在交由零依赖离线执行器释放句柄后执行 npm ci 与构建…",
          );
          await new Promise((resolve) => setTimeout(resolve, 250));
          await triggerRestart(job, plan.preflight.restartMode, plan.preflight.launchdLabel, true);
          return;
        }

        const outcome = await executeUpdatePipeline({
          repoRoot,
          home: options.home,
          apiOrigin: options.getApiOrigin?.() || options.apiOrigin,
          targetTag: plan.targetTag,
          targetVersion: plan.targetVersion,
          fromVersion: plan.currentVersion,
          previousHead: plan.currentCommit,
          previousBranch: plan.preflight.currentBranch,
          diff: plan.diff!,
          branchDiverged: plan.branchDiverged,
          gitExe,
          syncBackend,
          backendMode: plan.backend.mode,
          backendPid: plan.backend.pid,
          backendStartedAt: plan.backend.startedAt,
          platform,
          env,
          runCommand: options.runCommandOverride,
          backendSyncOverride: options.backendSyncOverride,
          onStage: (stage, message) => {
            job.stage = stage;
            if (message) appendJobLog(job, "info", message);
            else persistJob(job);
          },
          onLog: (level, message) => appendJobLog(job, level, message),
          onBackupCreated: (backupPath) => {
            job.backupPath = backupPath;
            persistJob(job);
          },
          onMigrationsApplied: (revisions) => {
            job.appliedMigrations = revisions;
            persistJob(job);
          },
        });

        if (!outcome.ok) {
          job.stage = outcome.rolledBack ? "rolled_back" : "failed";
          job.error = outcome.error;
          job.rolledBack = outcome.rolledBack;
          if (outcome.rollbackError) job.rollbackError = outcome.rollbackError;
          job.finishedAt = new Date().toISOString();
          persistJob(job);
          if (job.actionCardId) {
            await finalizeActionCard(job);
          }
          return;
        }

        job.stage = "restarting";
        appendJobLog(job, "info", "全部安装与构建步骤已完成，正在触发本机客户端重启…");
        await new Promise((resolve) => setTimeout(resolve, 350));
        await triggerRestart(job, plan.preflight.restartMode, plan.preflight.launchdLabel, false);
      } catch (unexpected) {
        job.stage = "failed";
        job.error = unexpected instanceof Error ? unexpected.message : String(unexpected);
        job.finishedAt = new Date().toISOString();
        appendJobLog(job, "error", `更新任务异常终止：${job.error}`);
        if (job.actionCardId) {
          await finalizeActionCard(job);
        }
      }
    })();

    return { ...job, logs: [...job.logs] };
  }

  function rescheduleTimer() {
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = null;
    }
    if (intervalTimer) {
      clearInterval(intervalTimer);
      intervalTimer = null;
    }
    if (disposed || options.disableAutoTimer) return;
    const prefs = currentPreferences();
    if (!prefs.autoCheck) return;
    const intervalMs = prefs.checkIntervalMinutes * 60_000;
    intervalTimer = setInterval(() => {
      if (!disposed) void checkNow().catch(() => undefined);
    }, intervalMs);
    intervalTimer.unref?.();
  }

  function updateSettings(patch: Partial<UpdaterPreferences>): UpdaterPreferences {
    const current = currentPreferences();
    const next = normalizeUpdaterPreferences({ ...current, ...patch });
    options.savePreferences?.(next);
    rescheduleTimer();
    return next;
  }

  function startBackgroundChecks() {
    void reconcilePostRestart().catch(() => undefined);
    if (options.disableAutoTimer) return;
    const prefs = currentPreferences();
    if (!prefs.autoCheck) return;
    startupTimer = setTimeout(() => {
      if (!disposed) void checkNow().catch(() => undefined);
    }, 5000);
    startupTimer.unref?.();
    rescheduleTimer();
  }

  function dispose() {
    disposed = true;
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = null;
    }
    if (intervalTimer) {
      clearInterval(intervalTimer);
      intervalTimer = null;
    }
  }

  return {
    bootId,
    repoRoot,
    jobFilePath,
    getStatus: buildStatusSnapshot,
    checkNow,
    inspectUpgradePlan,
    updateSettings,
    startInstall,
    getJob: () => (activeJob ? { ...activeJob, logs: [...activeJob.logs] } : null),
    reconcilePostRestart,
    startBackgroundChecks,
    dispose,
  };
}

export type UpdateManager = ReturnType<typeof createUpdateManager>;
