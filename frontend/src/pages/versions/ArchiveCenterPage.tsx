import {
  useArchivedRequirements,
  useArchivedWorkspaces,
  useMembers,
  useReleases,
  useRepositories,
  useRestoreRequirement,
  useVersionNumbering,
  useWorkspaces,
} from "../../api/hooks.ts";
import { effectiveWorkspaceKind, useLocalMounts, useTeamMode } from "../../api/local.ts";
import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { AppShell } from "../../components/AppShell.tsx";
import {
  buildMemberDisplayMap,
  matchesOwnerFilter,
  OwnerBadge,
  OwnerFilterBar,
  ownerSearchText,
  useOwnerFilter,
} from "../../components/OwnerFilter.tsx";
import { Empty, ErrorState, formatShortStamp, Icon, Search } from "../../components/Ui.tsx";
import { workspaceDisplayTitle, workspaceSecondarySlug } from "../../lib/workspace-display.ts";
import { ArchiveReleaseDialog } from "./ArchiveReleaseDialog.tsx";
import { releaseDisplayName } from "./release-calendar.ts";
import { ReleaseDateField } from "./ReleaseDateField.tsx";
import { ArchiveWorkspaceButton } from "../workbench/ArchiveWorkspaceButton.tsx";

type View = "versions" | "requirements" | "workspaces";

export function ArchiveCenterPage() {
  const releases = useReleases(100, true);
  const repositories = useRepositories(100);
  const requirements = useArchivedRequirements();
  const archivedWorkspaces = useArchivedWorkspaces();
  const teamMode = useTeamMode();
  const members = useMembers(teamMode.enabled);
  const numbering = useVersionNumbering();
  const numberingEnabled = numbering.data?.enabled !== false;
  const workspaces = useWorkspaces(100, true);
  const mounts = useLocalMounts();
  const restoreRequirement = useRestoreRequirement();
  const currentMember = teamMode.currentMember;
  const [ownerFilter, setOwnerFilter] = useOwnerFilter(currentMember);
  const memberMap = useMemo(
    () => buildMemberDisplayMap(members.data?.items),
    [members.data?.items],
  );
  const [view, setView] = useState<View>("versions");
  const [search, setSearch] = useState("");
  const [versionId, setVersionId] = useState("");
  const [repositoryId, setRepositoryId] = useState("");
  const [from, setFrom] = useState("");
  const [until, setUntil] = useState("");
  const needle = search.trim().toLowerCase();
  const archivedReleases = (releases.data?.items ?? []).filter((item) => item.archived_at);
  const inRange = (date?: string | null) =>
    (!from && !until) || Boolean(date && (!from || date >= from) && (!until || date <= until));
  const requirementRows = useMemo(() => {
    const releaseItems = releases.data?.items ?? [];
    const workspaceItems = workspaces.data?.items ?? [];
    return (requirements.data?.items ?? []).map((requirement) => {
      const linkedReleases = releaseItems.filter((release) =>
        (release.requirement_ids ?? []).includes(requirement.id),
      );
      const linkedWorkspaces = workspaceItems.filter(
        (workspace) => workspace.requirement_id === requirement.id,
      );
      const repositoryIds = [
        ...new Set(
          linkedWorkspaces.flatMap((workspace) =>
            (workspace.repositories ?? []).map((item) => item.repository_id),
          ),
        ),
      ];
      return { requirement, linkedReleases, linkedWorkspaces, repositoryIds };
    });
  }, [releases.data?.items, requirements.data?.items, workspaces.data?.items]);
  const ownerScopedReleases = archivedReleases.filter((release) => {
    if (ownerFilter === "all") return true;
    const releaseReqs = requirementRows.filter(
      ({ requirement, linkedReleases }) =>
        !requirement.cancelled_at && linkedReleases.some((item) => item.id === release.id),
    );
    return releaseReqs.some(({ requirement }) =>
      matchesOwnerFilter(requirement.owner, ownerFilter, currentMember),
    );
  });
  const visibleReleases = ownerScopedReleases
    .filter(
      (item) =>
        (!needle || `${item.name} ${item.notes_md}`.toLowerCase().includes(needle)) &&
        inRange(item.release_date),
    )
    .sort((left, right) => (right.release_date || "").localeCompare(left.release_date || ""));
  const ownerScopedRequirementRows = requirementRows.filter(({ requirement }) =>
    matchesOwnerFilter(requirement.owner, ownerFilter, currentMember),
  );
  const repositoryOptions = useMemo(() => {
    const aliases = new Map(
      (repositories.data?.items ?? []).map((repository) => [repository.id, repository.alias]),
    );
    return [...new Set(ownerScopedRequirementRows.flatMap((row) => row.repositoryIds))]
      .map((id) => ({ id, alias: aliases.get(id) || id }))
      .sort((left, right) => left.alias.localeCompare(right.alias));
  }, [repositories.data?.items, ownerScopedRequirementRows]);
  const visibleRequirements = ownerScopedRequirementRows.filter(
    ({ requirement, linkedReleases, linkedWorkspaces, repositoryIds }) => {
      const text = [
        requirement.key,
        requirement.title,
        ownerSearchText(requirement.owner, memberMap),
        ...linkedWorkspaces.map((workspace) => workspace.slug),
        ...linkedReleases.map((release) => release.name),
        ...repositoryIds.map(
          (id) => repositories.data?.items.find((repository) => repository.id === id)?.alias || "",
        ),
      ]
        .join(" ")
        .toLowerCase();
      const date = linkedReleases.find((release) => release.release_date)?.release_date;
      return (
        (!needle || text.includes(needle)) &&
        (!versionId || linkedReleases.some((release) => release.id === versionId)) &&
        (!repositoryId || repositoryIds.includes(repositoryId)) &&
        inRange(date)
      );
    },
  );
  const requirementGroups = [
    ...new Set(
      visibleRequirements.map(
        (row) => row.linkedReleases.find((release) => release.release_date)?.release_date || "",
      ),
    ),
  ].sort((left, right) => (!left ? 1 : !right ? -1 : right.localeCompare(left)));
  const ownerScopedWorkspaces = (archivedWorkspaces.data?.items ?? []).filter((workspace) =>
    matchesOwnerFilter(workspace.owner, ownerFilter, currentMember),
  );
  const visibleWorkspaces = ownerScopedWorkspaces.filter(
    (workspace) =>
      !needle ||
      `${workspace.slug} ${workspace.description} ${ownerSearchText(workspace.owner, memberMap)}`
        .toLowerCase()
        .includes(needle),
  );
  const archiveOwners = [
    ...requirementRows.map((row) => row.requirement.owner),
    ...(archivedWorkspaces.data?.items ?? []).map((ws) => ws.owner),
  ];

  return (
    <AppShell>
      <section className="page enter archive-center">
        <div className="workspace-breadcrumb">
          <Link to="/versions">版本</Link>
          <span>/</span>
          <span>归档中心</span>
        </div>
        <header className="agent-page-header">
          <div className="agent-page-title-group">
            <h1 className="agent-page-title">归档中心</h1>
          </div>
          <div className="agent-page-actions">
            <OwnerFilterBar
              compact
              value={ownerFilter}
              onChange={setOwnerFilter}
              members={members.data?.items}
              currentMember={currentMember}
              ownersInList={archiveOwners}
              ariaLabel="按负责人筛选归档"
            />
            <Search
              ariaLabel="搜索归档"
              value={search}
              placeholder={
                view === "requirements"
                  ? "搜索需求编号、标题、Workspace 或仓库"
                  : view === "workspaces"
                    ? "搜索 Workspace 名称或说明"
                    : "搜索版本号或说明"
              }
              onChange={setSearch}
            />
          </div>
        </header>
        <div className="archive-filters">
          {view === "requirements" ? (
            <>
              <select
                aria-label="筛选版本"
                value={versionId}
                onChange={(event) => setVersionId(event.target.value)}
              >
                <option value="">全部版本</option>
                {archivedReleases.map((release) => (
                  <option key={release.id} value={release.id}>
                    {release.name}
                  </option>
                ))}
              </select>
              <select
                aria-label="筛选仓库"
                value={repositoryId}
                onChange={(event) => setRepositoryId(event.target.value)}
              >
                <option value="">全部仓库</option>
                {repositoryOptions.map((repository) => (
                  <option key={repository.id} value={repository.id}>
                    {repository.alias}
                  </option>
                ))}
              </select>
            </>
          ) : null}
          <label>
            发布起始
            <ReleaseDateField compact label="发布起始日期" value={from} onChange={setFrom} />
          </label>
          <label>
            截止
            <ReleaseDateField compact label="发布截止日期" value={until} onChange={setUntil} />
          </label>
          <div className="archive-view-switch" role="group" aria-label="归档视图">
            {(
              [
                ["versions", "版本", ownerScopedReleases.length],
                ["requirements", "需求", ownerScopedRequirementRows.length],
                ["workspaces", "Workspace", ownerScopedWorkspaces.length],
              ] as const
            ).map(([key, label, count]) => (
              <button
                key={key}
                type="button"
                className={view === key ? "active" : ""}
                aria-pressed={view === key}
                onClick={() => setView(key)}
              >
                {label} <small>{count}</small>
              </button>
            ))}
          </div>
        </div>
        {from && until && from > until ? (
          <p className="error-box">起始日期不能晚于截止日期。</p>
        ) : null}
        {view === "versions" ? (
          releases.isLoading ? (
            <div className="skeleton detail" />
          ) : releases.isError ? (
            <ErrorState
              title="归档版本加载失败"
              error={releases.error}
              onRetry={() => void releases.refetch()}
            />
          ) : (
            <div className="archive-version-list">
              {visibleReleases.length ? (
                visibleReleases.map((release) => {
                  const linkedReqs = requirementRows.filter(
                    ({ requirement, linkedReleases }) =>
                      !requirement.cancelled_at &&
                      linkedReleases.some((item) => item.id === release.id) &&
                      matchesOwnerFilter(requirement.owner, ownerFilter, currentMember),
                  );
                  const workspaceCount = new Set(
                    linkedReqs.flatMap(({ linkedWorkspaces }) =>
                      linkedWorkspaces.map((workspace) => workspace.id),
                    ),
                  ).size;
                  return (
                    <article key={release.id}>
                      <div className="archive-version-summary">
                        <Link to={"/versions/" + release.id}>
                          <span className="archive-label">已归档</span>
                          <h2>{releaseDisplayName(release, numberingEnabled)}</h2>
                          {release.notes_md ? <p>{release.notes_md}</p> : null}
                          <div>
                            <span>发布 {release.release_date || "待定"}</span>
                            <span>
                              {linkedReqs.length} 个需求 · {workspaceCount} 个 Workspace
                            </span>
                          </div>
                          {release.archived_at ? (
                            <small>归档于 {formatShortStamp(release.archived_at)}</small>
                          ) : null}
                        </Link>
                        <ArchiveReleaseDialog
                          releaseId={release.id}
                          name={releaseDisplayName(release, numberingEnabled)}
                          mode="restore"
                        />
                      </div>
                      <div className="archive-version-requirements">
                        {linkedReqs.length ? (
                          linkedReqs.map(({ requirement }) => (
                            <Link
                              className="archive-version-requirement"
                              key={requirement.id}
                              to={"/requirements/" + requirement.id}
                            >
                              <b>{requirement.key}</b>
                              <strong>{requirement.title}</strong>
                              {ownerFilter !== "mine" ? (
                                <OwnerBadge
                                  owner={requirement.owner}
                                  memberMap={memberMap}
                                  currentMember={currentMember}
                                />
                              ) : null}
                            </Link>
                          ))
                        ) : (
                          <p className="is-empty">没有关联需求</p>
                        )}
                      </div>
                    </article>
                  );
                })
              ) : (
                <Empty
                  title={archivedReleases.length ? "没有匹配的版本" : "暂无归档版本"}
                  detail={
                    archivedReleases.length
                      ? "试试清空搜索词或调整发布日期范围。"
                      : "发布并归档后的版本会保留在这里。"
                  }
                />
              )}
            </div>
          )
        ) : null}
        {view === "requirements" ? (
          requirements.isLoading ? (
            <div className="skeleton detail" />
          ) : requirements.isError ? (
            <ErrorState
              title="归档需求加载失败"
              error={requirements.error}
              onRetry={() => void requirements.refetch()}
            />
          ) : (
            <>
              {visibleRequirements.length ? (
                requirementGroups.map((date) => {
                  const groupRows = visibleRequirements.filter(
                    (row) =>
                      (row.linkedReleases.find((release) => release.release_date)?.release_date ||
                        "") === date,
                  );
                  return (
                    <section className="archive-date-group" key={date || "undated"}>
                      <header>
                        <h2>{date || "发布日期待定"}</h2>
                        <small>{groupRows.length} 个需求</small>
                      </header>
                      <div>
                        {groupRows.map(({ requirement, linkedReleases, linkedWorkspaces }) => (
                          <article key={requirement.id}>
                            <Link
                              className="archive-requirement-title"
                              to={"/requirements/" + requirement.id}
                            >
                              <b>{requirement.key}</b>
                              <strong>{requirement.title}</strong>
                              {ownerFilter !== "mine" ? (
                                <OwnerBadge
                                  owner={requirement.owner}
                                  memberMap={memberMap}
                                  currentMember={currentMember}
                                />
                              ) : null}
                              {requirement.cancelled_at ? (
                                <span className="archive-label">需求取消</span>
                              ) : null}
                              <Icon name="arrow" />
                            </Link>
                            <div className="archive-requirement-meta">
                              {linkedReleases.map((release) => {
                                const display = releaseDisplayName(release, numberingEnabled);
                                return (
                                  <Link key={release.id} to={"/versions/" + release.id}>
                                    {display}
                                    {display !== release.release_date ? (
                                      <span>{release.release_date || "发布日期待定"}</span>
                                    ) : null}
                                  </Link>
                                );
                              })}
                              {linkedWorkspaces.map((workspace) => (
                                <Link
                                  className="archive-workspace-link"
                                  key={workspace.id}
                                  to={"/workspaces/" + workspace.id}
                                >
                                  Workspace · {workspace.slug}
                                </Link>
                              ))}
                            </div>
                            {requirement.cancelled_at ? (
                              <button
                                type="button"
                                className="archive-restore"
                                disabled={restoreRequirement.isPending}
                                onClick={() => restoreRequirement.mutate(requirement.id)}
                              >
                                {restoreRequirement.isPending ? "恢复中…" : "恢复需求"}
                              </button>
                            ) : null}
                          </article>
                        ))}
                      </div>
                    </section>
                  );
                })
              ) : (
                <Empty title="没有匹配的归档需求" detail="试试更换搜索词、版本或仓库筛选条件。" />
              )}
            </>
          )
        ) : null}
        {view === "workspaces" ? (
          archivedWorkspaces.isLoading ? (
            <div className="skeleton detail" />
          ) : archivedWorkspaces.isError ? (
            <ErrorState
              title="归档 Workspace 加载失败"
              error={archivedWorkspaces.error}
              onRetry={() => void archivedWorkspaces.refetch()}
            />
          ) : (
            <div className="archive-version-list archive-workspace-list">
              {visibleWorkspaces.length ? (
                visibleWorkspaces.map((workspace) => (
                  <article key={workspace.id}>
                    <div className="archive-version-summary">
                      <Link to={"/workspaces/" + workspace.id}>
                        <span className="archive-label">已归档</span>
                        <h2>{workspaceDisplayTitle(workspace)}</h2>
                        {workspaceSecondarySlug(workspace) ? (
                          <p className="workspace-card-slug">
                            <code>{workspaceSecondarySlug(workspace)}</code>
                          </p>
                        ) : null}
                        <div>
                          <span>
                            {effectiveWorkspaceKind(workspace, mounts.data?.items) === "virtual"
                              ? "虚拟 Workspace"
                              : "本地 Workspace"}
                          </span>
                          <span>未关联需求</span>
                        </div>
                        {workspace.archived_at ? (
                          <small>归档于 {formatShortStamp(workspace.archived_at)}</small>
                        ) : null}
                      </Link>
                      <ArchiveWorkspaceButton
                        workspaceId={workspace.id}
                        slug={workspace.slug}
                        mode="restore"
                      />
                    </div>
                  </article>
                ))
              ) : (
                <Empty
                  title="暂无单独归档的 Workspace"
                  detail="未关联需求的 Workspace 单独归档后会出现在这里。"
                />
              )}
            </div>
          )
        ) : null}
      </section>
    </AppShell>
  );
}
