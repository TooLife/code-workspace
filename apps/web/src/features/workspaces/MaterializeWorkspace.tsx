import * as Dialog from "@radix-ui/react-dialog";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../../shared/api/client";
import { type Workspace } from "../../shared/types.ts";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
import { materialize } from "../assistant/transport.ts";
import { JobPanel } from "../jobs/JobPanel.tsx";

/**
 * Mount a workspace's repositories onto the browser's computer.
 *
 * The job's progress and its log used to be rendered inline beside the page actions, where the
 * header's `white-space: nowrap` let a single long path stretch it without limit. A dialog gives
 * the log a fixed width and a scrollable height, and keeps the operation in one place while it
 * runs. It cannot be dismissed until the job reaches a terminal state: closing it would unmount
 * the panel that is following the job, leaving the user with no way back to it.
 */
export function MaterializeWorkspace({
  workspace,
  label,
  hint,
}: {
  workspace: Workspace;
  label?: string;
  hint?: string;
}) {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [jobId, setJobId] = useState("");
  const [starting, setStarting] = useState(false);
  const [finished, setFinished] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const action = label ?? (workspace.needsSync ? "同步本机副本" : "挂载到本机");
  const status = hint ?? (workspace.needsSync ? "本机副本需要同步" : "");
  const running = Boolean(jobId) && !finished;

  async function start() {
    setError(null);
    setFinished(false);
    setStarting(true);
    setOpen(true);
    try {
      const job = await materialize(workspace.id);
      setJobId(job.jobId);
    } catch (cause) {
      setError(cause);
      setFinished(true);
    } finally {
      setStarting(false);
    }
  }
  async function finish() {
    try {
      const job = await api<{ result?: { workspaceId?: string } }>("/jobs/" + jobId);
      if (job.result?.workspaceId)
        navigate("/workspaces/" + job.result.workspaceId, { replace: true });
      // A successful mount has nothing left to read; a failure stays on screen with its reason.
      setOpen(false);
    } catch (cause) {
      setError(cause);
    }
  }

  return (
    <>
      <div className="materialize-trigger">
        {status && <span className="workspace-link-status virtual">{status}</span>}
        <button onClick={() => void start()} disabled={starting}>
          {starting ? "准备中…" : action}
        </button>
      </div>
      <Dialog.Root
        open={open}
        onOpenChange={(next) => {
          // Closing mid-operation would drop the job panel that is following it.
          if (!next && running) return;
          setOpen(next);
          if (!next) {
            setJobId("");
            setFinished(false);
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay" />
          <Dialog.Content
            className="dialog-content materialize-dialog"
            onEscapeKeyDown={(event) => {
              if (running) event.preventDefault();
            }}
            onPointerDownOutside={(event) => {
              if (running) event.preventDefault();
            }}
          >
            <Dialog.Title>{action}</Dialog.Title>
            <Dialog.Description>
              正在浏览器所在电脑创建仓库、分支与 Git
              worktree。完成后窗口自动关闭，进行中不会被误关。
            </Dialog.Description>
            {jobId ? (
              <div className="materialize-dialog-body">
                <JobPanel jobId={jobId} onFinish={() => setFinished(true)} onDone={finish} />
              </div>
            ) : (
              <p className="materialize-dialog-pending">正在创建任务…</p>
            )}
            <div className="dialog-actions">
              <button
                disabled={running}
                title={running ? "挂载进行中，完成后自动关闭" : undefined}
                onClick={() => setOpen(false)}
              >
                {running ? "挂载进行中…" : "关闭"}
              </button>
            </div>
            {Boolean(error) && <ErrorState error={error} />}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
