import { Link } from "react-router-dom";
import { useWorkbenchRoot } from "../../shared/hooks/useWorkbenchRoot.ts";
import { clientWorkspace } from "../../shared/lib/client-platform";
import { type RepoRef, type Requirement } from "../../shared/types.ts";
import { Icon } from "../../shared/ui/Icon.tsx";
import { AgentSessionList } from "../agent-sessions/AgentSessionList.tsx";
import { JobPanel } from "../jobs/JobPanel.tsx";
export function RequirementMountList({
  repos,
  modeFor,
}: {
  repos: RepoRef[];
  modeFor: (repo: RepoRef) => string;
}) {
  return (
    <ul className="requirement-mount-list">
      {repos.map((repo, index) => (
        <li
          key={(repo.repositoryId || repo.alias) + index}
          title={repo.fromRef ? "基线 " + repo.fromRef : undefined}
        >
          <strong>{repo.alias}</strong>
          <code>{repo.branch || "未记录分支"}</code>
          <span className="repo-mode-pill">{modeFor(repo)}</span>
        </li>
      ))}
    </ul>
  );
}

export function RequirementWorkspacePanel({ data, jobId }: { data: Requirement; jobId: string }) {
  const root = useWorkbenchRoot();
  const linked = (
    data.workspaces?.length ? data.workspaces : data.workspace ? [data.workspace] : []
  ).map((workspace) => clientWorkspace(workspace, root.parentFolder));
  return (
    <article className="panel requirement-workspace-panel">
      {jobId && <JobPanel variant="card" jobId={jobId} />}
      {linked.length ? (
        <>
          <div className="panel-heading">
            <h3>
              关联 Workspace <small>{linked.length}</small>
            </h3>
          </div>
          <div className="requirement-workspace-list">
            {linked.map((workspace) => {
              const repos = workspace.repositories || [];
              const description = workspace.description?.trim() || "未添加说明";
              return (
                <section className="requirement-workspace-item" key={workspace.id}>
                  <div className="requirement-workspace-row">
                    <div className="requirement-workspace-title">
                      <strong title={workspace.slug}>{workspace.slug}</strong>
                      <span
                        className={
                          "workspace-kind-pill " +
                          (workspace.kind === "virtual" ? "virtual" : "local")
                        }
                      >
                        {workspace.kind === "virtual" ? "虚拟" : "本地"}
                        {workspace.creatorName ? " · " + workspace.creatorName : ""}
                      </span>
                    </div>
                    <Link to={"/workspaces/" + workspace.id}>
                      查看 <Icon name="arrow" />
                    </Link>
                  </div>
                  <p className="requirement-workspace-path" title={description}>
                    {description}
                  </p>
                  {repos.length ? (
                    <RequirementMountList
                      repos={repos}
                      modeFor={(repo) =>
                        workspace.kind === "virtual"
                          ? "虚拟"
                          : repo.fromMode || repo.mode || "未记录模式"
                      }
                    />
                  ) : (
                    <p className="requirement-workspace-empty">暂无仓库挂载</p>
                  )}
                  <AgentSessionList
                    workspaceId={workspace.id}
                    virtual={workspace.kind === "virtual"}
                    embedded
                  />
                </section>
              );
            })}
          </div>
          {data.repositories.length > 0 && (
            <details className="expected-repositories">
              <summary>
                预期仓库映射 <span>{data.repositories.length}</span>
              </summary>
              <RequirementMountList
                repos={data.repositories}
                modeFor={(repo) => repo.mode || "未记录模式"}
              />
            </details>
          )}
        </>
      ) : data.repositories.length ? (
        <>
          <div className="panel-heading">
            <h3>
              预期仓库映射 <small>{data.repositories.length}</small>
            </h3>
          </div>
          <RequirementMountList
            repos={data.repositories}
            modeFor={(repo) => repo.mode || "未记录模式"}
          />
        </>
      ) : (
        <>
          <div className="panel-heading">
            <h3>关联 Workspace</h3>
          </div>
          <p>尚未关联 Workspace。可以从右上角关联已有 Workspace，或新建一个。</p>
        </>
      )}
    </article>
  );
}
