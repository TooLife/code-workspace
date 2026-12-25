import {
  Activity,
  CheckCircle2,
  Clock,
  ExternalLink,
  GitBranch,
  Loader2,
  RefreshCw,
  Settings,
  Square,
  XCircle,
} from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { ApiClientError } from "../../api/client.ts";
import {
  useDeployWatches,
  useProbeDeployWatch,
  useStopDeployWatch,
  type DeployWatch,
} from "../../api/collaboration.ts";
import { Empty, ErrorState, formatStamp, notify } from "../../components/Ui.tsx";
import { BringToChatAction } from "../../components/BringToChatAction.tsx";
import { buildChatHandoffState } from "../../lib/agent-handoff.ts";

const OVERALL_META: Record<string, { label: string; cls: string }> = {
  watching: { label: "追踪中", cls: "is-watching" },
  succeeded: { label: "已就绪", cls: "is-succeeded" },
  failed: { label: "失败", cls: "is-failed" },
  timeout: { label: "超时", cls: "is-timeout" },
  cancelled: { label: "已停止", cls: "is-cancelled" },
};

const STAGE_LABEL: Record<string, string> = {
  skipped: "跳过",
  pending: "等待中",
  running: "构建中",
  succeeded: "成功",
  syncing: "同步中",
  synced: "已同步",
  degraded: "降级异常",
  failed: "失败",
  timeout: "超时",
};

function stageClass(status: string): string {
  if (status === "succeeded" || status === "synced") return "is-ok";
  if (status === "failed" || status === "degraded" || status === "timeout") return "is-fail";
  if (status === "running" || status === "syncing") return "is-running";
  return "is-muted";
}

function WatchStatusIcon({ status }: { status: string }) {
  if (status === "watching") return <Loader2 size={13} className="chat-step-spin" />;
  if (status === "succeeded") return <CheckCircle2 size={13} />;
  if (status === "failed") return <XCircle size={13} />;
  return <Clock size={13} />;
}

export function DeployWatchPanel({ compact = false }: { compact?: boolean }) {
  const [envFilter, setEnvFilter] = useState<"" | "test" | "staging">("");
  const watchesQuery = useDeployWatches({
    environment: envFilter || undefined,
  });
  const probeWatch = useProbeDeployWatch();
  const stopWatch = useStopDeployWatch();

  const items = watchesQuery.data?.items ?? [];

  function handleProbe(watch: DeployWatch) {
    probeWatch.mutate(watch.id, {
      onSuccess: (updated) => {
        notify(
          `已探测 ${watch.repo_alias}：CI=${STAGE_LABEL[updated.ci_status] || updated.ci_status} · ArgoCD=${STAGE_LABEL[updated.deploy_status] || updated.deploy_status}`,
          updated.overall_status === "failed" ? "warning" : "success",
        );
      },
      onError: (err) => {
        notify(err instanceof ApiClientError ? err.message : "立即探测失败", "error");
      },
    });
  }

  function handleStop(watch: DeployWatch) {
    stopWatch.mutate(watch.id, {
      onSuccess: () => notify(`已停止追踪 ${watch.repo_alias} (${watch.environment})`, "success"),
      onError: (err) => {
        notify(err instanceof ApiClientError ? err.message : "停止追踪失败", "error");
      },
    });
  }

  return (
    <div className="collab-watch-panel">
      {!compact ? (
        <div className="collab-filter-bar">
          <div className="collab-segment" role="tablist" aria-label="按环境筛选">
            {(
              [
                ["", "全部环境"],
                ["test", "test"],
                ["staging", "staging"],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val || "all"}
                type="button"
                role="tab"
                aria-selected={envFilter === val}
                className={"collab-segment-btn" + (envFilter === val ? " is-active" : "")}
                onClick={() => setEnvFilter(val)}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="collab-filter-actions">
            <Link className="button-link" to="/settings#settings-pipelines">
              <Settings size={13} />
              <span>流水线与 Webhook 配置</span>
            </Link>
          </div>
        </div>
      ) : null}

      {watchesQuery.isLoading ? (
        <div className="skeleton detail" />
      ) : watchesQuery.isError ? (
        <ErrorState
          compact
          title="构建部署追踪加载失败"
          error={watchesQuery.error}
          onRetry={() => void watchesQuery.refetch()}
        />
      ) : items.length === 0 ? (
        <div className="collab-empty-wrap">
          <Empty
            title="暂无构建与部署追踪记录"
            detail="合入 test 分支或在对话中执行 /watch-deploy 即可开启 CI/CD 与 ArgoCD 联动追踪；到达终态后自动在公共群 @提醒 并解锁下游交付。"
          />
          <BringToChatAction
            className="agent-handoff-btn"
            handoff={buildChatHandoffState({ prefillSkillId: "watch-deploy" })}
          >
            <Activity size={13} />
            <span>在对话中运行 /watch-deploy</span>
          </BringToChatAction>
        </div>
      ) : (
        <div className="collab-card-list">
          {items.map((watch) => {
            const meta = OVERALL_META[watch.overall_status] ?? {
              label: watch.overall_status,
              cls: "is-cancelled",
            };
            const isWatching = watch.overall_status === "watching";
            return (
              <article
                key={watch.id}
                className={`collab-watch-card ${meta.cls}`}
                aria-label={`部署追踪 ${watch.repo_alias} ${watch.environment}`}
              >
                <header className="collab-watch-head">
                  <div className="collab-watch-identity">
                    <GitBranch size={14} />
                    <strong>{watch.repo_alias || "未命名仓库"}</strong>
                    <span className="collab-env-chip">{watch.environment}</span>
                    {watch.target_branch && watch.target_branch !== watch.environment ? (
                      <code className="collab-mono-chip">{watch.target_branch}</code>
                    ) : null}
                    {watch.commit_sha ? (
                      <code className="collab-mono-chip">{watch.commit_sha.slice(0, 8)}</code>
                    ) : null}
                  </div>
                  <div className="collab-watch-head-right">
                    <span className={`collab-status-pill ${meta.cls}`}>
                      <WatchStatusIcon status={watch.overall_status} />
                      <span>{meta.label}</span>
                    </span>
                    {isWatching ? (
                      <>
                        <button
                          type="button"
                          disabled={probeWatch.isPending}
                          onClick={() => handleProbe(watch)}
                        >
                          <RefreshCw size={12} />
                          <span>立即探测</span>
                        </button>
                        <button
                          type="button"
                          disabled={stopWatch.isPending}
                          onClick={() => handleStop(watch)}
                        >
                          <Square size={11} />
                          <span>停止</span>
                        </button>
                      </>
                    ) : null}
                  </div>
                </header>

                <div className="collab-stage-grid">
                  <div className="collab-stage-box">
                    <div className="collab-stage-head">
                      <span>CI/CD 构建</span>
                      <span className={`collab-stage-pill ${stageClass(watch.ci_status)}`}>
                        {STAGE_LABEL[watch.ci_status] || watch.ci_status}
                      </span>
                    </div>
                    <p className="collab-stage-summary">
                      {watch.ci_summary || "等待 CI/CD 状态更新（MCP 轮询或 Webhook 推送）"}
                    </p>
                    {watch.ci_url ? (
                      <a
                        className="collab-ext-link"
                        href={watch.ci_url}
                        target="_blank"
                        rel="noreferrer"
                      >
                        <span>查看构建日志</span>
                        <ExternalLink size={11} />
                      </a>
                    ) : null}
                  </div>

                  <div className="collab-stage-box">
                    <div className="collab-stage-head">
                      <span>ArgoCD 部署</span>
                      <span className={`collab-stage-pill ${stageClass(watch.deploy_status)}`}>
                        {STAGE_LABEL[watch.deploy_status] || watch.deploy_status}
                      </span>
                    </div>
                    <p className="collab-stage-summary">
                      {watch.deploy_summary || "等待 ArgoCD 同步结果"}
                    </p>
                    {watch.deploy_url ? (
                      <a
                        className="collab-ext-link"
                        href={watch.deploy_url}
                        target="_blank"
                        rel="noreferrer"
                      >
                        <span>查看 ArgoCD 应用</span>
                        <ExternalLink size={11} />
                      </a>
                    ) : null}
                  </div>
                </div>

                <footer className="collab-watch-foot">
                  <span>
                    触发人：{watch.owner_display_name || watch.owner || "未知"} · 模式：
                    <code>{watch.watch_mode}</code>
                  </span>
                  {watch.notify_members.length > 0 ? (
                    <span>终态提醒：{watch.notify_members.map((m) => `@${m}`).join(" ")}</span>
                  ) : null}
                  <span>
                    {watch.finished_at
                      ? `完成于 ${formatStamp(watch.finished_at)}`
                      : watch.last_checked_at
                        ? `最近探测 ${formatStamp(watch.last_checked_at)}`
                        : `创建于 ${formatStamp(watch.created_at)}`}
                  </span>
                </footer>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
