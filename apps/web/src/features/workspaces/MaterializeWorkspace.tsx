import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../../shared/api/client";
import { type Requirement, type Workspace } from "../../shared/types.ts";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
import { JobPanel } from "../jobs/JobPanel.tsx";
import { CreateWorkspaceDialog } from "./CreateWorkspaceDialog.tsx";
export function MaterializeWorkspace({ workspace }: { workspace: Workspace }) {
  const navigate = useNavigate();
  const [jobId, setJobId] = useState("");
  const [error, setError] = useState<unknown>(null);
  if (!workspace.requirement)
    return <span className="workspace-link-status virtual">请先关联需求再加载到本地</span>;
  const requirement: Requirement = {
    ...workspace.requirement,
    repositories: workspace.repositories
      .filter((repo) => repo.repositoryId)
      .map((repo) => ({ ...repo, repositoryId: repo.repositoryId!, mode: "checkout" })),
  };
  async function finish() {
    try {
      const job = await api<{ result?: { workspaceId?: string } }>("/jobs/" + jobId);
      if (job.result?.workspaceId)
        navigate("/workspaces/" + job.result.workspaceId, { replace: true });
    } catch (cause) {
      setError(cause);
    }
  }
  return (
    <div className="materialize-controls">
      <span className="workspace-link-status virtual">虚拟 Workspace</span>
      <CreateWorkspaceDialog
        requirement={requirement}
        materialize
        sourceWorkspaceId={workspace.id}
        onCreated={setJobId}
      />
      {jobId && <JobPanel jobId={jobId} onDone={finish} />}{" "}
      {Boolean(error) && <ErrorState error={error} />}
    </div>
  );
}
