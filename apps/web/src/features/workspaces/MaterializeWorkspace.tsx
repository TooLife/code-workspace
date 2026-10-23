import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../../shared/api/client";
import { type Workspace } from "../../shared/types.ts";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
import { materialize } from "../assistant/transport.ts";
import { JobPanel } from "../jobs/JobPanel.tsx";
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
  const [jobId, setJobId] = useState("");
  const [error, setError] = useState<unknown>(null);
  async function finish() {
    try {
      const job = await api<{ result?: { workspaceId?: string } }>("/jobs/" + jobId);
      if (job.result?.workspaceId)
        navigate("/workspaces/" + job.result.workspaceId, { replace: true });
    } catch (cause) {
      setError(cause);
    }
  }
  const status = hint ?? (workspace.needsSync ? "本机副本需要同步" : "");
  return (
    <div className="materialize-controls">
      {status && <span className="workspace-link-status virtual">{status}</span>}
      <button
        onClick={async () => {
          setError(null);
          try {
            setJobId((await materialize(workspace.id)).jobId);
          } catch (cause) {
            setError(cause);
          }
        }}
      >
        {label ?? (workspace.needsSync ? "同步本机副本" : "挂载到本机")}
      </button>
      {jobId && <JobPanel jobId={jobId} onDone={finish} />}{" "}
      {Boolean(error) && <ErrorState error={error} />}
    </div>
  );
}
