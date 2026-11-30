import { Link, useParams } from "react-router-dom";
import { useApiQuery } from "../../shared/hooks/useApiQuery.ts";
import { useWorkbenchRoot } from "../../shared/hooks/useWorkbenchRoot.ts";
import { clientWorkspace } from "../../shared/lib/client-platform";
import { parentDirectory } from "../../shared/lib/paths.ts";
import { type Workspace } from "../../shared/types.ts";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
import { Icon } from "../../shared/ui/Icon.tsx";
import { SoftPath } from "../../shared/ui/SoftPath.tsx";
import { AgentSessionList } from "../agent-sessions/AgentSessionList.tsx";
import { ArchivedNotice } from "../archive/ArchivedNotice.tsx";
import { ArchiveWorkspaceDialog } from "../archive/ArchiveWorkspaceDialog.tsx";
import { WorkspaceCommits } from "../commits/WorkspaceCommits";
import { BindWorkspaceDialog } from "../requirements/BindWorkspaceDialog.tsx";
import { LaunchControls } from "../tools/LaunchControls.tsx";
import { DeleteWorkspaceDialog } from "./DeleteWorkspaceDialog.tsx";
import { EditWorkspaceDialog } from "./EditWorkspaceDialog.tsx";
import { MaterializeWorkspace } from "./MaterializeWorkspace.tsx";
import { MergeBranchActions } from "./MergeBranchActions.tsx";
export function WorkspaceDetail() {
  const { id = "" } = useParams();
  const { data, error } = useApiQuery<Workspace>(["workspace", id], "/workspaces/" + id);
  const root = useWorkbenchRoot();
  if (error)
    return (
      <section className="page">
        <ErrorState error={error} />
      </section>
    );
  if (!data || !root.ready)
    return (
      <section className="page">
        <div className="skeleton detail" />
      </section>
    );
  const view = clientWorkspace(data, root.parentFolder);
  const virtual = view.kind === "virtual";
  const remoteOnly = view.hostKind === "local" && virtual;
  const missingRepositories = virtual
    ? 0
    : data.repositories.filter((repo) => !repo.pathExists).length;
  return (
    <section className="page enter workspace-detail-page">
      <ArchivedNotice
        archivedAt={data.archivedAt}
        restoreLabel={data.requirement ? "前往归档中心恢复需求" : "前往归档中心恢复 Workspace"}
      />
      <div className="workspace-breadcrumb">
        <Link to="/workspaces">工作台</Link>
        <span>/</span>
        <span>{data.slug}</span>
      </div>
      <header className="workspace-detail-header">
        <div className="workspace-detail-identity">
          <span className="workspace-detail-symbol">
            <Icon name="grid" />
          </span>
          <div>
            <h1>{data.slug}</h1>
            <p>{data.description || "未添加说明"}</p>
            {!virtual && view.filePath && (
              <div className="workspace-config-path">
                <SoftPath text={parentDirectory(view.filePath)} />
              </div>
            )}
            <div className="workspace-detail-meta">
              <span>{data.repositories.length} 个仓库</span>
              <span className="meta-divider" />
              <span>{virtual ? "虚拟 Workspace" : "本地 Workspace"}</span>
              <span>创建人 {data.creatorName || "未记录"}</span>
            </div>
          </div>
        </div>
        <div className="workspace-actions">
          {!data.requirement && (
            <ArchiveWorkspaceDialog
              workspace={{ id: data.id, slug: data.slug, archivedAt: data.archivedAt }}
            />
          )}
          {!remoteOnly && <DeleteWorkspaceDialog workspace={view} />}
          {view.needsSync && !data.archivedAt && <MaterializeWorkspace workspace={view} />}
          {virtual ? (
            !data.archivedAt && <MaterializeWorkspace workspace={view} />
          ) : missingRepositories ? (
            !data.archivedAt && (
              <MaterializeWorkspace
                workspace={view}
                hint={`${missingRepositories} 个仓库未在本机就绪`}
                label="补齐本机仓库"
              />
            )
          ) : (
            <LaunchControls workspace={view} />
          )}
        </div>
      </header>
      <section className="workspace-requirement-section">
        <h2>关联需求</h2>
        {data.requirement ? (
          <Link className="workspace-requirement-link" to={"/requirements/" + data.requirement.id}>
            <span>{data.requirement.key}</span>
            <strong>{data.requirement.title}</strong>
            <Icon name="arrow" />
          </Link>
        ) : (
          <p>尚未关联需求</p>
        )}
        {!data.requirement && !data.archivedAt && <BindWorkspaceDialog workspaceId={data.id} />}
      </section>
      <section className="workspace-agents-panel">
        <div className="workspace-section-heading">
          <h2>Agent 会话</h2>
        </div>
        <AgentSessionList key={data.id} workspaceId={data.id} virtual={virtual} />
      </section>
      <article className="workspace-repositories-panel">
        <div className="workspace-section-heading">
          <h2>
            仓库挂载 <small>{data.repositories.length}</small>
          </h2>
          {!data.archivedAt && <EditWorkspaceDialog workspace={view} />}
        </div>
        {data.repositories.length === 0 && (
          <div className="workspace-repositories-empty">
            暂无挂载仓库，点击“编辑 Workspace”添加。
          </div>
        )}
        {data.repositories.map((repo, index) => (
          <div className="workspace-mount" key={repo.alias + index}>
            <div className="workspace-mount-main">
              <span className={"mount-symbol" + (virtual ? " virtual" : "")}>
                <Icon name="repo" />
              </span>
              <div className="mount-content">
                <div className="mount-title">
                  <strong>{repo.alias}:</strong>
                  <code className="mount-branch-name">{repo.branch || "未记录分支"}</code>
                  {!virtual && <span className="mount-mode">{repo.fromMode}</span>}
                  <span
                    className={
                      "mount-status " +
                      (virtual ? "virtual" : repo.pathExists ? "available" : "missing")
                    }
                  >
                    {virtual ? "虚拟" : repo.pathExists ? "本地" : "路径缺失"}
                  </span>
                </div>
              </div>
              <div className="mount-actions">
                {!virtual && repo.pathExists && !data.archivedAt && repo.branch && (
                  <MergeBranchActions
                    workspaceId={data.id}
                    mountIndex={index}
                    alias={repo.alias}
                    branch={repo.branch}
                  />
                )}
                {!virtual && <LaunchControls workspace={view} mountIndex={index} compact />}
              </div>
            </div>
            <WorkspaceCommits
              remote={virtual}
              key={
                data.id +
                ":" +
                repo.alias +
                ":" +
                repo.branch +
                ":" +
                repo.fromBranch +
                ":" +
                repo.folderPath +
                ":" +
                repo.commitCompareBranch
              }
              workspaceId={data.id}
              mountIndex={index}
              compareBranch={repo.commitCompareBranch || "production"}
              mountKey={
                repo.alias +
                ":" +
                repo.branch +
                ":" +
                repo.fromBranch +
                ":" +
                repo.folderPath +
                ":" +
                repo.commitCompareBranch
              }
            />
          </div>
        ))}
      </article>
    </section>
  );
}
