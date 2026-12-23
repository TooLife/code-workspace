import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Loader2,
  RefreshCw,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { apiFetch } from "../api/client.ts";
import type { SystemUpdateJob, SystemUpdateStage, SystemUpdateStatus } from "../api/local.ts";

const STEPS: Array<{ id: SystemUpdateStage; label: string }> = [
  { id: "fetching", label: "拉取版本" },
  { id: "updating_code", label: "更新代码" },
  { id: "installing_deps", label: "安装依赖" },
  { id: "building_frontend", label: "构建前端" },
  { id: "syncing_backend", label: "后端与表结构" },
  { id: "restarting", label: "重启并重连" },
];

const STAGE_ORDER: Record<SystemUpdateStage, number> = {
  idle: -1,
  preflight: 0,
  fetching: 0,
  checking_changes: 0,
  updating_code: 1,
  installing_deps: 2,
  building_frontend: 3,
  syncing_backend: 4,
  restarting: 5,
  completed: 6,
  rolled_back: 6,
  failed: 6,
};

const STAGE_LABELS: Record<SystemUpdateStage, string> = {
  idle: "等待启动",
  preflight: "校验本机环境",
  fetching: "拉取 GitHub 发布标签",
  checking_changes: "分析依赖与表结构变更",
  updating_code: "切换本机仓库代码",
  installing_deps: "安装前端与客户端依赖（npm ci）",
  building_frontend: "构建新版前端静态产物",
  syncing_backend: "同步同机源码后端与表结构迁移",
  restarting: "正在重启客户端并等待新版上线…",
  completed: "更新已完成",
  rolled_back: "更新失败并已自动回滚至原版本",
  failed: "更新失败",
};

export function SystemUpdateProgress({
  initialJob,
  previousBootId,
  targetVersion,
  compact = false,
  onSettled,
}: {
  initialJob?: SystemUpdateJob | null;
  previousBootId: string;
  targetVersion: string;
  compact?: boolean;
  onSettled?: (
    outcome: "completed" | "failed" | "rolled_back",
    nextStatus?: SystemUpdateStatus,
  ) => void;
}) {
  const [job, setJob] = useState<SystemUpdateJob | null>(initialJob ?? null);
  const [reconnecting, setReconnecting] = useState(initialJob?.stage === "restarting");
  const [reconnectState, setReconnectState] = useState<
    "running" | "reloading" | "timeout" | "failed"
  >("running");
  const [logsExpanded, setLogsExpanded] = useState(!compact);
  const settledRef = useRef(false);
  const reconnectStartedRef = useRef<number | null>(null);

  useEffect(() => {
    if (initialJob) {
      setJob(initialJob);
    }
  }, [initialJob]);

  useEffect(() => {
    if (reconnectState !== "running") return;
    let cancelled = false;

    const poll = async () => {
      if (cancelled) return;
      try {
        const status = await apiFetch<SystemUpdateStatus>("/local/update/status");
        if (cancelled) return;
        const incomingJob = status?.job ?? null;
        if (incomingJob) setJob(incomingJob);

        const nextBootId = typeof status?.bootId === "string" ? status.bootId : "";
        const isOfflineServer = nextBootId === "offline-updater";
        if (isOfflineServer) {
          setReconnecting(true);
          return;
        }

        const isNewBoot = Boolean(nextBootId && previousBootId && nextBootId !== previousBootId);
        if (isNewBoot) {
          if (incomingJob?.stage === "rolled_back" || incomingJob?.stage === "failed") {
            setReconnectState("failed");
            setReconnecting(false);
            if (!settledRef.current) {
              settledRef.current = true;
              onSettled?.(incomingJob.stage, status);
            }
            return;
          }
          setReconnectState("reloading");
          setReconnecting(false);
          if (!settledRef.current) {
            settledRef.current = true;
            onSettled?.("completed", status);
          }
          window.setTimeout(() => {
            window.location.reload();
          }, 900);
          return;
        }

        if (incomingJob?.stage === "restarting") {
          setReconnecting(true);
          if (!reconnectStartedRef.current) reconnectStartedRef.current = Date.now();
        } else if (incomingJob?.stage === "rolled_back" || incomingJob?.stage === "failed") {
          setReconnectState("failed");
          setReconnecting(false);
          if (!settledRef.current) {
            settledRef.current = true;
            onSettled?.(incomingJob.stage, status);
          }
        } else if (incomingJob?.stage === "completed") {
          setReconnectState("reloading");
          setReconnecting(false);
          if (!settledRef.current) {
            settledRef.current = true;
            onSettled?.("completed", status);
          }
          window.setTimeout(() => {
            window.location.reload();
          }, 900);
        }
      } catch {
        // 客户端正在关闭或重启时网络断开属正常预期
        if (!cancelled) {
          setReconnecting(true);
          if (!reconnectStartedRef.current) reconnectStartedRef.current = Date.now();
          if (Date.now() - reconnectStartedRef.current > 90_000) {
            setReconnectState("timeout");
          }
        }
      }
    };

    const timer = window.setInterval(() => {
      void poll();
    }, 900);
    void poll();
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [onSettled, previousBootId, reconnectState]);

  const currentStage: SystemUpdateStage =
    reconnectState === "reloading"
      ? "completed"
      : reconnecting && (!job || STAGE_ORDER[job.stage] < STAGE_ORDER.restarting)
        ? job?.stage || "restarting"
        : job?.stage || "preflight";

  const currentRank = STAGE_ORDER[currentStage] ?? 0;
  const isError =
    currentStage === "failed" || currentStage === "rolled_back" || reconnectState === "timeout";
  const isDone = reconnectState === "reloading" || currentStage === "completed";

  return (
    <div className={"update-progress-panel" + (compact ? " is-compact" : "")} role="status">
      <div className="update-progress-head">
        <div className="update-progress-title">
          {isDone ? (
            <CheckCircle2 size={16} className="update-icon-ok" />
          ) : isError ? (
            <AlertTriangle size={16} className="update-icon-danger" />
          ) : (
            <Loader2 size={16} className="chat-step-spin update-icon-accent" />
          )}
          <strong>
            {reconnectState === "reloading"
              ? `已更新至 v${targetVersion}，正在刷新工作台…`
              : reconnectState === "timeout"
                ? "等待新版客户端上线超时（90 秒）"
                : STAGE_LABELS[currentStage]}
          </strong>
        </div>
        {job?.logs?.length ? (
          <button
            type="button"
            className="update-log-toggle"
            onClick={() => setLogsExpanded((prev) => !prev)}
          >
            {logsExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <span>执行日志（{job.logs.length}）</span>
          </button>
        ) : null}
      </div>

      <ol className="update-stepper" aria-label="更新步骤">
        {STEPS.map((step, index) => {
          const done = isDone || currentRank > index;
          const active = !isDone && !isError && currentRank === index;
          const failedHere = isError && currentRank === index;
          return (
            <li
              key={step.id}
              className={
                "update-step-item" +
                (done ? " is-done" : "") +
                (active ? " is-active" : "") +
                (failedHere ? " is-error" : "")
              }
            >
              <span className="update-step-dot" aria-hidden="true" />
              <span>{step.label}</span>
            </li>
          );
        })}
      </ol>

      {reconnecting && reconnectState === "running" ? (
        <p className="update-progress-hint">
          客户端正在重启或离线更新依赖，期间连接短暂中断属于正常现象，上线后将自动刷新页面。
        </p>
      ) : null}

      {reconnectState === "timeout" ? (
        <div className="update-alert-box is-danger" role="alert">
          <p>
            超过 90 秒仍未检测到新进程响应，请检查启动终端或本机日志（
            <code>~/.cwm-client/update-job.json</code>），手动启动 <code>npm start</code>{" "}
            后点击下方重试。
          </p>
          <button
            type="button"
            onClick={() => {
              reconnectStartedRef.current = Date.now();
              setReconnectState("running");
            }}
          >
            <RefreshCw size={13} />
            <span>重新检测连接</span>
          </button>
        </div>
      ) : null}

      {job?.error && (currentStage === "failed" || currentStage === "rolled_back") ? (
        <div className="update-alert-box is-danger" role="alert">
          <strong>{job.rolledBack ? "已自动回滚至原版本" : "更新未能完成"}</strong>
          <p>{job.error}</p>
          {job.rollbackError ? <p>回滚异常：{job.rollbackError}</p> : null}
        </div>
      ) : null}

      {job?.backupPath ? (
        <p className="update-progress-meta">
          升级前数据库备份：<code>{job.backupPath}</code>
        </p>
      ) : null}

      {logsExpanded && job?.logs?.length ? (
        <pre className="update-log-terminal" aria-label="更新执行日志">
          {job.logs
            .map(
              (entry) =>
                `[${entry.stage}] ${entry.level === "error" ? "ERR " : ""}${entry.message}`,
            )
            .join("\n")}
        </pre>
      ) : null}
    </div>
  );
}
