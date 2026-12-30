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
  sortToolsByAvailability,
  useAgentSessions,
  useApplyLocalWorkspace,
  useGenerateWorkspaceHandoff,
  useLaunchTool,
  useLocalMounts,
  useLocalSettings,
  useMountCommits,
  useRemoveLocalWorkspace,
  useTeamMode,
  useWorkspaceFolders,
  type MountCommitPage,
} from "../../api/local.ts";
import type { Repository, WorkspaceDefinition } from "../../api/types.ts";
import { ApiClientError, apiFetch } from "../../api/client.ts";
import { useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  Check,
  ChevronDown,
  FileCode2,
  FileText,
  GitBranch,
  GitMerge,
  HelpCircle,
  Inbox,
  MoreHorizontal,
  Send,
  Sparkles,
  Users,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  useWorkspaceArtifacts,
  useWorkspaceOrchestrations,
} from "../../api/workspace-artifacts.ts";
import { BringToChatAction } from "../../components/BringToChatAction.tsx";
import { EntitySessionsButton } from "../../components/EntitySessionsPanel.tsx";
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
import { WorkspaceChangesPanel } from "./WorkspaceArtifactsPanel.tsx";
import { WorkspaceOrchestrationPanel } from "./WorkspaceOrchestrationPanel.tsx";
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
  const [searchParams, setSearchParams] = useSearchParams();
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
  const [headerMenuOpen, setHeaderMenuOpen] = useState(false);
  const [editDialogNonce, setEditDialogNonce] = useState(0);
  const [archiveDialogNonce, setArchiveDialogNonce] = useState(0);
  const [removeDialogNonce, setRemoveDialogNonce] = useState(0);
  const headerMenuRef = useRef<HTMLDivElement | null>(null);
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
  const artifacts = useWorkspaceArtifacts(id, "working_tree", item != null && mountedHere);
  const orchestrations = useWorkspaceOrchestrations(id, item != null && mountedHere);
  const folders = useWorkspaceFolders(id, mountedHere);
  const missingFolders = (folders.data?.folders ?? []).filter((folder) => !folder.exists).length;
  const needsSync = Boolean(folders.data?.needsSync);
  const rawTab = searchParams.get("tab");
  // Tab 顺序：仓库（默认） / Agent 与产出 / Changes（兼容旧链接 ?tab=artifacts）
  const activeTab: "overview" | "agents" | "changes" =
    rawTab === "agents"
      ? "agents"
      : rawTab === "changes" || rawTab === "artifacts"
        ? "changes"
        : "overview";

  useEffect(() => {
    if (!headerMenuOpen) return;
    const handleOutside = (event: MouseEvent) => {
      if (!headerMenuRef.current?.contains(event.target as Node)) {
        setHeaderMenuOpen(false);
      }
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setHeaderMenuOpen(false);
    };
    document.addEventListener("mousedown", handleOutside);
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      document.removeEventListener("keydown", handleKey);
    };
  }, [headerMenuOpen]);

  function switchTab(nextTab: "overview" | "agents" | "changes") {
    const nextParams = new URLSearchParams(searchParams);
    nextParams.set("tab", nextTab);
    setSearchParams(nextParams, { replace: true });
  }

  const artifactSummary = artifacts.data?.summary;
  const nonCodeCount =
    (artifactSummary?.planCount ?? 0) + (artifactSummary?.containerFilesCount ?? 0);
  const orchBatches = Array.isArray(orchestrations.data?.items) ? orchestrations.data.items : [];
  const activeWorkerCount = orchBatches.reduce(
    (acc, batch) =>
      acc +
      (Array.isArray(batch.workers)
        ? batch.workers.filter((w) =>
            [
              "queued",
              "waiting_lock",
              "running",
              "waiting_decision",
              "reviewing",
              "retrying",
            ].includes(w.status),
          ).length
        : 0),
    0,
  );
  const pendingDecisionsCount = orchBatches.reduce(
    (acc, batch) =>
      acc +
      (Array.isArray(batch.decisions)
        ? batch.decisions.filter((d) => d.status === "pending").length
        : 0),
    0,
  );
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
                <div className="ws-identity-main">
                  <div className="ws-title-row">
                    <h1>{displayTitle}</h1>
                    {secondarySlug ? <code className="ws-inline-slug">{secondarySlug}</code> : null}
                    {requirement ? (
                      <Link
                        className="ws-req-chip"
                        to={"/requirements/" + requirement.id}
                        title={`查看关联需求：${requirement.key} ${requirement.title}`}
                      >
                        <FileText size={12} />
                        <span>{requirement.key}</span>
                        <Icon name="arrow" />
                      </Link>
                    ) : !archivedAt ? (
                      <BindRequirementDialog workspaceId={item.id} />
                    ) : null}
                  </div>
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
                    <span>{effectiveKind === "virtual" ? "虚拟" : "本地"}</span>
                    {mountedHere && folders.data?.directory ? (
                      <>
                        <span className="meta-divider" />
                        <span className="ws-header-meta-path">
                          <SoftPath text={folders.data.directory} />
                        </span>
                      </>
                    ) : null}
                    {teamEnabled &&
                    !mountedHere &&
                    item.owner &&
                    currentMember &&
                    item.owner !== currentMember ? (
                      <>
                        <span className="meta-divider" />
                        <span>同事创建 · 尚未挂载</span>
                      </>
                    ) : null}
                  </div>
                </div>
              </div>
              <div className="vd-header-actions workspace-detail-actions">
                <EntitySessionsButton
                  entityType="workspace"
                  entityId={item.id}
                  entityLabel={item.slug}
                />
                {!archivedAt ? (
                  <BringToChatAction
                    className="agent-handoff-btn"
                    handoff={buildChatHandoffState({
                      prefillMentions: [{ type: "workspace", id: item.id, label: item.slug }],
                    })}
                  >
                    <Sparkles size={13} />
                    <span>带入对话</span>
                  </BringToChatAction>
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

                <div className="ws-header-more-anchor" ref={headerMenuRef}>
                  <button
                    type="button"
                    className="ws-header-more-btn"
                    aria-label="更多工作区操作"
                    aria-expanded={headerMenuOpen}
                    aria-haspopup="menu"
                    onClick={() => setHeaderMenuOpen((v) => !v)}
                  >
                    <MoreHorizontal size={15} />
                  </button>
                  {headerMenuOpen ? (
                    <div className="ws-header-more-menu" role="menu" aria-label="更多工作区操作">
                      {!archivedAt ? (
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setHeaderMenuOpen(false);
                            setEditDialogNonce((n) => n + 1);
                          }}
                        >
                          编辑 Workspace
                        </button>
                      ) : null}
                      {mountedHere ? (
                        <button
                          type="button"
                          role="menuitem"
                          disabled={generateHandoff.isPending}
                          onClick={() => {
                            setHeaderMenuOpen(false);
                            setHandoffCopied(false);
                            generateHandoff.mutate({ workspaceId: item.id });
                          }}
                        >
                          {generateHandoff.isPending ? "生成交接简报中…" : "生成交接简报"}
                        </button>
                      ) : null}
                      {teamEnabled && !archivedAt ? (
                        <BringToChatAction
                          role="menuitem"
                          className="ws-menu-handoff-btn"
                          handoff={buildChatHandoffState({
                            prefillSkillId: "handoff",
                            prefillMentions: [{ type: "workspace", id: item.id, label: item.slug }],
                          })}
                          onAfterTrigger={() => setHeaderMenuOpen(false)}
                        >
                          <Send size={13} />
                          <span>交付给队友</span>
                        </BringToChatAction>
                      ) : null}
                      {!item.requirement_id ? (
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setHeaderMenuOpen(false);
                            setArchiveDialogNonce((n) => n + 1);
                          }}
                        >
                          {item.archived_at ? "恢复 Workspace" : "归档 Workspace"}
                        </button>
                      ) : null}
                      {!item.requirement_id ? (
                        <ArchiveWorkspaceButton
                          workspaceId={item.id}
                          slug={item.slug}
                          mode={item.archived_at ? "restore" : "archive"}
                          openNonce={archiveDialogNonce}
                          hideTrigger
                        />
                      ) : null}

                      {(item.kind === "virtual" && !archivedAt) || mountedHere ? (
                        <button
                          type="button"
                          role="menuitem"
                          className="is-danger"
                          onClick={() => {
                            setHeaderMenuOpen(false);
                            setRemoveDialogNonce((n) => n + 1);
                          }}
                        >
                          {item.kind === "virtual" && !mountedHere ? "删除" : "移除本机副本"}
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </div>
            </header>

            {!archivedAt ? (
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
                openNonce={editDialogNonce}
                hideTrigger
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
            ) : null}

            {!item.requirement_id ? (
              <ArchiveWorkspaceButton
                workspaceId={item.id}
                slug={item.slug}
                mode={item.archived_at ? "restore" : "archive"}
                openNonce={archiveDialogNonce}
                hideTrigger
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
                openNonce={removeDialogNonce}
                hideTrigger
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

            {generateHandoff.data ? (
              <ToastMessage>
                已写入交接简报 <code>{generateHandoff.data.filename}</code>（
                <code>{generateHandoff.data.path}</code>）
                <button
                  type="button"
                  className="ws-toast-copy-btn"
                  onClick={() => {
                    void navigator.clipboard
                      ?.writeText(generateHandoff.data.launchPrompt)
                      .then(() => setHandoffCopied(true))
                      .catch(() => undefined);
                  }}
                >
                  {handoffCopied ? "已复制开局提示词" : "复制开局提示词"}
                </button>
              </ToastMessage>
            ) : null}
            {generateHandoff.error instanceof ApiClientError ? (
              <div className="error-box">{generateHandoff.error.message}</div>
            ) : null}
            {update.error instanceof ApiClientError ? (
              <div className="error-box">{update.error.message}</div>
            ) : null}
            {launch.error instanceof ApiClientError ? (
              <div className="error-box">{launch.error.message}</div>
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
            {pendingDecisionsCount > 0 && activeTab !== "agents" ? (
              <div className="ws-handoff-banner" role="status">
                <HelpCircle size={14} />
                <span>
                  当前有 <strong>{pendingDecisionsCount}</strong> 条子 Agent 阻塞问题等待你拍板确认
                </span>
                <button type="button" className="primary" onClick={() => switchTab("agents")}>
                  前往拍板 →
                </button>
              </div>
            ) : null}

            <div className="ws-detail-tabs" role="tablist" aria-label="Workspace 视图切换">
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "overview"}
                className={`ws-detail-tab${activeTab === "overview" ? " is-active" : ""}`}
                onClick={() => switchTab("overview")}
              >
                <GitBranch size={13} />
                <span>仓库</span>
                {(item.repositories?.length ?? 0) > 0 ? (
                  <small>{item.repositories?.length ?? 0}</small>
                ) : null}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "agents"}
                className={`ws-detail-tab${activeTab === "agents" ? " is-active" : ""}`}
                onClick={() => switchTab("agents")}
              >
                <Users size={13} />
                <span>Agent 与产出</span>
                {pendingDecisionsCount > 0 ? (
                  <span className="ws-tab-alert-dot">{pendingDecisionsCount} 待拍板</span>
                ) : activeWorkerCount > 0 ? (
                  <span className="ws-tab-running-dot">{activeWorkerCount} 运行中</span>
                ) : (sessions.data?.sessions?.length ?? 0) + orchBatches.length + nonCodeCount >
                  0 ? (
                  <small>
                    {(sessions.data?.sessions?.length ?? 0) + orchBatches.length + nonCodeCount}
                  </small>
                ) : null}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "changes"}
                className={`ws-detail-tab${activeTab === "changes" ? " is-active" : ""}`}
                onClick={() => switchTab("changes")}
              >
                <FileCode2 size={13} />
                <span>Changes</span>
                {artifactSummary && artifactSummary.changedFiles > 0 ? (
                  <small>{artifactSummary.changedFiles}</small>
                ) : null}
              </button>
            </div>

            {activeTab === "changes" ? (
              <WorkspaceChangesPanel
                workspaceId={item.id}
                workspaceSlug={item.slug}
                mountedHere={mountedHere}
              />
            ) : null}

            {activeTab === "agents" ? (
              <WorkspaceOrchestrationPanel
                workspaceId={item.id}
                workspaceSlug={item.slug}
                mountedHere={mountedHere}
                sessions={sessions.data?.sessions ?? []}
                sessionsLoading={sessions.isPending}
                sessionsError={sessions.isError}
              />
            ) : null}

            {activeTab === "overview" ? (
              <article className="workspace-repositories-panel">
                <div className="workspace-section-heading">
                  <h2>
                    仓库挂载 <small>{item.repositories?.length ?? 0}</small>
                  </h2>
                  {archivedAt ? null : (
                    <button type="button" onClick={() => setEditDialogNonce((n) => n + 1)}>
                      编辑 Workspace
                    </button>
                  )}
                </div>
                {(item.repositories ?? []).length === 0 ? (
                  <div className="workspace-repositories-empty">
                    暂无挂载仓库，点击「编辑 Workspace」添加。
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
            ) : null}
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
  openNonce,
  hideTrigger = false,
  onSave,
}: {
  item: WorkspaceDefinition;
  virtual: boolean;
  repositories: Repository[];
  pending: boolean;
  error: string;
  openNonce?: number;
  hideTrigger?: boolean;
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
  const handledOpenNonceRef = useRef(0);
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
  useEffect(() => {
    if (!openNonce || openNonce === handledOpenNonceRef.current) return;
    handledOpenNonceRef.current = openNonce;
    openEditor();
  }, [openNonce]);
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
      {hideTrigger ? null : (
        <button type="button" onClick={openEditor}>
          编辑 Workspace
        </button>
      )}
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
  openNonce,
  hideTrigger = false,
  onRemove,
}: {
  slug: string;
  virtual: boolean;
  pending: boolean;
  warnings: string[];
  error: string;
  openNonce?: number;
  hideTrigger?: boolean;
  onRemove: (discardChanges: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const handledOpenNonceRef = useRef(0);
  const title = virtual ? "删除" : "移除本机副本";
  useEffect(() => {
    if (!openNonce || openNonce === handledOpenNonceRef.current) return;
    handledOpenNonceRef.current = openNonce;
    setConfirmation("");
    setOpen(true);
  }, [openNonce]);
  return (
    <>
      {hideTrigger ? null : (
        <button type="button" className="repository-delete" onClick={() => setOpen(true)}>
          {title}
        </button>
      )}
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
