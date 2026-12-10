import { useEffect, useState } from "react";
import { ApiClientError } from "../../api/client.ts";
import { useMaterializeLog, useMaterializeWorkspace } from "../../api/local.ts";
import { ModalPortal } from "../../components/Ui.tsx";

export function MaterializeDialog({
  workspaceId,
  label = "挂载到本机",
  hint = "",
}: {
  workspaceId: string;
  label?: string;
  hint?: string;
}) {
  const materialize = useMaterializeWorkspace();
  const [open, setOpen] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const running = materialize.isPending;
  const progress = useMaterializeLog(workspaceId, open && running);
  const logs = Array.isArray(progress.data?.logs) ? progress.data.logs : [];

  function start() {
    setOpen(true);
    materialize.mutate(workspaceId, {
      onSuccess: () => setOpen(false),
    });
  }

  useEffect(() => {
    if (!open) return;
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      if (!running) setOpen(false);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, running]);

  return (
    <div className="materialize-trigger">
      {hint ? <span className="workspace-link-status virtual">{hint}</span> : null}
      <button type="button" disabled={running} onClick={start}>
        {running ? "准备中…" : label}
      </button>
      {open ? (
        <ModalPortal>
          <div
            className="dialog-overlay"
            onClick={() => {
              if (!running) setOpen(false);
            }}
          />
          <div className="dialog-content materialize-dialog" role="dialog" aria-label={label}>
            <h2>{label}</h2>
            <p>正在当前电脑创建仓库、分支与 Git worktree。完成后窗口自动关闭，进行中不会被误关。</p>
            <div className="materialize-dialog-body">
              <article className="job-panel">
                <button
                  type="button"
                  className="job-progress"
                  aria-expanded={logsOpen}
                  onClick={() => setLogsOpen((value) => !value)}
                >
                  <i className={running ? "running" : "pending"} />
                  <strong>{running ? "进行中" : "排队中"}</strong>
                  <span>{logs.at(-1) || "等待开始"}</span>
                  <small>{logsOpen ? "收起日志" : "查看日志"}</small>
                </button>
                {logsOpen ? (
                  <div className="job-logs">
                    {logs.length ? (
                      logs.map((line, index) => <code key={index}>{line}</code>)
                    ) : (
                      <code>暂无日志</code>
                    )}
                  </div>
                ) : null}
              </article>
            </div>
            {materialize.error instanceof ApiClientError ? (
              <p role="alert">{materialize.error.message}</p>
            ) : null}
            <div className="dialog-actions">
              <button
                type="button"
                disabled={running}
                title={running ? "挂载进行中，完成后自动关闭" : undefined}
                onClick={() => setOpen(false)}
              >
                {running ? "挂载进行中…" : "关闭"}
              </button>
            </div>
          </div>
        </ModalPortal>
      ) : null}
    </div>
  );
}
