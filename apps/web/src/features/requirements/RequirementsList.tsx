import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useApiQuery } from "../../shared/hooks/useApiQuery.ts";
import { useWorkbenchRoot } from "../../shared/hooks/useWorkbenchRoot.ts";
import { clientWorkspace } from "../../shared/lib/client-platform";
import { type Requirement } from "../../shared/types.ts";
import { Empty } from "../../shared/ui/Empty.tsx";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
import { Icon } from "../../shared/ui/Icon.tsx";
import { Search } from "../../shared/ui/Search.tsx";
import { ScheduleRequirementDialog } from "../releases/ReleasePlanning";
import { ImportRequirementsDialog } from "./ImportRequirementsDialog.tsx";
import { NewRequirementDialog } from "./NewRequirementDialog.tsx";
import { requirementMatches } from "./requirement-search.ts";
import { VirtualWorkspaceDialog } from "./VirtualWorkspaceDialog.tsx";
export function RequirementsList() {
  const { data = [], error } = useApiQuery<Requirement[]>(["requirements"], "/requirements");
  const root = useWorkbenchRoot();
  const [search, setSearch] = useState("");
  const keyword = search.trim().toLowerCase();
  const items = useMemo(
    () =>
      data
        .filter((item) => requirementMatches(item, keyword))
        .map((item) => ({
          ...item,
          workspaces: item.workspaces?.map((workspace) =>
            clientWorkspace(workspace, root.parentFolder),
          ),
        })),
    [data, keyword, root.parentFolder],
  );
  return (
    <section className="page enter requirement-list-page">
      <div className="page-heading">
        <Search
          showShortcut={false}
          value={search}
          onChange={setSearch}
          placeholder="搜索编号、标题或 Workspace"
        />
        <div className="workspace-actions">
          <ImportRequirementsDialog />
          <NewRequirementDialog />
        </div>
      </div>
      {error ? (
        <ErrorState error={error} />
      ) : (
        <div className="list-panel">
          {items.length ? (
            items.map((item) => (
              <div className="requirement-list-entry" key={item.id}>
                <div className="list-row">
                  <Link className="key" to={"/requirements/" + item.id}>
                    {item.key}
                  </Link>
                  <div>
                    <Link className="requirement-title-link" to={"/requirements/" + item.id}>
                      <strong>{item.title}</strong>
                    </Link>
                    <span className="requirement-workspace-meta">
                      {(item.workspaces?.length === 1 && item.workspaces[0].kind === "virtual") ||
                      !item.workspaces?.length ? (
                        <VirtualWorkspaceDialog requirement={item} compact />
                      ) : (
                        <span className="workspace-link-status linked">已关联</span>
                      )}
                      <small className="requirement-workspace-name">
                        {item.workspaces?.length
                          ? item.workspaces.map((workspace) => workspace.slug).join("、")
                          : "待创建或绑定 Workspace"}
                      </small>
                      <small className="requirement-repository-count">
                        · {item.repositoryCount ?? 0} 仓库
                      </small>
                    </span>
                  </div>
                  <div className="requirement-schedule-actions">
                    <ScheduleRequirementDialog requirement={item} tagTrigger />
                  </div>
                  <Link
                    className="requirement-detail-arrow"
                    aria-label={"查看需求 " + item.key}
                    to={"/requirements/" + item.id}
                  >
                    <Icon name="arrow" />
                  </Link>
                </div>
              </div>
            ))
          ) : (
            <Empty
              title={keyword ? "没有匹配的需求" : "还没有需求"}
              detail={
                keyword
                  ? "试试编号、标题、Workspace 或发布日期。"
                  : "创建或导入需求后，可以快速绑定团队仓库与分支。"
              }
            />
          )}
        </div>
      )}
    </section>
  );
}
