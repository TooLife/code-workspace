import type { ReactNode } from "react";
import { ArrowRight, Calendar, GitBranch, GripVertical } from "lucide-react";
import { Link } from "react-router-dom";
import type {
  Release,
  Repository,
  Requirement,
  TeamMember,
  WorkspaceDefinition,
} from "../../api/types.ts";
import { OwnerBadge } from "../../components/OwnerFilter.tsx";
import { EntitySessionsButton } from "../../components/EntitySessionsPanel.tsx";
import { endEntityDrag, startEntityDrag } from "../../lib/entity-dnd.ts";
import { releaseDisplayName } from "./release-calendar.ts";

export function plannedReleaseRepositories(
  requirements: Requirement[],
  workspaces: WorkspaceDefinition[],
  repositories: Repository[],
) {
  const planned = new Map<
    string,
    { id: string; alias: string; branches: string[]; reviewEnabled: boolean }
  >();
  for (const requirement of requirements) {
    const mounts = workspaces.filter((workspace) => workspace.requirement_id === requirement.id);
    const source = mounts.flatMap((workspace) => workspace.repositories ?? []);
    for (const entry of source) {
      const registered = repositories.find((repository) => repository.id === entry.repository_id);
      const current = planned.get(entry.repository_id) ?? {
        id: entry.repository_id,
        alias: registered?.alias || entry.repository_id,
        branches: [],
        reviewEnabled: registered?.review_enabled !== false,
      };
      if (entry.branch && !current.branches.includes(entry.branch))
        current.branches.push(entry.branch);
      planned.set(entry.repository_id, current);
    }
  }
  return [...planned.values()].sort(
    (left, right) => Number(!left.reviewEnabled) - Number(!right.reviewEnabled),
  );
}

export function requirementWorkspaceMeta(
  requirementId: string,
  workspaces: WorkspaceDefinition[],
  repoAliasById: Map<string, string>,
) {
  const linked = workspaces.filter((item) => item.requirement_id === requirementId);
  if (!linked.length) {
    return { hasWorkspace: false, repos: [] as string[], tooltip: "" };
  }
  const slugs = linked.map((item) => item.slug).join("、");
  const repos = [
    ...new Set(
      linked.flatMap((item) =>
        (item.repositories ?? []).map(
          (mount) => repoAliasById.get(mount.repository_id) || mount.repository_id,
        ),
      ),
    ),
  ];
  return {
    hasWorkspace: true,
    repos,
    tooltip: repos.length ? `${slugs} (${repos.join(", ")})` : slugs,
  };
}

export function VersionReleaseCard({
  batch,
  numberingEnabled,
  linkedCount,
  displayedRequirements,
  workspaces,
  repositories,
  repoAliasById,
  showOwnerBadge,
  memberMap,
  currentMember,
  statusMeta,
  toolAction,
  emptyDetail,
}: {
  batch: Release;
  numberingEnabled: boolean;
  linkedCount: number;
  displayedRequirements: Requirement[];
  workspaces: WorkspaceDefinition[];
  repositories: Repository[];
  repoAliasById: Map<string, string>;
  showOwnerBadge: boolean;
  memberMap: Map<string, TeamMember>;
  currentMember: string;
  statusMeta?: ReactNode;
  toolAction?: ReactNode;
  emptyDetail?: ReactNode;
}) {
  const displayName = releaseDisplayName(batch, numberingEnabled);
  const showDateTag = Boolean(batch.release_date) && displayName !== batch.release_date;
  const statusTone = batch.archived_at ? "archived" : batch.published_at ? "published" : "planned";
  const statusLabel = batch.archived_at
    ? "已归档"
    : batch.published_at
      ? "已发布"
      : batch.release_date
        ? "待发布"
        : "日期待定";
  const plannedRepos = plannedReleaseRepositories(displayedRequirements, workspaces, repositories);
  const reqCountLabel =
    displayedRequirements.length !== linkedCount
      ? `${displayedRequirements.length}/${linkedCount}`
      : String(displayedRequirements.length);

  return (
    <article
      className="vr-card is-draggable-entity"
      draggable
      onDragStart={(event) =>
        startEntityDrag(event, { type: "release", id: batch.id, label: displayName })
      }
      onDragEnd={endEntityDrag}
    >
      <header className="vr-card-head">
        <div className="vr-card-identity">
          <span
            className="entity-drag-grip"
            aria-hidden="true"
            title="拖动版本到底部对话框快速引用"
          >
            <GripVertical size={13} />
          </span>
          <Link className="vr-card-title-link" to={"/versions/" + batch.id} draggable={false}>
            <Calendar size={15} className="vr-cal-icon" />
            <h2>{displayName}</h2>
            {showDateTag ? <span className="vr-date-tag">{batch.release_date}</span> : null}
            <ArrowRight size={13} className="vr-title-arrow" />
          </Link>
          <span className={"vd-status-pill is-" + statusTone}>{statusLabel}</span>
          {statusMeta}
        </div>
        <div className="vr-card-tools">
          <span className="vr-card-metrics">
            <strong>{reqCountLabel}</strong> 需求
            <span className="vr-metric-dot" />
            <strong>{plannedRepos.length}</strong> 仓
          </span>
          <EntitySessionsButton
            entityType="release"
            entityId={batch.id}
            entityLabel={displayName}
            compact
          />
          {toolAction ? <div className="vr-skill-group">{toolAction}</div> : null}
        </div>
      </header>
      {batch.notes_md.trim() ? <p className="vr-card-notes">{batch.notes_md.trim()}</p> : null}
      <div className="vr-req-list">
        {displayedRequirements.length ? (
          displayedRequirements.map((requirement) => {
            const meta = requirementWorkspaceMeta(requirement.id, workspaces, repoAliasById);
            const shownRepos = meta.repos.slice(0, 2);
            const extraRepos = meta.repos.length - shownRepos.length;
            return (
              <Link
                className="vr-req-row is-draggable-entity"
                key={requirement.id}
                to={"/requirements/" + requirement.id}
                draggable
                onDragStart={(event) =>
                  startEntityDrag(
                    event,
                    {
                      type: "requirement",
                      id: requirement.id,
                      label: `${requirement.key} ${requirement.title}`,
                    },
                    { stopPropagation: true },
                  )
                }
                onDragEnd={endEntityDrag}
              >
                <span className="vd-req-key">{requirement.key}</span>
                <span className="vr-req-main">
                  <span className="vr-req-title">{requirement.title}</span>
                  {showOwnerBadge ? (
                    <OwnerBadge
                      owner={requirement.owner}
                      memberMap={memberMap}
                      currentMember={currentMember}
                    />
                  ) : null}
                </span>
                <span className="vr-req-repos" title={meta.tooltip || "未关联"}>
                  {shownRepos.length ? (
                    <>
                      {shownRepos.map((alias) => (
                        <span className="vr-repo-chip" key={alias}>
                          <GitBranch size={11} />
                          {alias}
                        </span>
                      ))}
                      {extraRepos > 0 ? <span className="vr-repo-more">+{extraRepos}</span> : null}
                    </>
                  ) : (
                    <span className="vr-repo-empty">
                      {meta.hasWorkspace ? "未挂载仓库" : "未关联"}
                    </span>
                  )}
                </span>
              </Link>
            );
          })
        ) : (
          <div className="vr-req-empty">
            <span>没有关联需求</span>
            {emptyDetail ?? <Link to={"/versions/" + batch.id}>进入版本添加需求 →</Link>}
          </div>
        )}
      </div>
    </article>
  );
}
