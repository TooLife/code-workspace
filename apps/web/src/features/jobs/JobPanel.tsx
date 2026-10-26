import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api } from "../../shared/api/client";
import { type Job } from "../../shared/types.ts";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
import { notify } from "../../shared/ui/notifications";
export const JOB_DONE = new Set(["succeeded", "failed", "cancelled", "interrupted"]);

export function jobStateLabel(state: string) {
  return (
    (
      {
        pending: "排队中",
        queued: "排队中",
        running: "进行中",
        succeeded: "已完成",
        failed: "失败",
        cancelled: "已取消",
        interrupted: "已中断",
      } as Record<string, string>
    )[state] || state
  );
}

export function JobPanel({
  jobId,
  onDone,
  onFinish,
  variant = "inline",
}: {
  jobId: string;
  onDone?: (job: Job) => void;
  /** Called once for every terminal state, so a host can also react to a failure. */
  onFinish?: (job: Job) => void;
  variant?: "inline" | "card";
}) {
  const client = useQueryClient();
  const notified = useRef("");
  const logsRef = useRef<HTMLDivElement>(null);
  const [logsOpen, setLogsOpen] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<unknown>(null);
  const { data, error } = useQuery({
    queryKey: ["job", jobId],
    queryFn: () => api<Job>("/jobs/" + jobId),
    refetchInterval: (result) =>
      JOB_DONE.has(String(result.state.data?.state)) &&
      !(result.state.data as Job & { pendingSync?: boolean })?.pendingSync
        ? false
        : 800,
  });
  const logs = data?.logs || [];
  useEffect(() => {
    if (data && JOB_DONE.has(data.state) && notified.current !== jobId) {
      notified.current = jobId;
      notify(
        data.error || logs.at(-1) || (data.state === "succeeded" ? "操作已完成" : "任务未完成"),
        data.state === "succeeded" ? "success" : "error",
        "job:" + jobId,
      );
      if (data.state === "succeeded") {
        void client.invalidateQueries({ predicate: (q) => q.queryKey[0] !== "job" });
      }
      onFinish?.(data);
      if (data.state === "succeeded") onDone?.(data);
    }
  }, [data, jobId, client, onDone, onFinish, logs]);
  useEffect(() => {
    if (logsOpen && logsRef.current) logsRef.current.scrollTop = logsRef.current.scrollHeight;
  }, [logsOpen, logs]);
  const report = data?.result as { snapshot?: { version: { id: string } } } | undefined;
  if (
    data?.state === "succeeded" &&
    !(data as Job & { pendingSync?: boolean }).pendingSync &&
    !report?.snapshot
  )
    return null;
  const state = data?.state || "pending";
  const slug = data?.input?.slug || "正在创建";
  const progress = (
    <button
      type="button"
      className="job-progress"
      aria-expanded={logsOpen}
      aria-controls={"job-logs-" + jobId}
      onClick={() => setLogsOpen((open) => !open)}
    >
      <i className={state} />
      <strong>{jobStateLabel(state)}</strong>
      <span>{logs.at(-1) || "等待开始"}</span>
      <small>{logsOpen ? "收起日志" : "查看日志"}</small>
    </button>
  );
  const details = logsOpen ? (
    <div className="job-logs" id={"job-logs-" + jobId} ref={logsRef}>
      {logs.map((line, index) => (
        <code key={index}>{line}</code>
      ))}
      {data?.error && <p role="alert">{data.error}</p>}
      {!logs.length && !data?.error && <code>暂无日志</code>}
    </div>
  ) : null;
  if (variant === "card")
    return (
      <article
        className={"workspace-card workspace-creating-card" + (logsOpen ? " logs-open" : "")}
      >
        <div className="card-top workspace-card-heading">
          <h2 title={slug}>{slug}</h2>
          <span className="workspace-kind-badge creating">创建中</span>
        </div>
        <p>正在准备本地仓库与分支</p>
        {progress}
        {details}
        {Boolean(error) && <ErrorState error={error} />}
      </article>
    );
  return (
    <article className="job-panel">
      {progress}
      {details}
      {report?.snapshot && (
        <button
          disabled={saved}
          onClick={async () => {
            try {
              await api(`/versions/${report.snapshot!.version.id}/local-reports`, {
                method: "POST",
                body: JSON.stringify(report),
              });
              setSaved(true);
              void client.invalidateQueries();
            } catch (cause) {
              setSaveError(cause);
            }
          }}
        >
          {saved ? "报告已保存到中心" : "保存审查报告到中心"}
        </button>
      )}
      {Boolean((data as Job & { pendingSync?: boolean })?.pendingSync) && (
        <p>本地任务已结束，状态待同步；助手会自动重试。</p>
      )}
      {Boolean(saveError) && <ErrorState error={saveError} />}
      {Boolean(error) && <ErrorState error={error} />}
    </article>
  );
}
