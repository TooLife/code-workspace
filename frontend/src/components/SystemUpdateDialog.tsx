import {
  AlertTriangle,
  ArrowUpCircle,
  Database,
  ExternalLink,
  Loader2,
  MessageSquare,
  ShieldAlert,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import ReactMarkdown from "react-markdown";
import { useNavigate } from "react-router-dom";
import remarkGfm from "remark-gfm";
import {
  isUpdateJobActive,
  useSaveUpdateSettings,
  useStartSystemUpdate,
  useSystemUpdatePlan,
  type SystemUpdateJob,
  type SystemUpdateStatus,
} from "../api/local.ts";
import { setChatDraft, NEW_CHAT_DRAFT_KEY } from "../lib/chat-draft-store.ts";
import { formatStamp, ModalPortal } from "./Ui.tsx";
import { SystemUpdateProgress } from "./SystemUpdateProgress.tsx";

function backendModeTitle(mode: string): string {
  if (mode === "local_source") return "同机源码后端";
  if (mode === "docker_local") return "本机 Docker 容器";
  if (mode === "remote") return "远程服务端";
  return "未连接 / 未知拓扑";
}

export function SystemUpdateDialog({
  open,
  status,
  onClose,
}: {
  open: boolean;
  status: SystemUpdateStatus;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const planMutation = useSystemUpdatePlan();
  const startUpdate = useStartSystemUpdate();
  const saveSettings = useSaveUpdateSettings();

  const [syncBackend, setSyncBackend] = useState(status.backend.mode === "local_source");
  const [forceCancelActive, setForceCancelActive] = useState(false);
  const [confirmRemoteSchema, setConfirmRemoteSchema] = useState(false);
  const [runningJob, setRunningJob] = useState<SystemUpdateJob | null>(() =>
    isUpdateJobActive(status.job) ? status.job : null,
  );
  const [installError, setInstallError] = useState("");

  useEffect(() => {
    if (!open) return;
    setInstallError("");
    setForceCancelActive(false);
    setConfirmRemoteSchema(false);
    setSyncBackend(status.backend.mode === "local_source");
    if (isUpdateJobActive(status.job)) {
      setRunningJob(status.job);
      return;
    }
    setRunningJob(null);
    if (status.latestRelease?.tagName) {
      planMutation.mutate(status.latestRelease.tagName);
    }
    // 仅在弹窗打开或目标版本变化时拉取最新升级计划
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, status.latestRelease?.tagName]);

  if (!open) return null;

  const plan = planMutation.data;
  const release = plan?.release ?? status.latestRelease;
  const targetTag = plan?.targetTag || release?.tagName || "";
  const targetVersion = plan?.targetVersion || release?.version || "";
  const diff = plan?.diff ?? null;
  const blockers = plan?.blockers ?? status.preflight.blockers;
  const warnings = plan?.warnings ?? status.preflight.warnings;
  const activeTasks = plan?.activeTasks ?? status.activeTasks;
  const migrations = diff?.migrations ?? [];
  const needsRemoteSchemaAck =
    migrations.length > 0 && (plan?.backend.mode ?? status.backend.mode) !== "local_source";
  const hasRunningJob = Boolean(runningJob);

  const canInstall =
    Boolean(targetTag) &&
    !planMutation.isPending &&
    !startUpdate.isPending &&
    blockers.length === 0 &&
    (activeTasks.total === 0 || forceCancelActive) &&
    (!needsRemoteSchemaAck || confirmRemoteSchema);

  function handleStartInstall() {
    setInstallError("");
    startUpdate.mutate(
      {
        targetTag,
        syncBackend:
          (plan?.backend.mode ?? status.backend.mode) === "local_source" ? syncBackend : false,
        forceCancelActiveTasks: forceCancelActive,
      },
      {
        onSuccess: (res) => {
          setRunningJob(res.job);
        },
        onError: (err) => {
          setInstallError(err instanceof Error ? err.message : "启动更新失败");
        },
      },
    );
  }

  function handleOpenInChat() {
    setChatDraft(NEW_CHAT_DRAFT_KEY, (prev) => ({
      ...prev,
      text: targetTag ? `/upgrade ${targetTag}` : "/upgrade",
      skillId: "upgrade",
    }));
    onClose();
    navigate("/chat");
  }

  function handleIgnoreVersion() {
    if (!targetVersion) return;
    saveSettings.mutate(
      { ignoredVersion: targetVersion },
      {
        onSuccess: () => onClose(),
      },
    );
  }

  return (
    <ModalPortal>
      <div
        className="dialog-overlay"
        onClick={() => {
          if (!hasRunningJob) onClose();
        }}
      />
      <div
        className="dialog-content update-dialog-content"
        role="dialog"
        aria-modal="true"
        aria-label="系统版本更新"
      >
        <header className="update-dialog-header">
          <div className="update-dialog-title">
            <ArrowUpCircle size={19} className="update-icon-accent" />
            <div>
              <h2>发现新版本 {targetTag || ""}</h2>
              <p className="update-dialog-subtitle">
                <span>
                  当前 <code>v{status.currentVersion}</code> → 目标{" "}
                  <code>{targetTag || "未知"}</code>
                </span>
                {release?.publishedAt ? (
                  <span> · 发布于 {formatStamp(release.publishedAt)}</span>
                ) : null}
              </p>
            </div>
          </div>
          {!hasRunningJob ? (
            <button
              type="button"
              className="sidebar-icon-btn"
              aria-label="关闭更新弹窗"
              onClick={onClose}
            >
              <X size={16} />
            </button>
          ) : null}
        </header>

        {hasRunningJob && runningJob ? (
          <div className="update-dialog-body">
            <SystemUpdateProgress
              initialJob={runningJob}
              previousBootId={runningJob.previousBootId || status.bootId}
              targetVersion={runningJob.targetVersion || targetVersion}
              onSettled={(outcome) => {
                if (outcome !== "completed") {
                  // 保持弹窗打开便于用户查看失败原因与回滚结果
                }
              }}
            />
            {runningJob.stage === "failed" || runningJob.stage === "rolled_back" ? (
              <div className="dialog-actions">
                <button type="button" onClick={onClose}>
                  关闭
                </button>
              </div>
            ) : null}
          </div>
        ) : (
          <div className="update-dialog-body">
            {planMutation.isPending ? (
              <div className="update-plan-loading">
                <Loader2 size={15} className="chat-step-spin" />
                <span>正在拉取标签差异并检查依赖与表结构变更…</span>
              </div>
            ) : null}

            {planMutation.isError ? (
              <div className="update-alert-box is-danger" role="alert">
                <strong>无法获取更新变更明细</strong>
                <p>
                  {planMutation.error instanceof Error
                    ? planMutation.error.message
                    : "拉取目标发布标签失败"}
                </p>
              </div>
            ) : null}

            {diff ? (
              <div className="update-impact-chips">
                <span className="settings-chip">变更文件 {diff.changedFilesCount}</span>
                <span className="settings-chip">
                  依赖锁 {diff.lockfileChanged ? "将执行 npm ci" : "无变更"}
                </span>
                <span className="settings-chip">
                  后端 {backendModeTitle(plan?.backend.mode ?? status.backend.mode)}
                </span>
                <span
                  className={"settings-chip" + (diff.hasDestructiveMigration ? " is-confirm" : "")}
                >
                  <Database size={12} />
                  <span>
                    表结构迁移 {migrations.length} 个
                    {diff.hasDestructiveMigration ? "（含高危 DDL）" : ""}
                  </span>
                </span>
              </div>
            ) : null}

            {migrations.length > 0 ? (
              <section
                className={
                  "update-migration-box" + (diff?.hasDestructiveMigration ? " is-danger" : "")
                }
                aria-label="数据库表结构变更预览"
              >
                <div className="update-migration-head">
                  <Database size={14} />
                  <strong>本次升级包含 {migrations.length} 个 Alembic 表结构变更脚本</strong>
                </div>
                <ul className="update-migration-list">
                  {migrations.map((item) => (
                    <li key={item.file}>
                      <code>{item.revision}</code>
                      <span>{item.summary}</span>
                      {item.destructiveOps.length > 0 ? (
                        <span className="update-migration-risk">
                          高危：{item.destructiveOps.join("、")}
                        </span>
                      ) : null}
                    </li>
                  ))}
                </ul>
                <p className="update-migration-note">
                  {(plan?.backend.mode ?? status.backend.mode) === "local_source"
                    ? "升级将在代码与前端构建全部通过后，尝试 pg_dump 备份、停止旧后端并以 PostgreSQL 单事务执行 alembic upgrade head；失败将原子回滚。"
                    : "当前后端非同机源码模式，客户端不会越权改库，请在服务端同步升级并执行 make migrate。"}
                </p>
              </section>
            ) : null}

            {blockers.length > 0 ? (
              <div className="update-alert-box is-danger" role="alert">
                <div className="update-alert-head">
                  <ShieldAlert size={15} />
                  <strong>已暂停自动安装（存在前置阻塞项）</strong>
                </div>
                {blockers.map((item) => (
                  <div key={item.code} className="update-alert-item">
                    <p>{item.message}</p>
                    {item.details?.length ? (
                      <pre className="update-alert-details">{item.details.join("\n")}</pre>
                    ) : null}
                  </div>
                ))}
              </div>
            ) : null}

            {warnings.length > 0 ? (
              <div className="update-alert-box is-warn">
                <div className="update-alert-head">
                  <AlertTriangle size={14} />
                  <strong>升级提示</strong>
                </div>
                {warnings.map((item) => (
                  <p key={item.code}>{item.message}</p>
                ))}
              </div>
            ) : null}

            {release?.body ? (
              <section className="update-release-notes" aria-label="更新日志">
                <div className="update-notes-head">
                  <strong>Release Notes</strong>
                  {release.htmlUrl ? (
                    <a href={release.htmlUrl} target="_blank" rel="noreferrer">
                      <span>在 GitHub 查看</span>
                      <ExternalLink size={12} />
                    </a>
                  ) : null}
                </div>
                <div className="update-notes-markdown">
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{release.body}</ReactMarkdown>
                </div>
              </section>
            ) : null}

            <div className="update-options-stack">
              {(plan?.backend.mode ?? status.backend.mode) === "local_source" &&
              diff?.backendChanged ? (
                <label className="chat-card-checkbox">
                  <input
                    type="checkbox"
                    checked={syncBackend}
                    onChange={(event) => setSyncBackend(event.target.checked)}
                  />
                  <span>
                    同步更新同机源码后端
                    {migrations.length > 0 ? "（含数据库表结构迁移与重启）" : "（含重启后端）"}
                  </span>
                </label>
              ) : null}

              {activeTasks.total > 0 ? (
                <label className="chat-card-checkbox">
                  <input
                    type="checkbox"
                    checked={forceCancelActive}
                    onChange={(event) => setForceCancelActive(event.target.checked)}
                  />
                  <span>
                    当前有 {activeTasks.total} 个进行中任务（对话 {activeTasks.chatTurns}、Skill{" "}
                    {activeTasks.skillJobs}、CLI {activeTasks.managedCliRuns}
                    ），确认中止并立即重启更新
                  </span>
                </label>
              ) : null}

              {needsRemoteSchemaAck ? (
                <label className="chat-card-checkbox">
                  <input
                    type="checkbox"
                    checked={confirmRemoteSchema}
                    onChange={(event) => setConfirmRemoteSchema(event.target.checked)}
                  />
                  <span>我已知晓服务端需独立升级并执行 make migrate，先更新本机客户端</span>
                </label>
              ) : null}
            </div>

            {installError ? (
              <p className="chat-card-error" role="alert">
                {installError}
              </p>
            ) : null}

            <footer className="update-dialog-footer">
              <div className="update-dialog-footer-left">
                <button
                  type="button"
                  disabled={saveSettings.isPending || !targetVersion}
                  onClick={handleIgnoreVersion}
                >
                  忽略此版本
                </button>
                <button type="button" onClick={handleOpenInChat}>
                  <MessageSquare size={13} />
                  <span>在对话中用 /upgrade 查看</span>
                </button>
              </div>
              <div className="update-dialog-footer-right">
                <button type="button" onClick={onClose}>
                  稍后提醒
                </button>
                <button
                  type="button"
                  className="primary"
                  disabled={!canInstall}
                  onClick={handleStartInstall}
                >
                  {startUpdate.isPending ? "启动中…" : "立即安装并重启"}
                </button>
              </div>
            </footer>
          </div>
        )}
      </div>
    </ModalPortal>
  );
}
