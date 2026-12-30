import { ApiClientError, apiFetch } from "../../api/client.ts";
import {
  useCancelRequirement,
  useCreateRequirement,
  useCreateWorkspace,
  useMembers,
  useReleases,
  useRepositories,
  useRequirements,
  useUpdateRequirement,
  useRestoreRequirement,
  useVersionNumbering,
  useWorkspaces,
} from "../../api/hooks.ts";
import {
  effectiveWorkspaceKind,
  sessionStatusLabel,
  sessionToolLabel,
  useAgentSessions,
  useLocalMounts,
  useMaterializeLog,
  useMaterializeWorkspace,
  useOpenAgentSession,
  useTeamMode,
  useTriggerRequirementPredevAnalysis,
} from "../../api/local.ts";
import {
  ArrowRight,
  Calendar,
  CheckCircle2,
  Clock,
  FileText,
  FolderGit2,
  GitBranch,
  GripVertical,
  Sparkles,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import ReactMarkdown from "react-markdown";
import { Link, useNavigate, useParams } from "react-router-dom";
import remarkGfm from "remark-gfm";
import { BringToChatAction } from "../../components/BringToChatAction.tsx";
import { EntitySessionsButton } from "../../components/EntitySessionsPanel.tsx";
import { buildChatHandoffState } from "../../lib/agent-handoff.ts";
import { endEntityDrag, startEntityDrag } from "../../lib/entity-dnd.ts";
import { isTemporaryRequirementKey } from "../../lib/requirement-key.ts";
import { workspaceDisplayTitle, workspaceSecondarySlug } from "../../lib/workspace-display.ts";
import { releaseDisplayName } from "../versions/release-calendar.ts";
import { AssociateWorkspaceDialog } from "./BindDialogs.tsx";
import { NewRequirementDialog } from "./NewRequirementDialog.tsx";
import { RequirementPredevPanel } from "./RequirementPredevPanel.tsx";
import { ScheduleListDialog } from "./ScheduleListDialog.tsx";
import { VirtualWorkspaceDialog } from "./VirtualWorkspaceDialog.tsx";
import { AppShell } from "../../components/AppShell.tsx";
import {
  buildMemberDisplayMap,
  matchesOwnerFilter,
  OwnerBadge,
  OwnerFilterBar,
  ownerSearchText,
  useOwnerFilter,
} from "../../components/OwnerFilter.tsx";
import {
  ArchivedNotice,
  Empty,
  ErrorState,
  formatShortStamp,
  ModalPortal,
  NotFoundState,
  notify,
  Search,
} from "../../components/Ui.tsx";
import { archivedRequirementIds } from "../workbench/WorkbenchPage.tsx";
import { workspaceSlugFrom } from "../workbench/WorkspaceEditorParts.tsx";

type RequirementFilter = "all" | "unscheduled" | "scheduled" | "unlinked" | "draft";

export function RequirementsPage() {
  const requirements = useRequirements(100);
  const releases = useReleases(100);
  const workspaces = useWorkspaces(100);
  const repositories = useRepositories(100);
  const teamMode = useTeamMode();
  const teamEnabled = teamMode.enabled;
  const members = useMembers(teamEnabled);
  const mounts = useLocalMounts();
  const navigate = useNavigate();
  const create = useCreateRequirement();
  const createWorkspace = useCreateWorkspace();
  const materializeWorkspace = useMaterializeWorkspace();
  const triggerPredev = useTriggerRequirementPredevAnalysis();
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<RequirementFilter>("all");
  const [creating, setCreating] = useState(false);
  const [submittingCreate, setSubmittingCreate] = useState(false);
  const [createError, setCreateError] = useState("");
  const keyword = search.trim().toLowerCase();
  const currentMember = teamMode.currentMember;
  const [ownerFilter, setOwnerFilter] = useOwnerFilter(currentMember);
  const memberMap = useMemo(
    () => buildMemberDisplayMap(members.data?.items),
    [members.data?.items],
  );
  const repoAliases = useMemo(
    () => new Map((repositories.data?.items ?? []).map((repo) => [repo.id, repo.alias])),
    [repositories.data],
  );
  const workspacesByReqId = useMemo(() => {
    const grouped = new Map<string, NonNullable<typeof workspaces.data>["items"]>();
    for (const workspace of workspaces.data?.items ?? []) {
      if (!workspace.requirement_id) continue;
      const list = grouped.get(workspace.requirement_id) ?? [];
      list.push(workspace);
      grouped.set(workspace.requirement_id, list);
    }
    return grouped;
  }, [workspaces.data]);
  const releaseByReqId = useMemo(() => {
    const map = new Map<string, NonNullable<typeof releases.data>["items"][number]>();
    for (const release of releases.data?.items ?? []) {
      if (release.archived_at) continue;
      for (const reqId of release.requirement_ids ?? []) {
        map.set(reqId, release);
      }
    }
    return map;
  }, [releases.data]);
  const archivedRequirements = useMemo(
    () => archivedRequirementIds(releases.data?.items),
    [releases.data?.items],
  );
  const openItems = useMemo(
    () =>
      (requirements.data?.items ?? []).filter(
        (item) => !archivedRequirements.has(item.id) && !item.cancelled_at,
      ),
    [requirements.data, archivedRequirements],
  );
  const ownerScopedItems = useMemo(
    () => openItems.filter((item) => matchesOwnerFilter(item.owner, ownerFilter, currentMember)),
    [openItems, ownerFilter, currentMember],
  );
  const filterCounts = useMemo(() => {
    let unscheduled = 0;
    let scheduled = 0;
    let unlinked = 0;
    let draft = 0;
    for (const item of ownerScopedItems) {
      if (releaseByReqId.has(item.id)) scheduled += 1;
      else unscheduled += 1;
      if (!(workspacesByReqId.get(item.id)?.length ?? 0)) unlinked += 1;
      if (isTemporaryRequirementKey(item.key)) draft += 1;
    }
    return { all: ownerScopedItems.length, unscheduled, scheduled, unlinked, draft };
  }, [ownerScopedItems, releaseByReqId, workspacesByReqId]);

  const items = ownerScopedItems.filter((item) => {
    const release = releaseByReqId.get(item.id);
    const related = workspacesByReqId.get(item.id) ?? [];
    if (filter === "unscheduled" && release) return false;
    if (filter === "scheduled" && !release) return false;
    if (filter === "unlinked" && related.length > 0) return false;
    if (filter === "draft" && !isTemporaryRequirementKey(item.key)) return false;
    if (!keyword) return true;
    const ownerText = ownerSearchText(item.owner, memberMap);
    const names = related.map((ws) => `${ws.slug} ${ws.description || ""}`).join(" ");
    const repoNames = related
      .flatMap((ws) => (ws.repositories ?? []).map((entry) => repoAliases.get(entry.repository_id)))
      .filter(Boolean)
      .join(" ");
    const versionText = release ? `${release.name} ${release.release_date || ""}` : "";
    return `${item.key} ${item.title} ${ownerText} ${names} ${repoNames} ${versionText}`
      .toLowerCase()
      .includes(keyword);
  });

  return (
    <AppShell>
      <section className="page enter rq-page">
        <header className="agent-page-header">
          <div className="agent-page-title-group">
            <h1 className="agent-page-title">需求</h1>
            <span className="agent-count-pill">{ownerScopedItems.length}</span>
          </div>
          <div className="agent-page-actions">
            <Search
              ariaLabel="搜索需求"
              value={search}
              placeholder="搜索编号、标题、Workspace、排期或仓库"
              onChange={setSearch}
            />
            <button type="button" className="primary" onClick={() => setCreating(true)}>
              新建需求
            </button>
          </div>
        </header>
        {openItems.length > 0 ? (
          <div className="wb-toolbar">
            <div className="wb-filter-tabs" role="tablist" aria-label="需求筛选">
              {(
                [
                  ["all", "全部", filterCounts.all],
                  ["unscheduled", "待排期", filterCounts.unscheduled],
                  ["scheduled", "已排期", filterCounts.scheduled],
                  ["unlinked", "待建 Workspace", filterCounts.unlinked],
                  ["draft", "临时编号", filterCounts.draft],
                ] as const
              ).map(([key, label, count]) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={filter === key}
                  className={"wb-filter-tab" + (filter === key ? " is-active" : "")}
                  onClick={() => setFilter(key)}
                >
                  <span>{label}</span>
                  <small>{count}</small>
                </button>
              ))}
            </div>
            <OwnerFilterBar
              value={ownerFilter}
              onChange={setOwnerFilter}
              members={members.data?.items}
              currentMember={currentMember}
              ownersInList={openItems.map((row) => row.owner)}
              ariaLabel="按负责人筛选需求"
            />
          </div>
        ) : null}
        {requirements.isLoading ? (
          <p className="muted">正在加载需求…</p>
        ) : requirements.isError ? (
          <ErrorState
            title="需求列表加载失败"
            error={requirements.error}
            onRetry={() => void requirements.refetch()}
          />
        ) : items.length ? (
          <div className="rq-table">
            <div className="rq-table-head">
              <span>需求</span>
              <span>Workspace / 仓库</span>
              <span>发布排期</span>
              <span />
            </div>
            {items.map((item) => {
              const related = workspacesByReqId.get(item.id) ?? [];
              const names = related.map((workspace) => workspace.slug);
              const virtualOnly =
                related.length === 1 &&
                related[0] != null &&
                effectiveWorkspaceKind(related[0], mounts.data?.items) === "virtual";
              const mountedRepos = [
                ...new Set(
                  related.flatMap((workspace) =>
                    (workspace.repositories ?? []).map(
                      (repository) =>
                        repoAliases.get(repository.repository_id) || repository.repository_id,
                    ),
                  ),
                ),
              ];
              const shownRepos = mountedRepos.slice(0, 2);
              const extraRepos = mountedRepos.length - shownRepos.length;
              const release = releaseByReqId.get(item.id);
              const acceptanceTotal = item.acceptance_items?.length ?? 0;
              const acceptanceDone = (item.acceptance_items ?? []).filter((entry) =>
                Boolean(entry.checked_at),
              ).length;
              return (
                <div
                  className="rq-table-row is-draggable-entity"
                  key={item.id}
                  draggable
                  onDragStart={(event) =>
                    startEntityDrag(event, {
                      type: "requirement",
                      id: item.id,
                      label: `${item.key} ${item.title}`,
                    })
                  }
                  onDragEnd={endEntityDrag}
                >
                  <div className="rq-col-main">
                    <span
                      className="entity-drag-grip"
                      aria-hidden="true"
                      title="拖动到底部对话框快速引用"
                    >
                      <GripVertical size={13} />
                    </span>
                    <Link
                      className="vd-req-key rq-key-link"
                      to={"/requirements/" + item.id}
                      draggable={false}
                    >
                      {item.key}
                    </Link>
                    <div className="rq-title-block">
                      <Link
                        className="rq-title-link"
                        to={"/requirements/" + item.id}
                        title={item.title}
                      >
                        <strong>{item.title}</strong>
                      </Link>
                      {teamEnabled && ownerFilter !== "mine" ? (
                        <OwnerBadge
                          owner={item.owner}
                          memberMap={memberMap}
                          currentMember={currentMember}
                        />
                      ) : null}
                      {acceptanceTotal > 0 ? (
                        <span
                          className="rq-accept-chip"
                          title={`验收项 ${acceptanceDone}/${acceptanceTotal}`}
                        >
                          <CheckCircle2 size={11} />
                          {acceptanceDone}/{acceptanceTotal}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  <div
                    className="rq-col-ws"
                    title={
                      names.length
                        ? `${names.join("、")}${mountedRepos.length ? ` (${mountedRepos.join(", ")})` : ""}`
                        : "尚未关联 Workspace"
                    }
                  >
                    {!related.length || virtualOnly ? (
                      <>
                        <VirtualWorkspaceDialog
                          requirementId={item.id}
                          requirement={item}
                          workspace={virtualOnly ? related[0] : undefined}
                          compact
                        />
                        {virtualOnly && shownRepos.length ? (
                          <>
                            {shownRepos.map((alias) => (
                              <span className="wb-repo-pill" key={alias}>
                                <FolderGit2 size={11} />
                                <span>{alias}</span>
                              </span>
                            ))}
                            {extraRepos > 0 ? (
                              <span className="wb-repo-more">+{extraRepos}</span>
                            ) : null}
                          </>
                        ) : null}
                      </>
                    ) : (
                      <>
                        <span className="rq-local-pill">本地</span>
                        {shownRepos.length ? (
                          <>
                            {shownRepos.map((alias) => (
                              <span className="wb-repo-pill" key={alias}>
                                <FolderGit2 size={11} />
                                <span>{alias}</span>
                              </span>
                            ))}
                            {extraRepos > 0 ? (
                              <span className="wb-repo-more">+{extraRepos}</span>
                            ) : null}
                          </>
                        ) : (
                          <code className="wb-slug-code">{names.join("、")}</code>
                        )}
                      </>
                    )}
                  </div>
                  <div className="rq-col-schedule">
                    <ScheduleListDialog requirement={item} release={release} />
                  </div>
                  <div className="rq-col-actions">
                    <EntitySessionsButton
                      entityType="requirement"
                      entityId={item.id}
                      entityLabel={`${item.key} ${item.title}`}
                      compact
                    />
                    <BringToChatAction
                      className="wb-chat-quick"
                      handoff={buildChatHandoffState({
                        prefillMentions: [
                          {
                            type: "requirement",
                            id: item.id,
                            label: `${item.key} ${item.title}`,
                          },
                        ],
                      })}
                      title={"在对话中引用 " + item.key}
                    >
                      <Sparkles size={11} />
                      <span>对话</span>
                    </BringToChatAction>
                    <Link
                      className="wb-table-enter"
                      aria-label={"查看需求 " + item.key}
                      to={"/requirements/" + item.id}
                    >
                      <ArrowRight size={14} />
                    </Link>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <Empty
            title={
              keyword || filter !== "all" || (ownerFilter !== "all" && openItems.length > 0)
                ? "没有匹配的需求"
                : "还没有需求"
            }
            detail={
              ownerFilter !== "all" && openItems.length > 0 && !keyword && filter === "all"
                ? "当前负责人视角下暂无需求，可切换为「全部」查看团队成员的需求。"
                : keyword || filter !== "all"
                  ? "试试切换筛选条件，或按编号、标题、Workspace、排期或仓库名搜索。"
                  : "点击「新建需求」录入标题与验收项，再关联 Workspace 挂载代码仓库。"
            }
          />
        )}
        {creating ? (
          <NewRequirementDialog
            pending={submittingCreate || create.isPending || createWorkspace.isPending}
            error={
              createError || (create.error instanceof ApiClientError ? create.error.message : "")
            }
            repositories={repositories.data?.items ?? []}
            onClose={() => {
              setCreateError("");
              setCreating(false);
            }}
            onCreate={async (body) => {
              setCreateError("");
              setSubmittingCreate(true);
              try {
                const created = await create.mutateAsync({
                  ...(body.key ? { key: body.key } : {}),
                  title: body.title,
                  ...(body.owner ? { owner: body.owner } : {}),
                  content_md: body.content,
                });
                for (const content of body.acceptance) {
                  await apiFetch(`/api/requirements/${created.id}/acceptance-items`, {
                    method: "POST",
                    body: JSON.stringify({ content }),
                  });
                }

                if (body.repositoryIds.length > 0) {
                  const allRepos = repositories.data?.items ?? [];
                  const repoById = new Map(allRepos.map((repo) => [repo.id, repo]));
                  const existingSlugs = (workspaces.data?.items ?? []).map((ws) => ws.slug);
                  const slug = workspaceSlugFrom(created.key, existingSlugs);
                  const defaultBranch =
                    body.branchName || `feat/${created.key.replace(/^#/, "").toLowerCase()}`;
                  const selectedAliases: string[] = [];
                  const wsRepos = body.repositoryIds
                    .map((repoId) => {
                      const repo = repoById.get(repoId);
                      if (!repo) return null;
                      selectedAliases.push(repo.alias);
                      return {
                        repository_id: repo.id,
                        branch: defaultBranch,
                        from_ref: repo.commit_compare_branch || "production",
                        mode: "worktree" as const,
                        subpath: repo.subpath || "",
                      };
                    })
                    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

                  if (wsRepos.length > 0) {
                    const ws = await createWorkspace.mutateAsync({
                      slug,
                      description: created.title,
                      kind: body.workspaceKind,
                      requirement_id: created.id,
                      repositories: wsRepos,
                    });
                    if (body.workspaceKind === "local") {
                      materializeWorkspace.mutate(ws.id);
                    }
                  }

                  if (body.autoPredevAnalysis) {
                    try {
                      await triggerPredev.mutateAsync({
                        requirementId: created.id,
                        repositories: selectedAliases,
                      });
                      notify(
                        `需求 ${created.key} 已创建并启动后台前置分析（锚定 ${selectedAliases.length} 仓）`,
                        "success",
                      );
                    } catch (predevErr) {
                      notify(
                        `需求 ${created.key} 与 Workspace 已创建，但未能启动前置分析：${
                          predevErr instanceof Error ? predevErr.message : "请检查本机 AI 配置"
                        }`,
                        "warning",
                      );
                    }
                  } else {
                    notify(`需求 ${created.key} 与关联 Workspace 已创建`, "success");
                  }

                  setCreating(false);
                  navigate(`/requirements/${created.id}`);
                  return;
                }

                setCreating(false);
              } catch (failure) {
                setCreateError(failure instanceof Error ? failure.message : "创建需求失败");
              } finally {
                setSubmittingCreate(false);
              }
            }}
          />
        ) : null}
      </section>
    </AppShell>
  );
}

function WorkspaceCreateJob({
  slug,
  running,
  logs,
  error,
}: {
  slug: string;
  running: boolean;
  logs: string[];
  error: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <article className={"workspace-card workspace-creating-card" + (open ? " logs-open" : "")}>
      <div className="card-top workspace-card-heading">
        <h2 title={slug || "正在创建"}>{slug || "正在创建"}</h2>
        <span className="workspace-kind-badge creating">创建中</span>
      </div>
      <p>正在准备本地仓库与分支</p>
      <button
        type="button"
        className="job-progress"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <strong>{error ? "失败" : running ? "进行中" : "排队中"}</strong>
        <span>{logs.at(-1) || "等待开始"}</span>
        <small>{open ? "收起日志" : "查看日志"}</small>
      </button>
      {open ? (
        <div className="job-logs">
          {logs.length ? (
            logs.map((line, index) => <code key={index}>{line}</code>)
          ) : (
            <code>暂无日志</code>
          )}
        </div>
      ) : null}
      {error ? <p role="alert">{error}</p> : null}
    </article>
  );
}

export function RequirementDetailPage() {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const requirements = useRequirements(100, true);
  const releases = useReleases(100, true);
  const repositories = useRepositories(100);
  const workspaces = useWorkspaces(100, true);
  const numbering = useVersionNumbering();
  const numberingEnabled = numbering.data?.enabled !== false;
  const mounts = useLocalMounts();
  const cancel = useCancelRequirement();
  const restore = useRestoreRequirement();
  const [creatingWorkspace, setCreatingWorkspace] = useState<{ id: string; slug: string } | null>(
    null,
  );
  const materialize = useMaterializeWorkspace();
  const teamMode = useTeamMode();
  const teamEnabled = teamMode.enabled;
  const members = useMembers(teamEnabled);
  const currentMember = teamMode.currentMember;
  const memberMap = useMemo(
    () => buildMemberDisplayMap(members.data?.items),
    [members.data?.items],
  );
  const creating = useMaterializeLog(creatingWorkspace?.id || "", Boolean(creatingWorkspace));
  useEffect(() => {
    if (creating.data?.state === "succeeded") setCreatingWorkspace(null);
  }, [creating.data?.state]);
  const item = requirements.data?.items.find((row) => row.id === id);
  const linked = (workspaces.data?.items ?? []).filter((row) => row.requirement_id === item?.id);
  const linkedReleases = (releases.data?.items ?? []).filter((release) =>
    (release.requirement_ids ?? []).includes(item?.id || ""),
  );
  const archivedRelease = linkedReleases.find((release) => release.archived_at);
  const readOnly = Boolean(archivedRelease);
  const repoAliases = new Map(
    (repositories.data?.items ?? []).map((repo) => [repo.id, repo.alias]),
  );
  const mountedRepoAliases = [
    ...new Set(
      linked.flatMap((ws) =>
        (ws.repositories ?? [])
          .map((mount) => repoAliases.get(mount.repository_id))
          .filter((alias): alias is string => Boolean(alias)),
      ),
    ),
  ];
  const acceptanceItems = item?.acceptance_items ?? [];
  const statusTone = item?.cancelled_at
    ? "archived"
    : archivedRelease
      ? "archived"
      : linkedReleases.length
        ? "published"
        : "planned";
  const statusLabel = item?.cancelled_at
    ? "已取消"
    : archivedRelease
      ? "已归档"
      : linkedReleases.length
        ? "已排期"
        : "待排期";

  return (
    <AppShell>
      <section className="page enter vd-page rd-page">
        {item ? (
          <ArchivedNotice
            archivedAt={archivedRelease?.archived_at}
            cancelledAt={item.cancelled_at}
            restoreLabel={item.cancelled_at ? "前往归档中心恢复需求" : "前往归档中心查看版本"}
          />
        ) : null}
        <div className="workspace-breadcrumb">
          <Link to="/requirements">需求</Link>
          <span>/</span>
          <span>{item?.key || "需求"}</span>
        </div>
        {!item && requirements.isLoading ? <div className="skeleton detail" /> : null}
        {!item && requirements.isError ? (
          <ErrorState
            title="需求详情加载失败"
            error={requirements.error}
            onRetry={() => void requirements.refetch()}
          />
        ) : null}
        {!item && !requirements.isLoading && !requirements.isError && requirements.data ? (
          <NotFoundState
            title="找不到该需求"
            detail="该需求可能已被删除，或当前访问链接已失效。"
            backTo="/requirements"
            backLabel="返回需求列表"
          />
        ) : null}
        {item ? (
          <>
            <header className="vd-header">
              <div className="vd-header-main">
                <div className="rd-eyebrow-row">
                  <span className="vd-version-pill">{item.key}</span>
                  <span className={"vd-status-pill is-" + statusTone}>{statusLabel}</span>
                  <OwnerBadge
                    owner={item.owner}
                    memberMap={memberMap}
                    currentMember={currentMember}
                  />
                  {isTemporaryRequirementKey(item.key) && !item.cancelled_at && !readOnly ? (
                    <AssignNumberButton requirementId={item.id} />
                  ) : null}
                </div>
                <h1 className="rd-title">{item.title}</h1>
                <div className="rd-meta-row">
                  {linkedReleases.length ? (
                    linkedReleases.map((release) => {
                      const display = releaseDisplayName(release, numberingEnabled);
                      const showSeparateDate =
                        Boolean(release.release_date) && display !== release.release_date;
                      return (
                        <Link
                          className="rd-release-chip"
                          key={release.id}
                          to={"/versions/" + release.id}
                        >
                          <Calendar size={12} />
                          <strong>{display}</strong>
                          {showSeparateDate || !release.release_date ? (
                            <span>
                              {release.release_date
                                ? "发布 " + release.release_date
                                : "发布日期待定"}
                            </span>
                          ) : (
                            <span>发布</span>
                          )}
                        </Link>
                      );
                    })
                  ) : (
                    <Link className="rd-release-chip is-unscheduled" to="/versions/unscheduled">
                      <Calendar size={12} />
                      <span>待排期</span>
                    </Link>
                  )}
                  {item.updated_at ? (
                    <span className="rd-updated-at">
                      <Clock size={12} />
                      更新于 {formatShortStamp(item.updated_at)}
                    </span>
                  ) : null}
                </div>
              </div>
              {!readOnly ? (
                <div className="vd-header-actions">
                  {!item.cancelled_at ? (
                    <EditRequirementDialog
                      requirement={item}
                      teamEnabled={teamEnabled}
                      currentMember={currentMember}
                      members={members.data?.items ?? []}
                    />
                  ) : null}
                  {!item.cancelled_at ? (
                    <AssociateWorkspaceDialog
                      requirementId={item.id}
                      requirement={item}
                      onLocalCreated={(workspace) => {
                        setCreatingWorkspace(workspace);
                        materialize.mutate(workspace.id);
                      }}
                    />
                  ) : null}
                  {!item.cancelled_at ? (
                    <ScheduleListDialog
                      requirement={item}
                      release={linkedReleases[0]}
                      compactTrigger
                    />
                  ) : null}
                  <EntitySessionsButton
                    entityType="requirement"
                    entityId={item.id}
                    entityLabel={`${item.key} ${item.title}`}
                  />
                  {!item.cancelled_at ? (
                    <BringToChatAction
                      className="vd-skill-pill"
                      handoff={buildChatHandoffState({
                        prefillMentions: [
                          {
                            type: "requirement",
                            id: item.id,
                            label: `${item.key} ${item.title}`,
                          },
                        ],
                      })}
                    >
                      <Sparkles size={13} />
                      <span>带入对话</span>
                    </BringToChatAction>
                  ) : null}
                  {item.cancelled_at ? (
                    <button type="button" onClick={() => restore.mutate(item.id)}>
                      恢复需求
                    </button>
                  ) : (
                    <CancelRequirementButton
                      requirementKey={item.key}
                      owner={teamEnabled ? item.owner : ""}
                      currentMember={currentMember}
                      pending={cancel.isPending}
                      onConfirm={() =>
                        cancel.mutate(item.id, {
                          onSuccess: () => navigate("/requirements", { replace: true }),
                        })
                      }
                    />
                  )}
                </div>
              ) : null}
            </header>

            <div className="vd-grid rd-grid">
              <section className="vd-panel">
                <div className="vd-panel-head">
                  <div className="vd-panel-title">
                    <FileText size={15} />
                    <h2>需求内容</h2>
                  </div>
                </div>
                {item.content_md ? (
                  <div className="markdown-body rd-markdown">
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>{item.content_md}</ReactMarkdown>
                  </div>
                ) : (
                  <p className="vd-empty-copy">尚未填写需求内容。</p>
                )}
                {acceptanceItems.length ? (
                  <div className="rd-acceptance">
                    <div className="rd-acceptance-head">
                      <CheckCircle2 size={14} />
                      <h3>验收项</h3>
                      <span className="agent-count-pill">{acceptanceItems.length}</span>
                    </div>
                    <ul className="rd-acceptance-list">
                      {acceptanceItems.map((entry) => (
                        <li key={entry.id}>
                          <span className="rd-acceptance-dot" />
                          <span>{entry.content}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </section>

              <section className="vd-panel">
                <div className="vd-panel-head">
                  <div className="vd-panel-title">
                    <FolderGit2 size={15} />
                    <h2>关联 Workspace</h2>
                    <span className="agent-count-pill">{linked.length}</span>
                  </div>
                </div>
                {creatingWorkspace ? (
                  <WorkspaceCreateJob
                    slug={creatingWorkspace.slug}
                    running={materialize.isPending}
                    logs={Array.isArray(creating.data?.logs) ? creating.data.logs : []}
                    error={
                      materialize.error instanceof ApiClientError
                        ? materialize.error.message
                        : creating.data?.state === "failed"
                          ? creating.data.error
                          : ""
                    }
                  />
                ) : null}
                {linked.length ? (
                  <div className="rd-ws-list">
                    {linked.map((workspace) => {
                      const effectiveKind = effectiveWorkspaceKind(workspace, mounts.data?.items);
                      const isVirtual = effectiveKind === "virtual";
                      const wsTitle = workspaceDisplayTitle(workspace, item.title);
                      const wsSlug = workspaceSecondarySlug(workspace, item.title);
                      return (
                        <article className="rd-ws-card" key={workspace.id}>
                          <div className="rd-ws-head">
                            <div className="rd-ws-identity">
                              <div className="rd-ws-title-row">
                                <Link
                                  className="rd-ws-title-link"
                                  to={"/workspaces/" + workspace.id}
                                  title={wsTitle}
                                >
                                  <strong>{wsTitle}</strong>
                                </Link>
                                <span
                                  className={
                                    "workspace-kind-pill " + (isVirtual ? "virtual" : "local")
                                  }
                                >
                                  {isVirtual ? "虚拟" : "本地"}
                                </span>
                              </div>
                              {wsSlug ? (
                                <code className="wb-slug-code" title={wsSlug}>
                                  {wsSlug}
                                </code>
                              ) : null}
                            </div>
                            <div className="rd-ws-actions">
                              {isVirtual && !item.cancelled_at && !readOnly ? (
                                <VirtualWorkspaceDialog
                                  requirementId={item.id}
                                  requirement={item}
                                  workspace={workspace}
                                />
                              ) : null}
                              <BringToChatAction
                                className="wb-chat-quick"
                                handoff={buildChatHandoffState({
                                  prefillMentions: [
                                    { type: "workspace", id: workspace.id, label: workspace.slug },
                                  ],
                                })}
                                title={"在对话中引用 " + workspace.slug}
                              >
                                <Sparkles size={11} />
                                <span>对话</span>
                              </BringToChatAction>
                              <Link className="vr-enter-link" to={"/workspaces/" + workspace.id}>
                                <span>查看</span>
                                <ArrowRight size={13} />
                              </Link>
                            </div>
                          </div>
                          {(workspace.repositories ?? []).length ? (
                            <div className="rd-mount-list">
                              {(workspace.repositories ?? []).map((mount) => {
                                const alias =
                                  repoAliases.get(mount.repository_id) || mount.repository_id;
                                return (
                                  <div
                                    className="rd-mount-row"
                                    key={mount.repository_id + (mount.branch || "")}
                                  >
                                    <span className="rd-mount-repo">
                                      <GitBranch size={13} />
                                      <Link to={"/repositories/" + mount.repository_id}>
                                        {alias}
                                      </Link>
                                    </span>
                                    <code className="rd-mount-branch">
                                      {mount.branch || "未记录分支"}
                                    </code>
                                    <span className="rd-mount-mode">
                                      {isVirtual ? "虚拟" : mount.mode || "未记录模式"}
                                    </span>
                                  </div>
                                );
                              })}
                            </div>
                          ) : (
                            <p className="vd-empty-copy">暂无仓库挂载</p>
                          )}
                          <RequirementSessions workspaceId={workspace.id} virtual={isVirtual} />
                        </article>
                      );
                    })}
                  </div>
                ) : (
                  <p className="vd-empty-copy">
                    尚未关联 Workspace。可以从右上角「关联
                    Workspace」绑定已有目录，或新建一个并挂载仓库。
                  </p>
                )}
              </section>
            </div>

            <RequirementPredevPanel
              requirement={item}
              mountedRepoAliases={mountedRepoAliases}
              readOnly={readOnly}
            />
          </>
        ) : null}
      </section>
    </AppShell>
  );
}

function RequirementSessions({ workspaceId, virtual }: { workspaceId: string; virtual: boolean }) {
  const sessions = useAgentSessions(workspaceId, !virtual);
  const open = useOpenAgentSession();
  const [expanded, setExpanded] = useState(false);
  const items = sessions.data?.sessions ?? [];
  const shown = expanded ? items : items.slice(0, 4);
  const message = virtual
    ? "虚拟 Workspace 暂无本地会话"
    : sessions.isPending
      ? "正在查找会话…"
      : sessions.isError
        ? "读取会话失败"
        : items.length
          ? ""
          : "暂无会话";
  return (
    <div className="requirement-session-block">
      <div className="requirement-session-label">
        Agent 会话
        {!virtual && !sessions.isPending && !sessions.isError ? <span>{items.length}</span> : null}
      </div>
      {message ? (
        <p className="workspace-session-empty">{message}</p>
      ) : (
        <div className="workspace-sessions">
          {shown.map((item) => (
            <div className="workspace-session-row" key={item.tool + ":" + item.id}>
              <button
                type="button"
                className="workspace-session"
                disabled={!item.target || open.isPending}
                title={(item.title || item.id) + " · 在 " + sessionToolLabel(item.tool) + " 中打开"}
                onClick={() => item.target && open.mutate({ workspaceId, target: item.target })}
              >
                <span className="session-tool">{sessionToolLabel(item.tool)}</span>
                <span>
                  <strong>{item.title || item.id}</strong>
                  {item.updatedAt ? <small>{formatShortStamp(item.updatedAt)}</small> : null}
                </span>
              </button>
              <span
                className={"session-status " + (item.status || "unknown")}
                title="自动读取 Agent 最新一轮会话状态；已完成表示本轮回复结束"
              >
                {sessionStatusLabel(item.status)}
              </span>
            </div>
          ))}
          {items.length > shown.length ? (
            <button
              type="button"
              className="requirement-session-more"
              onClick={() => setExpanded(true)}
            >
              还有 {items.length - shown.length} 个会话
            </button>
          ) : null}
          {open.error instanceof ApiClientError ? (
            <div className="error-box">{open.error.message}</div>
          ) : null}
        </div>
      )}
    </div>
  );
}

function EditRequirementDialog({
  requirement,
  teamEnabled = false,
  currentMember = "",
  members = [],
}: {
  requirement: {
    id: string;
    key: string;
    title: string;
    owner?: string;
    content_md: string;
    acceptance_items?: Array<{ id: string; content: string }>;
  };
  teamEnabled?: boolean;
  currentMember?: string;
  members?: Array<{ slug: string; display_name: string }>;
}) {
  const update = useUpdateRequirement();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState(requirement.title);
  const [owner, setOwner] = useState(requirement.owner || "");
  const [content, setContent] = useState(requirement.content_md || "");
  const [acceptance, setAcceptance] = useState("");
  const isOtherOwner = Boolean(
    teamEnabled && requirement.owner && currentMember && requirement.owner !== currentMember,
  );

  function openDialog() {
    setTitle(requirement.title);
    setOwner(requirement.owner || "");
    setContent(requirement.content_md || "");
    setAcceptance((requirement.acceptance_items ?? []).map((item) => item.content).join("\n"));
    update.reset();
    setOpen(true);
  }

  return (
    <>
      <button type="button" onClick={openDialog}>
        编辑需求
      </button>
      {open ? (
        <ModalPortal>
          <div className="dialog-overlay" onClick={() => !update.isPending && setOpen(false)} />
          <div
            className="dialog-content req-form-dialog requirement-edit-dialog"
            role="dialog"
            aria-label="编辑需求"
          >
            <header className="req-form-head">
              <h2>编辑需求</h2>
            </header>
            <form
              className="req-form"
              onSubmit={(event) => {
                event.preventDefault();
                const trimmedTitle = title.trim();
                if (!trimmedTitle) return;
                update.mutate(
                  {
                    id: requirement.id,
                    title: trimmedTitle,
                    ...(teamEnabled ? { owner: owner.trim() } : {}),
                    content_md: content,
                    acceptance_items: acceptance
                      .split("\n")
                      .map((line) => line.trim())
                      .filter(Boolean),
                  },
                  {
                    onSuccess: () => {
                      setOpen(false);
                      notify("需求已更新", "success");
                    },
                  },
                );
              }}
            >
              <div className="req-form-body">
                {isOtherOwner ? (
                  <div className="owner-cross-notice" role="status">
                    该需求当前负责人为 <strong>{requirement.owner}</strong>
                    ，保存后将直接更新共享记录。
                  </div>
                ) : null}
                <label>
                  标题
                  <input
                    aria-label="需求标题"
                    value={title}
                    required
                    maxLength={200}
                    disabled={update.isPending}
                    onChange={(event) => setTitle(event.target.value)}
                  />
                </label>
                {teamEnabled && (currentMember || members.length > 0 || requirement.owner) ? (
                  <label>
                    负责人
                    <input
                      aria-label="需求负责人"
                      list="cwm-edit-req-members"
                      value={owner}
                      placeholder="成员标识（留空表示未指派）"
                      disabled={update.isPending}
                      onChange={(event) => setOwner(event.target.value)}
                    />
                    <datalist id="cwm-edit-req-members">
                      {members.map((m) => (
                        <option key={m.slug} value={m.slug}>
                          {m.display_name || m.slug}
                        </option>
                      ))}
                    </datalist>
                  </label>
                ) : null}
                <label>
                  需求内容
                  <textarea
                    aria-label="需求内容"
                    rows={7}
                    value={content}
                    placeholder="支持 Markdown"
                    disabled={update.isPending}
                    onChange={(event) => setContent(event.target.value)}
                  />
                </label>
                <label>
                  验收项
                  <textarea
                    aria-label="验收项"
                    rows={4}
                    value={acceptance}
                    placeholder="每行一项，留空表示清空"
                    disabled={update.isPending}
                    onChange={(event) => setAcceptance(event.target.value)}
                  />
                </label>
                {update.error instanceof ApiClientError ? (
                  <div className="error-box" role="alert">
                    {update.error.message}
                  </div>
                ) : null}
              </div>
              <div className="dialog-actions req-form-footer">
                <button type="button" disabled={update.isPending} onClick={() => setOpen(false)}>
                  取消
                </button>
                <button className="primary" disabled={update.isPending || !title.trim()}>
                  {update.isPending ? "保存中…" : "保存修改"}
                </button>
              </div>
            </form>
          </div>
        </ModalPortal>
      ) : null}
    </>
  );
}

function AssignNumberButton({ requirementId }: { requirementId: string }) {
  const update = useUpdateRequirement();
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");
  if (!open) {
    return (
      <button type="button" className="rd-assign-btn" onClick={() => setOpen(true)}>
        补录编号
      </button>
    );
  }
  return (
    <ModalPortal>
      <div className="dialog-overlay" onClick={() => !update.isPending && setOpen(false)} />
      <div className="dialog-content" role="dialog" aria-label="补录需求编号">
        <h2>补录需求编号</h2>
        <p>替换临时编号，需求内容、Workspace 和版本关联均保留。</p>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            update.mutate(
              { id: requirementId, key: "#" + value.trim().replace(/^#/, "") },
              { onSuccess: () => setOpen(false) },
            );
          }}
        >
          <label>
            正式编号
            <input
              aria-label="正式编号"
              value={value}
              required
              pattern="#?[0-9]+"
              placeholder="#31584"
              onChange={(event) => setValue(event.target.value)}
            />
          </label>
          {update.error instanceof ApiClientError ? (
            <p role="alert">{update.error.message}</p>
          ) : null}
          <div className="dialog-actions">
            <button type="button" disabled={update.isPending} onClick={() => setOpen(false)}>
              取消
            </button>
            <button className="primary" disabled={update.isPending}>
              {update.isPending ? "保存中" : "保存编号"}
            </button>
          </div>
        </form>
      </div>
    </ModalPortal>
  );
}

function CancelRequirementButton({
  requirementKey,
  owner,
  currentMember,
  pending,
  onConfirm,
}: {
  requirementKey: string;
  owner?: string;
  currentMember?: string;
  pending: boolean;
  onConfirm: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const isOtherOwner = Boolean(owner && currentMember && owner !== currentMember);
  return (
    <>
      <button type="button" className="repository-delete" onClick={() => setOpen(true)}>
        取消需求
      </button>
      {open ? (
        <ModalPortal>
          <div className="dialog-overlay" onClick={() => !pending && setOpen(false)} />
          <div className="dialog-content" role="dialog" aria-label="取消需求">
            <h2>取消需求</h2>
            {isOtherOwner ? (
              <div className="owner-cross-notice" role="status">
                注意：该需求当前负责人为 <strong>{owner}</strong>，取消后将同步影响其排期视图。
              </div>
            ) : null}
            <p>
              将需求 {requirementKey} 及其关联 Workspace
              移入归档中心，状态变为「需求取消」。不会删除需求内容、验收项、版本关联或任何本地目录；之后可以在归档中心恢复。
            </p>
            <label>
              输入 {requirementKey} 确认
              <input
                aria-label={"输入 " + requirementKey + " 确认"}
                value={confirmation}
                autoComplete="off"
                disabled={pending}
                onChange={(event) => setConfirmation(event.target.value)}
              />
            </label>
            <div className="dialog-actions">
              <button type="button" disabled={pending} onClick={() => setOpen(false)}>
                返回
              </button>
              <button
                type="button"
                className="repository-delete"
                disabled={pending || confirmation !== requirementKey}
                onClick={onConfirm}
              >
                {pending ? "取消中…" : "确认取消需求"}
              </button>
            </div>
          </div>
        </ModalPortal>
      ) : null}
    </>
  );
}
