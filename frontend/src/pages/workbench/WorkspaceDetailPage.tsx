import {
  useDeployWatches,
  useHandoffs,
  useMergeWorkspaceBranch,
  type DeployWatch,
} from "../../api/collaboration.ts";
import {
  useDeleteWorkspace,
  useMembers,
  useReleases,
  useRepositories,
  useRequirements,
  useUpdateWorkspace,
  useWorkspaces,
} from "../../api/hooks.ts";
import {
  effectiveWorkspaceKind,
  sessionStatusLabel,
  sessionToolLabel,
  sortToolsByAvailability,
  useAgentSessions,
  useApplyLocalWorkspace,
  useGenerateWorkspaceHandoff,
  useLaunchTool,
  useLocalMounts,
  useLocalSettings,
  useMountCommits,
  useOpenAgentSession,
  useRemoveLocalWorkspace,
  useTeamMode,
  useWorkspaceFolders,
  type MountCommitPage,
} from "../../api/local.ts";
import type { Repository, WorkspaceDefinition } from "../../api/types.ts";
import { ApiClientError, apiFetch } from "../../api/client.ts";
import { useQueryClient } from "@tanstack/react-query";
import { Activity, Check, ChevronDown, GitMerge, Inbox, Send, Sparkles } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { buildChatHandoffState } from "../../lib/agent-handoff.ts";
import { workspaceDisplayTitle, workspaceSecondarySlug } from "../../lib/workspace-display.ts";
import { buildMemberDisplayMap, OwnerBadge } from "../../components/OwnerFilter.tsx";
import {
  ArchivedNotice,
  ErrorState,
  Icon,
  ModalPortal,
  NotFoundState,
  SoftPath,
  ToastMessage,
} from "../../components/Ui.tsx";
import { BindRequirementDialog } from "../requirements/BindDialogs.tsx";
import { ArchiveWorkspaceButton } from "./ArchiveWorkspaceButton.tsx";
import { MaterializeDialog } from "./MaterializeDialog.tsx";
import { WorkspaceCliDispatchPanel } from "./WorkspaceCliDispatchPanel.tsx";
import { WorkbenchFrame } from "./WorkbenchPage.tsx";
import {
  WorkspaceEditorHeader,
  WorkspaceFooterStatus,
  WorkspaceRepositoryPicker,
  WorkspaceSelectedReposTable,
} from "./WorkspaceEditorParts.tsx";

function formatStamp(value?: string | null) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("zh-CN", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

export function WorkspaceDetailPage() {
  const { id = "" } = useParams();
  const justCreated = Boolean((useLocation().state as { created?: boolean } | null)?.created);
  const workspaces = useWorkspaces(100, true);
  const requirements = useRequirements(100, true);
  const releases = useReleases(100, true);
  const repositories = useRepositories(100);
  const update = useUpdateWorkspace();
  const applyLocal = useApplyLocalWorkspace();
  const launch = useLaunchTool();
  const generateHandoff = useGenerateWorkspaceHandoff();
  const [handoffCopied, setHandoffCopied] = useState(false);
  const [cliDispatchOpen, setCliDispatchOpen] = useState(false);
  const removeLocal = useRemoveLocalWorkspace();
  const deleteVirtual = useDeleteWorkspace();
  const navigate = useNavigate();
  const item = workspaces.data?.items.find((row) => row.id === id);
  const mounts = useLocalMounts();
  const localSettings = useLocalSettings();
  const teamMode = useTeamMode();
  const teamEnabled = teamMode.enabled;
  const members = useMembers(teamEnabled);
  const currentMember = teamMode.currentMember;
  const memberMap = buildMemberDisplayMap(members.data?.items);
  const toolAvailability = localSettings.data?.toolAvailability;
  const mountedHere = Boolean(mounts.data?.items.some((mount) => mount.workspaceId === id));
  const effectiveKind = item ? effectiveWorkspaceKind(item, mounts.data?.items) : "local";
  const sessions = useAgentSessions(id, item != null && mountedHere);
  const folders = useWorkspaceFolders(id, mountedHere);
  const missingFolders = (folders.data?.folders ?? []).filter((folder) => !folder.exists).length;
  const needsSync = Boolean(folders.data?.needsSync);
  const openSession = useOpenAgentSession();
  const workspaceWatches = useDeployWatches({
    workspaceId: item?.id,
    enabled: teamEnabled && Boolean(item?.id),
  });
  const incomingHandoffs = useHandoffs({
    box: "inbox",
    workspaceId: item?.id,
    enabled: teamEnabled && Boolean(item?.id && currentMember),
  });
  const activeIncomingHandoffs = teamEnabled
    ? (incomingHandoffs.data?.items ?? []).filter(
        (entry) => entry.status === "pending" || entry.status === "accepted",
      )
    : [];
  const requirement = requirements.data?.items.find((row) => row.id === item?.requirement_id);
  const archivedRelease = (releases.data?.items ?? []).find(
    (release) =>
      release.archived_at &&
      item?.requirement_id &&
      (release.requirement_ids ?? []).includes(item.requirement_id),
  );
  const archivedAt = item?.archived_at || archivedRelease?.archived_at || null;
  const displayTitle = item ? workspaceDisplayTitle(item, requirement?.title) : "Workspace";
  const secondarySlug = item ? workspaceSecondarySlug(item, requirement?.title) : null;

  return (
    <WorkbenchFrame>
      <section className="page enter workspace-detail-page">
        {justCreated ? <ToastMessage>操作已完成</ToastMessage> : null}
        {item ? (
          <ArchivedNotice
            archivedAt={archivedAt}
            cancelledAt={requirement?.cancelled_at}
            restoreLabel={
              item.requirement_id ? "前往归档中心查看版本" : "前往归档中心恢复 Workspace"
            }
          />
        ) : null}
        <div className="workspace-breadcrumb">
          <Link to="/workspaces">工作台</Link>
          <span>/</span>
          <span>{displayTitle}</span>
        </div>
        {!item && workspaces.isLoading ? <div className="skeleton detail" /> : null}
        {!item && workspaces.isError ? (
          <ErrorState
            title="工作台详情加载失败"
            error={workspaces.error}
            onRetry={() => void workspaces.refetch()}
          />
        ) : null}
        {!item && !workspaces.isLoading && !workspaces.isError && workspaces.data ? (
          <NotFoundState
            title="找不到该 Workspace"
            detail="该 Workspace 可能已被删除，或当前访问链接已失效。"
            backTo="/workspaces"
            backLabel="返回工作台"
          />
        ) : null}
        {item ? (
          <>
            <header className="vd-header workspace-detail-header">
              <div className="workspace-detail-identity">
                <span className="workspace-detail-symbol">
                  <Icon name="grid" />
                </span>
                <div>
                  <h1>{displayTitle}</h1>
                  {secondarySlug ? (
                    <p className="workspace-detail-slug">
                      <code>{secondarySlug}</code>
                    </p>
                  ) : null}
                  {mountedHere && folders.data?.directory ? (
                    <div className="workspace-config-path">
                      <SoftPath text={folders.data.directory} />
                    </div>
                  ) : null}
                  <div className="workspace-detail-meta">
                    {teamEnabled && item.owner ? (
                      <>
                        <OwnerBadge
                          owner={item.owner}
                          memberMap={memberMap}
                          currentMember={currentMember}
                        />
                        <span className="meta-divider" />
                      </>
                    ) : null}
                    <span>{item.repositories?.length ?? 0} 个仓库</span>
                    <span className="meta-divider" />
                    <span>{effectiveKind === "virtual" ? "虚拟 Workspace" : "本地 Workspace"}</span>
                    {teamEnabled &&
                    !mountedHere &&
                    item.owner &&
                    currentMember &&
                    item.owner !== currentMember ? (
                      <>
                        <span className="meta-divider" />
                        <span>同事创建 · 尚未挂载到本机</span>
                      </>
                    ) : null}
                  </div>
                </div>
              </div>
              <div className="vd-header-actions workspace-detail-actions">
                {!archivedAt ? (
                  <>
                    <Link
                      className="agent-handoff-btn"
                      to="/chat"
                      state={buildChatHandoffState({
                        prefillMentions: [{ type: "workspace", id: item.id, label: item.slug }],
                      })}
                    >
                      <Sparkles size={13} />
                      <span>带入对话</span>
                    </Link>
                    {teamEnabled ? (
                      <Link
                        className="agent-handoff-btn"
                        to="/chat"
                        state={buildChatHandoffState({
                          prefillSkillId: "handoff",
                          prefillMentions: [{ type: "workspace", id: item.id, label: item.slug }],
                        })}
                      >
                        <Send size={13} />
                        <span>交付给队友</span>
                      </Link>
                    ) : null}
                  </>
                ) : null}
                {!item.requirement_id ? (
                  <ArchiveWorkspaceButton
                    workspaceId={item.id}
                    slug={item.slug}
                    mode={item.archived_at ? "restore" : "archive"}
                  />
                ) : null}
                {(item.kind === "virtual" && !archivedAt) || mountedHere ? (
                  <RemoveLocalDialog
                    slug={item.slug}
                    virtual={item.kind === "virtual" && !mountedHere}
                    pending={
                      item.kind === "virtual" && !mountedHere
                        ? deleteVirtual.isPending
                        : removeLocal.isPending
                    }
                    warnings={
                      removeLocal.data?.requiresConfirmation ? removeLocal.data.warnings || [] : []
                    }
                    error={
                      item.kind === "virtual" && !mountedHere
                        ? deleteVirtual.error instanceof ApiClientError
                          ? deleteVirtual.error.message
                          : ""
                        : removeLocal.error instanceof ApiClientError
                          ? removeLocal.error.message
                          : ""
                    }
                    onRemove={(discardChanges) => {
                      if (item.kind === "virtual" && !mountedHere) {
                        deleteVirtual.mutate(item.id, {
                          onSuccess: () => navigate("/workspaces", { replace: true }),
                        });
                        return;
                      }
                      removeLocal.mutate(
                        { workspaceId: item.id, discardChanges },
                        {
                          onSuccess: (result) => {
                            if (result.removed) navigate("/workspaces", { replace: true });
                          },
                        },
                      );
                    }}
                  />
                ) : null}
                {!archivedAt && !mountedHere ? <MaterializeDialog workspaceId={item.id} /> : null}
                {!archivedAt && mountedHere && needsSync ? (
                  <MaterializeDialog
                    workspaceId={item.id}
                    label="同步本机副本"
                    hint="本机副本需要同步"
                  />
                ) : null}
                {!archivedAt && mountedHere && missingFolders > 0 ? (
                  <MaterializeDialog
                    workspaceId={item.id}
                    label="补齐本机仓库"
                    hint={missingFolders + " 个仓库未在本机就绪"}
                  />
                ) : null}
                {mountedHere && missingFolders === 0 ? (
                  <OpenControl
                    pending={launch.isPending}
                    toolAvailability={toolAvailability}
                    onLaunch={(ide) => launch.mutate({ workspaceId: item.id, ide })}
                  />
                ) : null}
              </div>
            </header>
            {update.error instanceof ApiClientError ? (
              <div className="error-box">{update.error.message}</div>
            ) : null}
            {launch.error instanceof ApiClientError ? (
              <div className="error-box">{launch.error.message}</div>
            ) : null}
            {openSession.error instanceof ApiClientError ? (
              <div className="error-box">{openSession.error.message}</div>
            ) : null}
            {removeLocal.error instanceof ApiClientError ? (
              <div className="error-box">{removeLocal.error.message}</div>
            ) : null}
            {activeIncomingHandoffs.length > 0 ? (
              <div className="ws-handoff-banner" role="status">
                <Inbox size={14} />
                <span>
                  收到 {activeIncomingHandoffs.length} 条上游 Agent 交付单（最新：
                  <strong>
                    {activeIncomingHandoffs[0].from_display_name ||
                      activeIncomingHandoffs[0].from_member}
                  </strong>{" "}
                  → {activeIncomingHandoffs[0].title}）
                </span>
                <Link className="button-link" to="/inbox">
                  前往协作收件箱 →
                </Link>
              </div>
            ) : null}
            <section className="workspace-requirement-section">
              <h2>关联需求</h2>
              {requirement ? (
                <Link className="workspace-requirement-link" to={"/requirements/" + requirement.id}>
                  <span>{requirement.key}</span>
                  <strong>{requirement.title}</strong>
                  <Icon name="arrow" />
                </Link>
              ) : (
                <p>尚未关联需求</p>
              )}
              {!requirement && !archivedAt ? <BindRequirementDialog workspaceId={item.id} /> : null}
            </section>
            <section className="workspace-agents-panel">
              <div className="workspace-section-heading">
                <h2>Agent 会话与上下文交接</h2>
                {mountedHere ? (
                  <div className="workspace-actions">
                    <button type="button" onClick={() => setCliDispatchOpen((value) => !value)}>
                      {cliDispatchOpen ? "收起 CLI 派发" : "派发给 CLI Agent"}
                    </button>
                    <button
                      type="button"
                      disabled={generateHandoff.isPending}
                      onClick={() => {
                        setHandoffCopied(false);
                        generateHandoff.mutate({ workspaceId: item.id });
                      }}
                    >
                      {generateHandoff.isPending ? "生成中…" : "生成交接简报"}
                    </button>
                    {generateHandoff.data ? (
                      <button
                        type="button"
                        onClick={() => {
                          void navigator.clipboard
                            ?.writeText(generateHandoff.data.launchPrompt)
                            .then(() => setHandoffCopied(true))
                            .catch(() => undefined);
                        }}
                      >
                        {handoffCopied ? "已复制开局提示词" : "复制开局提示词"}
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
              {generateHandoff.data ? (
                <ToastMessage>
                  已写入交接简报 <code>{generateHandoff.data.filename}</code>（
                  <code>{generateHandoff.data.path}</code>）
                </ToastMessage>
              ) : null}
              {generateHandoff.error instanceof ApiClientError ? (
                <p role="alert">{generateHandoff.error.message}</p>
              ) : null}
              {mountedHere ? (
                <WorkspaceCliDispatchPanel workspaceId={item.id} open={cliDispatchOpen} />
              ) : null}
              {!mountedHere ? (
                <p className="workspace-session-empty">
                  {item.kind === "virtual"
                    ? "虚拟 Workspace 没有本地目录，不能关联 Agent 会话。"
                    : "当前电脑尚未挂载本机副本，挂载后可查看本机 Agent 会话。"}
                </p>
              ) : sessions.isPending ? (
                <p className="workspace-session-empty">正在查找会话…</p>
              ) : sessions.isError ? (
                <p className="workspace-session-empty">读取会话失败，请稍后重试。</p>
              ) : (sessions.data?.sessions?.length ?? 0) === 0 ? (
                <p className="workspace-session-empty">还没有落在这个 Workspace 目录上的会话。</p>
              ) : (
                <div className="workspace-sessions">
                  {(sessions.data?.sessions ?? []).map((session) => (
                    <div className="workspace-session-row" key={session.tool + ":" + session.id}>
                      <button
                        type="button"
                        className="workspace-session"
                        disabled={!session.target || openSession.isPending}
                        title={
                          (session.title || session.id) +
                          " · 在 " +
                          sessionToolLabel(session.tool) +
                          " 中打开"
                        }
                        onClick={() =>
                          session.target &&
                          openSession.mutate({ workspaceId: item.id, target: session.target })
                        }
                      >
                        <span className="session-tool">{sessionToolLabel(session.tool)}</span>
                        <span className="session-main">
                          <span className="session-headline">
                            <strong>{session.title || session.id}</strong>
                            {session.updatedAt ? (
                              <small>{formatStamp(session.updatedAt)}</small>
                            ) : null}
                          </span>
                          {session.latestSummary ? (
                            <span className="session-digest-summary">
                              {session.latestSummary.slice(0, 180)}
                            </span>
                          ) : null}
                          {session.touchedFiles?.length ? (
                            <span className="session-digest-meta">
                              涉及 {session.touchedFiles.length} 个文件
                              {session.pendingOrBlocked ? ` · ${session.pendingOrBlocked}` : ""}
                            </span>
                          ) : session.pendingOrBlocked ? (
                            <span className="session-digest-meta">{session.pendingOrBlocked}</span>
                          ) : null}
                        </span>
                      </button>
                      <span
                        className={"session-status " + (session.status || "unknown")}
                        title="自动读取 Agent 最新一轮会话状态；已完成表示本轮回复结束"
                      >
                        {sessionStatusLabel(session.status)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </section>
            <article className="workspace-repositories-panel">
              <div className="workspace-section-heading">
                <h2>
                  仓库挂载 <small>{item.repositories?.length ?? 0}</small>
                </h2>
                {archivedAt ? null : (
                  <EditWorkspaceDialog
                    item={item}
                    virtual={item.kind === "virtual" && !mountedHere}
                    repositories={repositories.data?.items ?? []}
                    pending={update.isPending || applyLocal.isPending}
                    error={
                      applyLocal.error instanceof ApiClientError
                        ? applyLocal.error.message
                        : update.error instanceof ApiClientError
                          ? update.error.message
                          : ""
                    }
                    onSave={(body, done) =>
                      update.mutate(
                        {
                          id: item.id,
                          slug: body.slug,
                          description: body.description,
                          repositories: body.repositories.map((repo) => ({
                            repository_id: repo.repository_id,
                            branch: repo.branch,
                            from_ref: repo.from_ref,
                            mode: repo.mode,
                            subpath: repo.subpath,
                          })),
                        },
                        {
                          onSuccess: () => {
                            if (!mountedHere) {
                              done();
                              return;
                            }
                            applyLocal.mutate(
                              {
                                workspaceId: item.id,
                                repositories: body.repositories.map((repo) => ({
                                  repository_id: repo.repository_id,
                                  branch_action: repo.branch_action,
                                })),
                              },
                              { onSuccess: done },
                            );
                          },
                        },
                      )
                    }
                  />
                )}
              </div>
              {(item.repositories ?? []).length === 0 ? (
                <div className="workspace-repositories-empty">
                  暂无挂载仓库，点击“编辑 Workspace”添加。
                </div>
              ) : null}
              {(item.repositories ?? []).map((repo) => {
                const folderStatus = folders.data?.folders?.find(
                  (entry) => entry.repositoryId === repo.repository_id,
                );
                const repoAlias =
                  repositories.data?.items.find((row) => row.id === repo.repository_id)?.alias ||
                  repo.repository_id;
                const latestWatch = (workspaceWatches.data?.items ?? []).find(
                  (w) =>
                    w.repository_id === repo.repository_id ||
                    w.repo_alias.toLowerCase() === repoAlias.toLowerCase(),
                );
                return (
                  <MountPanel
                    key={repo.repository_id}
                    workspaceId={item.id}
                    repositoryId={repo.repository_id}
                    alias={repoAlias}
                    branch={repo.branch || ""}
                    mode={repo.mode || "worktree"}
                    compare={
                      repositories.data?.items.find((row) => row.id === repo.repository_id)
                        ?.commit_compare_branch || "production"
                    }
                    virtual={item.kind === "virtual" && !mountedHere}
                    local={mountedHere}
                    pathExists={folderStatus ? folderStatus.exists : mountedHere}
                    pending={launch.isPending}
                    toolAvailability={toolAvailability}
                    teamEnabled={teamEnabled}
                    latestWatch={teamEnabled ? latestWatch : undefined}
                    onLaunch={(ide) =>
                      launch.mutate({
                        workspaceId: item.id,
                        ide,
                        repositoryId: repo.repository_id,
                      })
                    }
                  />
                );
              })}
            </article>
          </>
        ) : null}
      </section>
    </WorkbenchFrame>
  );
}

function MountPanel({
  workspaceId,
  repositoryId,
  alias,
  branch,
  mode,
  compare,
  virtual,
  local,
  pathExists,
  pending,
  toolAvailability,
  teamEnabled,
  latestWatch,
  onLaunch,
}: {
  workspaceId: string;
  repositoryId: string;
  alias: string;
  branch: string;
  mode: string;
  compare: string;
  virtual: boolean;
  local: boolean;
  pathExists: boolean;
  pending: boolean;
  toolAvailability?: Record<string, boolean>;
  teamEnabled?: boolean;
  latestWatch?: DeployWatch;
  onLaunch: (ide: string) => void;
}) {
  const client = useQueryClient();
  const mergeBranch = useMergeWorkspaceBranch();
  const canReadCommits = local || Boolean(branch);
  const commits = useMountCommits(workspaceId, repositoryId, compare, canReadCommits, branch);
  const [expanded, setExpanded] = useState(false);
  const [more, setMore] = useState<MountCommitPage["commits"]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const page = commits.data;
  const loaded = (page?.commits ?? []).concat(more);
  const shown = expanded ? loaded : loaded.slice(0, 3);
  const hasMore = Boolean(page && loaded.length < page.total);
  const commitParams = new URLSearchParams({ compare: compare || "production" });
  if (branch) commitParams.set("branch", branch);
  const commitUrl = `/local/workspaces/${workspaceId}/repositories/${repositoryId}/commits?${commitParams.toString()}`;

  useEffect(() => {
    setMore([]);
    setExpanded(false);
  }, [workspaceId, repositoryId, compare, branch]);

  async function refreshCommits() {
    setRefreshing(true);
    setRefreshError(false);
    setMore([]);
    try {
      const next = await apiFetch<MountCommitPage>(commitUrl + "&refresh=true");
      client.setQueryData(["mount-commits", workspaceId, repositoryId, compare, branch], next);
    } catch {
      setRefreshError(true);
    } finally {
      setRefreshing(false);
    }
  }

  async function loadMoreCommits() {
    setLoadingMore(true);
    try {
      const next = await apiFetch<MountCommitPage>(commitUrl + "&offset=" + loaded.length);
      setMore((current) => current.concat(next.commits));
    } finally {
      setLoadingMore(false);
    }
  }
  return (
    <div className="workspace-mount">
      <div className="workspace-mount-main">
        <span className={"mount-symbol" + (virtual ? " virtual" : "")}>
          <Icon name="repo" />
        </span>
        <div className="mount-content">
          <div className="mount-title">
            <strong>{alias}</strong>
            <code className="mount-branch-name">{branch || "未记录分支"}</code>
            {!virtual ? <span className="mount-mode">{mode}</span> : null}
            <span
              className={
                "mount-status " + (virtual ? "virtual" : pathExists ? "available" : "missing")
              }
            >
              {virtual ? "虚拟" : pathExists ? "本地" : "路径缺失"}
            </span>
          </div>
        </div>
        {local && pathExists ? (
          <div className="mount-actions">
            {teamEnabled ? (
              <button
                type="button"
                disabled={mergeBranch.isPending}
                title="将当前分支合入 test 并自动启动 CI/CD 与 ArgoCD 部署追踪"
                onClick={() =>
                  mergeBranch.mutate({
                    workspaceId,
                    repositoryId,
                    target: "test",
                    branch: branch || undefined,
                    autoWatch: true,
                  })
                }
              >
                <GitMerge size={13} />
                <span>{mergeBranch.isPending ? "合入中…" : "合入 test"}</span>
              </button>
            ) : null}
            <OpenControl
              compact
              pending={pending}
              label={alias}
              toolAvailability={toolAvailability}
              onLaunch={onLaunch}
            />
          </div>
        ) : null}
      </div>
      {mergeBranch.error instanceof ApiClientError ? (
        <p className="chat-card-error" role="alert">
          {mergeBranch.error.message}
        </p>
      ) : null}
      {mergeBranch.data?.status === "conflict" ? (
        <p className="chat-card-error" role="alert">
          合入 {mergeBranch.data.target} 存在冲突：{(mergeBranch.data.conflicts ?? []).join("、")}
        </p>
      ) : null}
      {mergeBranch.data?.status === "merged" ? (
        <p className="ws-merge-result" role="status">
          已将 <code>{mergeBranch.data.source}</code> 合入 <code>{mergeBranch.data.target}</code>（
          <code>{mergeBranch.data.commit.slice(0, 8)}</code>）
          {mergeBranch.data.deployWatch ? " · 已自动启动构建部署追踪" : ""}
        </p>
      ) : null}
      {latestWatch ? (
        <div className={`ws-watch-strip is-${latestWatch.overall_status}`}>
          <Activity size={13} />
          <span>
            最近部署追踪（<code>{latestWatch.environment}</code>）：总状态{" "}
            <strong>{latestWatch.overall_status}</strong> · CI={latestWatch.ci_status} · ArgoCD=
            {latestWatch.deploy_status}
          </span>
          <Link to="/inbox?tab=watches">查看追踪看板 →</Link>
        </div>
      ) : null}
      {canReadCommits ? (
        <section className="mount-commits" aria-label="提交记录">
          <div className="mount-commits-heading">
            <strong>
              提交记录
              {page && !page.unavailable ? (
                <small className="commit-count">{page.total}</small>
              ) : null}
            </strong>
            <span
              title={
                page?.baseUpdatedAt
                  ? "基线分支同步于 " + formatStamp(page.baseUpdatedAt)
                  : undefined
              }
            >
              {local ? "相对 " : "远端分支相对 "}
              <code>{page?.baseRef || "origin/" + compare}</code>
            </span>
            <button
              type="button"
              className="commit-refresh"
              disabled={refreshing || commits.isFetching}
              onClick={() => void refreshCommits()}
            >
              {refreshing ? "正在同步…" : "刷新"}
            </button>
          </div>
          {refreshError ? <p>刷新失败，请稍后重试。</p> : null}
          {commits.isPending ? <p>正在读取提交…</p> : null}
          {commits.isError ? <p>读取提交失败，请稍后重试。</p> : null}
          {page?.unavailable ? <p>{page.unavailable}</p> : null}
          {page && !page.unavailable && !loaded.length ? <p>暂无相对基线新增的提交</p> : null}
          {shown.length ? (
            <ul>
              {shown.map((commit) => (
                <li key={commit.hash}>
                  <code className="commit-hash" title={commit.hash}>
                    {commit.shortHash}
                  </code>
                  <span className="commit-subject" title={commit.subject}>
                    {commit.subject}
                  </span>
                  <span className="commit-author" title={commit.author}>
                    {commit.author}
                  </span>
                  <time className="commit-time" dateTime={commit.authoredAt}>
                    {formatStamp(commit.authoredAt)}
                  </time>
                </li>
              ))}
            </ul>
          ) : null}
          {(page && page.total > 3) || (expanded && hasMore) ? (
            <div className="mount-commits-actions">
              {page && page.total > 3 ? (
                <button type="button" onClick={() => setExpanded((value) => !value)}>
                  {expanded ? "收起" : `查看全部 ${page.total} 条提交`}
                </button>
              ) : null}
              {expanded && hasMore ? (
                <button type="button" disabled={loadingMore} onClick={() => void loadMoreCommits()}>
                  {loadingMore ? "正在加载…" : "加载更多提交"}
                </button>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

function EditWorkspaceDialog({
  item,
  virtual,
  repositories,
  pending,
  error,
  onSave,
}: {
  item: WorkspaceDefinition;
  virtual: boolean;
  repositories: Repository[];
  pending: boolean;
  error: string;
  onSave: (
    body: {
      slug: string;
      description: string;
      repositories: Array<{
        repository_id: string;
        branch: string;
        from_ref: string;
        mode: "worktree" | "checkout";
        subpath: string;
        branch_action: "existing" | "create";
      }>;
    },
    done: () => void,
  ) => void;
}) {
  const [open, setOpen] = useState(false);
  const [slug, setSlug] = useState(item.slug);
  const [description, setDescription] = useState(item.description);
  const [drafts, setDrafts] = useState<MountDraft[]>([]);
  const [activeId, setActiveId] = useState("");
  const [repoSearch, setRepoSearch] = useState("");
  const [batchBranch, setBatchBranch] = useState("");
  const isDraftIncomplete = (draft: {
    branch: string;
    fromRef: string;
    branchAction?: "existing" | "create";
  }) =>
    !draft.branch.trim() || (!virtual && draft.branchAction === "create" && !draft.fromRef.trim());
  const missingCount = drafts.filter(isDraftIncomplete).length;
  const blocked = missingCount > 0;
  function openEditor() {
    const next = (item.repositories ?? []).map((repo) => ({
      repositoryId: repo.repository_id,
      branch: repo.branch || "",
      fromRef: repo.from_ref || "",
      mode: repo.mode === "checkout" ? ("checkout" as const) : ("worktree" as const),
      subpath: repo.subpath || "",
      branchAction: "existing" as const,
    }));
    setSlug(item.slug);
    setDescription(item.description);
    setDrafts(next);
    setActiveId(next[0]?.repositoryId || "");
    setRepoSearch("");
    setBatchBranch("");
    setOpen(true);
  }
  function select(repo: Repository, checked: boolean) {
    if (!checked) {
      const next = drafts.filter((draft) => draft.repositoryId !== repo.id);
      setDrafts(next);
      if (activeId === repo.id) setActiveId(next[0]?.repositoryId || "");
      return;
    }
    setDrafts([
      ...drafts,
      {
        repositoryId: repo.id,
        branch: batchBranch.trim(),
        fromRef: repo.commit_compare_branch || "",
        mode: "worktree",
        subpath: repo.subpath || "",
        branchAction: "existing",
      },
    ]);
    setActiveId(repo.id);
  }
  function selectMany(reposToAdd: Repository[]) {
    const existing = new Set(drafts.map((entry) => entry.repositoryId));
    const fallbackBranch = batchBranch.trim();
    const additions: MountDraft[] = reposToAdd
      .filter((repo) => !existing.has(repo.id))
      .map((repo) => ({
        repositoryId: repo.id,
        branch: fallbackBranch,
        fromRef: repo.commit_compare_branch || "",
        mode: "worktree",
        subpath: repo.subpath || "",
        branchAction: "existing",
      }));
    if (!additions.length) return;
    setDrafts([...drafts, ...additions]);
    setActiveId(additions[0].repositoryId);
  }
  function deselectMany(idsToRemove: string[]) {
    const removing = new Set(idsToRemove);
    const next = drafts.filter((draft) => !removing.has(draft.repositoryId));
    setDrafts(next);
    if (removing.has(activeId)) setActiveId(next[0]?.repositoryId || "");
  }
  function applyBatchBranch() {
    const branch = batchBranch.trim();
    if (!branch) return;
    setDrafts((items) => items.map((draft) => ({ ...draft, branch })));
  }
  return (
    <>
      <button type="button" onClick={openEditor}>
        编辑 Workspace
      </button>
      {open ? (
        <ModalPortal>
          <div className="dialog-overlay" onClick={() => !pending && setOpen(false)} />
          <div
            className="dialog-content workspace-editor workspace-creator"
            role="dialog"
            aria-label="编辑 Workspace"
          >
            <WorkspaceEditorHeader
              title="编辑 Workspace"
              modeLabel={virtual ? "虚拟登记" : "本地副本"}
              modeTone={virtual ? "virtual" : "local"}
              onClose={() => !pending && setOpen(false)}
              pending={pending}
            />
            <form
              onSubmit={(event) => {
                event.preventDefault();
                onSave(
                  {
                    slug: slug.trim(),
                    description,
                    repositories: drafts.map((draft) => ({
                      repository_id: draft.repositoryId,
                      branch: draft.branch.trim(),
                      from_ref: draft.fromRef.trim(),
                      mode: draft.mode,
                      subpath: draft.subpath.trim(),
                      branch_action: draft.branchAction,
                    })),
                  },
                  () => setOpen(false),
                );
              }}
            >
              <fieldset className="we-basics" disabled={pending}>
                <label>
                  <span className="we-basic-label-row">
                    <span>Workspace 名称</span>
                    <small>{virtual ? "字母、数字、. _ -" : "不更改本地路径"}</small>
                  </span>
                  <input
                    aria-label="Workspace 名称"
                    value={slug}
                    required
                    pattern="[A-Za-z0-9][A-Za-z0-9._-]{0,79}"
                    onChange={(event) => setSlug(event.target.value)}
                  />
                </label>
                <label>
                  <span className="we-basic-label-row">
                    <span>描述</span>
                  </span>
                  <input
                    aria-label="描述"
                    placeholder="简述本次开发目标（选填）"
                    value={description}
                    onChange={(event) => setDescription(event.target.value)}
                  />
                </label>
              </fieldset>
              <div className="we-body">
                <WorkspaceRepositoryPicker
                  repositories={repositories}
                  loading={false}
                  selectedIds={drafts.map((draft) => draft.repositoryId)}
                  mountedIds={(item.repositories ?? []).map((entry) => entry.repository_id)}
                  activeId={activeId}
                  busy={pending}
                  search={repoSearch}
                  onSearch={setRepoSearch}
                  onActive={setActiveId}
                  onSelect={select}
                  onSelectMany={selectMany}
                  onDeselectMany={deselectMany}
                />
                <WorkspaceSelectedReposTable
                  drafts={drafts}
                  repositories={repositories}
                  originalModes={Object.fromEntries(
                    (item.repositories ?? []).map((repo) => [
                      repo.repository_id,
                      repo.mode || "worktree",
                    ]),
                  )}
                  activeId={activeId}
                  batchBranch={batchBranch}
                  onBatchBranchChange={setBatchBranch}
                  onApplyBatchBranch={applyBatchBranch}
                  pending={pending}
                  isLocal={!virtual}
                  isEdit
                  showBranchAction={!virtual}
                  isDraftIncomplete={isDraftIncomplete}
                  onActive={setActiveId}
                  onChangeDraft={(repositoryId, changes) =>
                    setDrafts((items) =>
                      items.map((draft) =>
                        draft.repositoryId === repositoryId ? { ...draft, ...changes } : draft,
                      ),
                    )
                  }
                  onRemove={(id) => {
                    const next = drafts.filter((draft) => draft.repositoryId !== id);
                    setDrafts(next);
                    if (activeId === id) setActiveId(next[0]?.repositoryId || "");
                  }}
                  onClearAll={() => {
                    setDrafts([]);
                    setActiveId("");
                  }}
                />
              </div>
              {error ? (
                <div className="we-feedback">
                  <p role="alert">{error}</p>
                </div>
              ) : null}
              <footer className="we-footer">
                <WorkspaceFooterStatus
                  count={drafts.length}
                  missingCount={missingCount}
                  allowEmpty
                />
                <div>
                  <button type="button" disabled={pending} onClick={() => setOpen(false)}>
                    取消
                  </button>
                  <button className="primary" disabled={pending || blocked}>
                    {pending ? "正在更新" : "保存修改"}
                  </button>
                </div>
              </footer>
            </form>
          </div>
        </ModalPortal>
      ) : null}
    </>
  );
}

type MountDraft = {
  repositoryId: string;
  branch: string;
  fromRef: string;
  mode: "worktree" | "checkout";
  subpath: string;
  branchAction: "existing" | "create";
};

function RemoveLocalDialog({
  slug,
  virtual,
  pending,
  warnings,
  error,
  onRemove,
}: {
  slug: string;
  virtual: boolean;
  pending: boolean;
  warnings: string[];
  error: string;
  onRemove: (discardChanges: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const title = virtual ? "删除" : "移除本机副本";
  return (
    <>
      <button type="button" className="repository-delete" onClick={() => setOpen(true)}>
        {title}
      </button>
      {open ? (
        <ModalPortal>
          <div className="dialog-overlay" onClick={() => !pending && setOpen(false)} />
          <div className="dialog-content" role="dialog" aria-label={title}>
            <h2>{title}</h2>
            <p>
              {virtual
                ? "删除虚拟 Workspace 记录，不影响关联需求。"
                : "移除当前电脑的 Workspace 目录。共享定义、其他设备副本、Git 分支和关联需求保留。发现本地修改、未推送提交或 stash 时会再次确认。"}
            </p>
            <label>
              输入 {slug} 确认
              <input
                aria-label={"输入 " + slug + " 确认"}
                value={confirmation}
                autoComplete="off"
                disabled={pending}
                onChange={(event) => setConfirmation(event.target.value)}
              />
            </label>
            {error ? <p>{error}</p> : null}
            {warnings.length > 0 ? (
              <div role="alert">
                <strong>删除前请确认以下风险</strong>
                {warnings.map((warning) => (
                  <p key={warning}>{warning}</p>
                ))}
                <p>这些工作文件不会备份，删除后无法通过 Git 恢复。确定丢弃并继续吗？</p>
              </div>
            ) : null}
            <div className="dialog-actions">
              <button type="button" disabled={pending} onClick={() => setOpen(false)}>
                取消
              </button>
              <button
                type="button"
                className="repository-delete"
                disabled={pending || confirmation !== slug}
                onClick={() => onRemove(warnings.length > 0)}
              >
                {pending ? "删除中…" : warnings.length ? "确认风险并继续删除" : "确认删除"}
              </button>
            </div>
          </div>
        </ModalPortal>
      ) : null}
    </>
  );
}

const OPEN_TOOLS = [
  { id: "vscode", label: "VS Code", mark: "V" },
  { id: "cursor-agent", label: "Cursor Agent", mark: "CA" },
  { id: "grok-build", label: "Grok Build", mark: "GB" },
  { id: "grok-cli", label: "Grok Build 终端", mark: ">_" },
  { id: "idea", label: "IntelliJ IDEA", mark: "IJ" },
  { id: "codex", label: "Codex", mark: "CX" },
  { id: "claude", label: "Claude Code App", mark: "CL" },
  { id: "opencode", label: "OpenCode App", mark: "OC" },
  { id: "antigravity", label: "Antigravity Agent", mark: "AG" },
];

function OpenControl({
  pending,
  onLaunch,
  compact = false,
  label = "",
  toolAvailability,
}: {
  pending: boolean;
  onLaunch: (ide: string) => void;
  compact?: boolean;
  label?: string;
  toolAvailability?: Record<string, boolean>;
}) {
  const [toolId, setToolId] = useState("vscode");
  const [expanded, setExpanded] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const orderedTools = sortToolsByAvailability(OPEN_TOOLS, toolAvailability);
  const firstAvailable = orderedTools.find((tool) => tool.available) || orderedTools[0];
  const selected =
    orderedTools.find((tool) => tool.id === toolId && tool.available) || firstAvailable;
  useEffect(() => {
    if (!expanded) return;
    function outside(event: PointerEvent) {
      if (!root.current?.contains(event.target as Node)) setExpanded(false);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setExpanded(false);
    }
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [expanded]);
  function launch(tool: (typeof orderedTools)[number]) {
    if (!tool.available) return;
    setToolId(tool.id);
    setExpanded(false);
    onLaunch(tool.id);
  }
  return (
    <div className={"open-control" + (compact ? " compact" : "")} ref={root}>
      <button
        type="button"
        className={"open-trigger" + (expanded ? " is-open" : "")}
        disabled={pending}
        aria-haspopup="menu"
        aria-expanded={expanded}
        title={"打开方式" + (label ? " · " + label : "")}
        onClick={() => setExpanded((value) => !value)}
      >
        <span className={"tool-mark tool-" + selected.id}>{selected.mark}</span>
        <span>{pending ? "打开中" : "打开"}</span>
        <ChevronDown size={14} className="open-chevron" />
      </button>
      {expanded ? (
        <div className="open-popover" aria-label="打开方式">
          <div className="open-popover-heading">打开方式</div>
          {orderedTools.map((tool) => {
            const isChosen = tool.available && selected.id === tool.id;
            return (
              <button
                type="button"
                key={tool.id}
                disabled={!tool.available}
                className={
                  "open-menu-item" +
                  (isChosen ? " chosen" : "") +
                  (!tool.available ? " is-unavailable" : "")
                }
                aria-pressed={isChosen}
                title={tool.available ? undefined : "本机未检测到该工具，可在设置页配置命令路径"}
                onClick={() => launch(tool)}
              >
                <span className={"tool-mark tool-" + tool.id}>{tool.mark}</span>
                <span className="open-menu-label">{tool.label}</span>
                {!tool.available ? (
                  <span className="open-menu-status">未安装</span>
                ) : isChosen ? (
                  <Check size={14} className="open-menu-check" />
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
