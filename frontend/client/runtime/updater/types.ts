export type ParsedSemver = {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
  raw: string;
};

export type GitHubReleaseInfo = {
  tagName: string;
  version: string;
  name: string;
  body: string;
  htmlUrl: string;
  publishedAt: string;
  targetCommitish: string;
};

export type GitHubReleaseFetchResult =
  | { status: "ok"; release: GitHubReleaseInfo; etag: string }
  | { status: "not_modified"; etag: string }
  | { status: "no_releases"; etag: string }
  | { status: "error"; message: string; rateLimited?: boolean; resetAt?: string };

export type SchemaMigrationPreviewItem = {
  file: string;
  revision: string;
  summary: string;
  destructiveOps: string[];
  riskLevel: "normal" | "destructive";
};

export type UpdateDiffSummary = {
  targetTag: string;
  targetCommit: string;
  changedFilesCount: number;
  lockfileChanged: boolean;
  backendChanged: boolean;
  uvLockChanged: boolean;
  migrations: SchemaMigrationPreviewItem[];
  hasDestructiveMigration: boolean;
};

export type UpdateIssue = {
  code: string;
  message: string;
  details?: string[];
};

export type RestartMode = "launcher" | "launchd" | "detached" | "dev_watch";

export type UpdatePreflightResult = {
  canAutoUpdate: boolean;
  isGitRepo: boolean;
  repoRoot: string;
  currentVersion: string;
  currentCommit: string;
  currentBranch: string | null;
  gitRemote: string;
  gitRemoteUrl: string;
  restartMode: RestartMode;
  launchdLabel?: string;
  blockers: UpdateIssue[];
  warnings: UpdateIssue[];
};

export type BackendTopologyMode = "local_source" | "docker_local" | "remote" | "unknown";

export type BackendSchemaStatus = "up_to_date" | "pending_migration" | "unknown";

export type BackendVersionStatus = {
  reachable: boolean;
  mode: BackendTopologyMode;
  version: string | null;
  commit: string | null;
  pid: number | null;
  repoRoot: string;
  startedAt: string | null;
  alembicCurrent: string | null;
  alembicHead: string | null;
  schemaStatus: BackendSchemaStatus;
  versionMismatch: boolean;
  willSyncBackend: boolean;
  upgradeHint: string;
};

export type UpdateStage =
  | "idle"
  | "preflight"
  | "fetching"
  | "checking_changes"
  | "updating_code"
  | "installing_deps"
  | "building_frontend"
  | "syncing_backend"
  | "restarting"
  | "completed"
  | "rolled_back"
  | "failed";

export type UpdateJobLogEntry = {
  at: string;
  stage: UpdateStage;
  level: "info" | "warn" | "error";
  message: string;
};

export type UpdateJobSnapshot = {
  jobId: string;
  stage: UpdateStage;
  targetTag: string;
  targetVersion: string;
  fromVersion: string;
  previousHead: string;
  previousBranch: string | null;
  targetCommit: string;
  startedAt: string;
  finishedAt?: string;
  error: string;
  rolledBack: boolean;
  rollbackError?: string;
  syncBackend: boolean;
  needsOfflineHandoff: boolean;
  offlineApplied?: boolean;
  backupPath?: string;
  appliedMigrations: string[];
  diffSummary?: UpdateDiffSummary | null;
  actionCardId?: string;
  actionCardFinalized?: boolean;
  previousBootId: string;
  host?: string;
  port?: number;
  repoRoot?: string;
  apiOrigin?: string;
  gitExe?: string;
  gitFetchTarget?: string;
  backendPid?: number | null;
  backendStartedAt?: string | null;
  backendMode?: BackendTopologyMode;
  logs: UpdateJobLogEntry[];
};

export type UpdaterPreferences = {
  autoCheck: boolean;
  checkIntervalMinutes: number;
  ignoredVersion: string;
};

export type UpdateCheckState = "idle" | "checking" | "available" | "up_to_date" | "error";

export type ActiveTasksSummary = {
  chatTurns: number;
  skillJobs: number;
  managedCliRuns: number;
  total: number;
};

export type UpdateStatusSnapshot = {
  bootId: string;
  repo: string;
  currentVersion: string;
  currentCommit: string;
  currentBranch: string | null;
  checkState: UpdateCheckState;
  hasUpdate: boolean;
  noReleases: boolean;
  lastCheckedAt?: string;
  checkError: string;
  latestRelease: GitHubReleaseInfo | null;
  preflight: UpdatePreflightResult;
  activeTasks: ActiveTasksSummary;
  backend: BackendVersionStatus;
  job: UpdateJobSnapshot | null;
  settings: UpdaterPreferences;
};

export type UpdatePlanSnapshot = {
  targetTag: string;
  targetVersion: string;
  currentVersion: string;
  currentCommit: string;
  release: GitHubReleaseInfo | null;
  preflight: UpdatePreflightResult;
  backend: BackendVersionStatus;
  activeTasks: ActiveTasksSummary;
  diff: UpdateDiffSummary | null;
  branchDiverged: boolean;
  needsOfflineHandoff: boolean;
  canProceed: boolean;
  blockers: UpdateIssue[];
  warnings: UpdateIssue[];
};

export type ClientRestartRequest = {
  mode:
    | "launcher_restart"
    | "launcher_offline_update"
    | "launchd"
    | "detached_restart"
    | "detached_offline_update";
  jobFilePath: string;
  host: string;
  port: number;
  serviceLabel?: string;
};
