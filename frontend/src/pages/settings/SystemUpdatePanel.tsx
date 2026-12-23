import {
  ArrowUpCircle,
  CheckCircle2,
  Database,
  ExternalLink,
  RefreshCw,
  RotateCcw,
} from "lucide-react";
import { useState } from "react";
import {
  useCheckSystemUpdate,
  useSaveUpdateSettings,
  useSystemUpdateStatus,
} from "../../api/local.ts";
import { SystemUpdateDialog } from "../../components/SystemUpdateDialog.tsx";
import { formatStamp, SoftPath, ToastMessage } from "../../components/Ui.tsx";

const INTERVAL_OPTIONS = [
  { value: 15, label: "每 15 分钟" },
  { value: 30, label: "每 30 分钟（推荐）" },
  { value: 60, label: "每 1 小时" },
  { value: 360, label: "每 6 小时" },
];

function restartModeText(mode?: string): string {
  if (mode === "launcher") return "内置托管启动器（npm start）";
  if (mode === "launchd") return "macOS launchd 守护进程";
  if (mode === "detached") return "独立进程自重启";
  if (mode === "dev_watch") return "开发热重载模式（dev:client）";
  return "未知";
}

function backendModeText(mode?: string): string {
  if (mode === "local_source") return "同机源码后端（支持协同迁移与重启）";
  if (mode === "docker_local") return "本机 Docker 容器（独立升级）";
  if (mode === "remote") return "远程服务端机器（独立升级）";
  return "未连接或未知拓扑";
}

export function SystemUpdatePanel() {
  const statusQuery = useSystemUpdateStatus();
  const checkUpdate = useCheckSystemUpdate();
  const saveSettings = useSaveUpdateSettings();
  const [dialogOpen, setDialogOpen] = useState(false);

  const status = statusQuery.data;

  if (statusQuery.isLoading && !status) {
    return <p className="muted">正在读取本机与服务端版本信息…</p>;
  }

  if (!status) {
    return (
      <div className="settings-kv-stack">
        <p className="muted">暂未获取到客户端自更新状态，请确认客户端进程正常运行。</p>
        <div className="workspace-actions">
          <button type="button" onClick={() => void statusQuery.refetch()}>
            <RefreshCw size={13} />
            <span>重新加载</span>
          </button>
        </div>
      </div>
    );
  }

  const latest = status.latestRelease;
  const hasIgnored = Boolean(status.settings.ignoredVersion);

  return (
    <div className="settings-kv-stack">
      {checkUpdate.isSuccess && !checkUpdate.data.checkError ? (
        <ToastMessage>
          {checkUpdate.data.hasUpdate && checkUpdate.data.latestRelease
            ? `发现新版本 ${checkUpdate.data.latestRelease.tagName}`
            : checkUpdate.data.noReleases
              ? "已检查：仓库尚未发布正式 Release"
              : `当前已是最新版本 v${checkUpdate.data.currentVersion}`}
        </ToastMessage>
      ) : null}

      <div className="settings-kv-block">
        <div className="settings-kv-head">
          <div>
            <strong>版本与更新状态</strong>
            <small>
              检查源：<code>{status.repo}</code>
              {status.lastCheckedAt ? ` · 上次检查 ${formatStamp(status.lastCheckedAt)}` : ""}
            </small>
          </div>
          <div className="workspace-actions">
            <button
              type="button"
              disabled={checkUpdate.isPending}
              onClick={() => checkUpdate.mutate()}
            >
              <RefreshCw size={12} className={checkUpdate.isPending ? "chat-step-spin" : ""} />
              <span>{checkUpdate.isPending ? "检查中…" : "检查更新"}</span>
            </button>
            {status.hasUpdate && latest ? (
              <button type="button" className="primary" onClick={() => setDialogOpen(true)}>
                <ArrowUpCircle size={13} />
                <span>更新至 {latest.tagName}</span>
              </button>
            ) : null}
          </div>
        </div>

        <div className="update-status-grid">
          <div className="settings-data-row">
            <div className="settings-data-label">
              <strong>本机客户端版本</strong>
              <span className="settings-chip">{restartModeText(status.preflight.restartMode)}</span>
            </div>
            <div className="settings-data-value">
              <code>
                v{status.currentVersion}
                {status.currentCommit ? ` (${status.currentCommit})` : ""}
                {status.currentBranch ? ` · ${status.currentBranch}` : ""}
              </code>
            </div>
          </div>

          <div className="settings-data-row">
            <div className="settings-data-label">
              <strong>服务端 API 与数据库迁移</strong>
              <span className="settings-chip">{backendModeText(status.backend.mode)}</span>
            </div>
            <div className="settings-data-value">
              <code>
                {status.backend.reachable
                  ? `v${status.backend.version || "未知"}${status.backend.commit ? ` (${status.backend.commit})` : ""}`
                  : "未连接"}
                {status.backend.alembicHead
                  ? ` · Alembic ${status.backend.alembicCurrent || "?"}/${status.backend.alembicHead}`
                  : ""}
              </code>
            </div>
          </div>

          <div className="settings-data-row">
            <div className="settings-data-label">
              <strong>GitHub 最新 Release</strong>
              {status.hasUpdate && latest ? (
                <span className="settings-chip is-confirm">有新版本</span>
              ) : (
                <span className="settings-chip">
                  <CheckCircle2 size={11} />
                  <span>{status.noReleases ? "暂无 Release" : "已是最新"}</span>
                </span>
              )}
            </div>
            <div className="settings-data-value">
              {latest ? (
                <a
                  href={latest.htmlUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="update-ext-link"
                >
                  <code>{latest.tagName}</code>
                  <ExternalLink size={12} />
                </a>
              ) : (
                <code>{status.noReleases ? "尚未发布正式 Release" : "尚未检查"}</code>
              )}
            </div>
          </div>

          <div className="settings-data-row">
            <div className="settings-data-label">
              <strong>本机安装目录</strong>
              <span className="settings-chip">
                {status.preflight.gitRemote
                  ? `remote: ${status.preflight.gitRemote}`
                  : "直连 GitHub"}
              </span>
            </div>
            <div className="settings-data-value">
              <SoftPath text={status.preflight.repoRoot || "未识别"} />
            </div>
          </div>
        </div>

        {status.checkError ? (
          <p className="chat-card-error" role="alert">
            {status.checkError}
          </p>
        ) : null}

        {status.backend.schemaStatus === "pending_migration" ? (
          <div className="update-alert-box is-warn" role="status">
            <div className="update-alert-head">
              <Database size={14} />
              <strong>服务端存在待执行数据库迁移</strong>
            </div>
            <p>
              数据库当前版本 <code>{status.backend.alembicCurrent}</code> 落后于代码头版本{" "}
              <code>{status.backend.alembicHead}</code>，请在服务端执行 <code>make migrate</code>。
            </p>
          </div>
        ) : status.backend.versionMismatch && status.backend.reachable ? (
          <div className="update-alert-box is-warn" role="status">
            <p>{status.backend.upgradeHint}</p>
          </div>
        ) : null}
      </div>

      <div className="settings-kv-block">
        <div className="settings-kv-head">
          <div>
            <strong>自动检查策略</strong>
            <small>
              支持在任意页面经侧边栏标识一键更新，也可在对话页输入 <code>/upgrade</code>{" "}
              查看表结构影响后执行。
            </small>
          </div>
        </div>
        <div className="update-settings-controls">
          <label className="chat-card-checkbox">
            <input
              type="checkbox"
              checked={status.settings.autoCheck}
              disabled={saveSettings.isPending}
              onChange={(event) => saveSettings.mutate({ autoCheck: event.target.checked })}
            />
            <span>后台自动检查 GitHub 新版本（使用 ETag 缓存，不消耗未变更配额）</span>
          </label>
          <label className="update-interval-select">
            <span>检查周期</span>
            <select
              aria-label="自动检查周期"
              value={status.settings.checkIntervalMinutes}
              disabled={!status.settings.autoCheck || saveSettings.isPending}
              onChange={(event) =>
                saveSettings.mutate({ checkIntervalMinutes: Number(event.target.value) })
              }
            >
              {INTERVAL_OPTIONS.map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>
          {hasIgnored ? (
            <div className="update-ignored-row">
              <span>
                已忽略版本 <code>v{status.settings.ignoredVersion}</code>
              </span>
              <button
                type="button"
                disabled={saveSettings.isPending}
                onClick={() => saveSettings.mutate({ ignoredVersion: "" })}
              >
                <RotateCcw size={12} />
                <span>恢复提醒</span>
              </button>
            </div>
          ) : null}
        </div>
      </div>

      {status.job ? (
        <div className="settings-kv-block">
          <div className="settings-kv-head">
            <div>
              <strong>最近一次更新记录</strong>
              <small>
                v{status.job.fromVersion} → {status.job.targetTag} · 状态：
                <code>{status.job.stage}</code>
                {status.job.finishedAt ? ` · ${formatStamp(status.job.finishedAt)}` : ""}
              </small>
            </div>
          </div>
          {status.job.appliedMigrations?.length ? (
            <p className="update-progress-meta">
              已应用表结构迁移：<code>{status.job.appliedMigrations.join(", ")}</code>
            </p>
          ) : null}
          {status.job.error ? <p className="chat-card-error">{status.job.error}</p> : null}
          {status.job.logs?.length ? (
            <details className="cli-dispatch-params-fold">
              <summary>查看最近更新日志（{status.job.logs.length} 条）</summary>
              <pre className="update-log-terminal">
                {status.job.logs.map((entry) => `[${entry.stage}] ${entry.message}`).join("\n")}
              </pre>
            </details>
          ) : null}
        </div>
      ) : null}

      <SystemUpdateDialog open={dialogOpen} status={status} onClose={() => setDialogOpen(false)} />
    </div>
  );
}
