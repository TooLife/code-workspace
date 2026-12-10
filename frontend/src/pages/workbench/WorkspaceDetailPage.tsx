import {
  useDeleteWorkspace,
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
  useAgentSessions,
  useApplyLocalWorkspace,
  useLaunchTool,
  useLocalMounts,
  useMergeBranch,
  useMountCommits,
  useOpenAgentSession,
  useRemoveLocalWorkspace,
  useWorkspaceFolders,
  type MountCommitPage,
} from "../../api/local.ts";
import type { Repository, WorkspaceDefinition } from "../../api/types.ts";
import { ApiClientError, apiFetch } from "../../api/client.ts";
import { useQueryClient } from "@tanstack/react-query";
import { Sparkles } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { buildChatHandoffState } from "../../lib/agent-handoff.ts";
import { ArchivedNotice, Icon, ModalPortal, SoftPath, ToastMessage } from "../../components/Ui.tsx";
import { BindRequirementDialog } from "../requirements/BindDialogs.tsx";
import { ArchiveWorkspaceButton } from "./ArchiveWorkspaceButton.tsx";
import { MaterializeDialog } from "./MaterializeDialog.tsx";
import { WorkbenchFrame } from "./WorkbenchPage.tsx";
import { WorkspaceRepositoryPicker, WorkspaceSelectionPreview } from "./WorkspaceEditorParts.tsx";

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
  const removeLocal = useRemoveLocalWorkspace();
  const deleteVirtual = useDeleteWorkspace();
  const navigate = useNavigate();
  const item = workspaces.data?.items.find((row) => row.id === id);
  const mounts = useLocalMounts();
  const mountedHere = Boolean(mounts.data?.items.some((mount) => mount.workspaceId === id));
  const effectiveKind = item ? effectiveWorkspaceKind(item, mounts.data?.items) : "local";
  const sessions = useAgentSessions(id, item != null && mountedHere);
  const folders = useWorkspaceFolders(id, mountedHere);
  const missingFolders = (folders.data?.folders ?? []).filter((folder) => !folder.exists).length;
  const needsSync = Boolean(folders.data?.needsSync);
  const openSession = useOpenAgentSession();
  const requirement = requirements.data?.items.find((row) => row.id === item?.requirement_id);
  const archivedRelease = (releases.data?.items ?? []).find(
    (release) =>
      release.archived_at &&
      item?.requirement_id &&
      (release.requirement_ids ?? []).includes(item.requirement_id),
  );
  const archivedAt = item?.archived_at || archivedRelease?.archived_at || null;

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
          <span>{item?.slug || "Workspace"}</span>
        </div>
        {!item && workspaces.isLoading ? <div className="skeleton detail" /> : null}
        {!item && workspaces.isError ? <div className="error-box">工作台加载失败</div> : null}
        {!item && !workspaces.isLoading && workspaces.data ? <p>找不到 Workspace</p> : null}
        {item ? (
          <>
            <header className="workspace-detail-header">
              <div className="workspace-detail-identity">
                <span className="workspace-detail-symbol">
                  <Icon name="grid" />
                </span>
                <div>
                  <h1>{item.slug}</h1>
                  <p>{item.description || "未添加说明"}</p>
                  {mountedHere && folders.data?.directory ? (
                    <div className="workspace-config-path">
                      <SoftPath text={folders.data.directory} />
                    </div>
                  ) : null}
                  <div className="workspace-detail-meta">
                    <span>{item.repositories?.length ?? 0} 个仓库</span>
                    <span className="meta-divider" />
                    <span>{effectiveKind === "virtual" ? "虚拟 Workspace" : "本地 Workspace"}</span>
                  </div>
                </div>
              </div>
              <div className="workspace-actions">
                {!archivedAt ? (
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
                <h2>Agent 会话</h2>
              </div>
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
                        <span>
                          <strong>{session.title || session.id}</strong>
                          {session.updatedAt ? (
                            <small>{formatStamp(session.updatedAt)}</small>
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
                return (
                  <MountPanel
                    key={repo.repository_id}
                    workspaceId={item.id}
                    repositoryId={repo.repository_id}
                    alias={
                      repositories.data?.items.find((row) => row.id === repo.repository_id)
                        ?.alias || repo.repository_id
                    }
                    branch={repo.branch || ""}
                    mode={repo.mode || "worktree"}
                    compare={
                      repositories.data?.items.find((row) => row.id === repo.repository_id)
                        ?.commit_compare_branch || "production"
                    }
                    virtual={item.kind === "virtual" && !mountedHere}
                    local={mountedHere}
                    pathExists={folderStatus ? folderStatus.exists : mountedHere}
                    archived={Boolean(archivedAt)}
                    pending={launch.isPending}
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
  archived,
  pending,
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
  archived: boolean;
  pending: boolean;
  onLaunch: (ide: string) => void;
}) {
  const client = useQueryClient();
  const canReadCommits = local || Boolean(branch);
  const commits = useMountCommits(workspaceId, repositoryId, compare, canReadCommits, branch);
  const merge = useMergeBranch();
  const [target, setTarget] = useState<"test" | "staging" | "">("");
  const [expanded, setExpanded] = useState(false);
  const [more, setMore] = useState<MountCommitPage["commits"]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const source = branch.replace(/^origin\//, "");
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
            {!archived && source ? (
              <div className="mount-merge">
                {(["test", "staging"] as const).map((name) => (
                  <button
                    key={name}
                    type="button"
                    disabled={!source || source === name}
                    title={
                      source === name ? "当前分支已是 " + name : "将 " + source + " 合入 " + name
                    }
                    onClick={() => {
                      merge.reset();
                      setTarget(name);
                    }}
                  >
                    合入 {name}
                  </button>
                ))}
              </div>
            ) : null}
            <OpenControl compact pending={pending} label={alias} onLaunch={onLaunch} />
          </div>
        ) : null}
      </div>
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
                  ? "对比分支同步于 " + formatStamp(page.baseUpdatedAt)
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
      {target ? (
        <ModalPortal>
          <div className="dialog-overlay" onClick={() => !merge.isPending && setTarget("")} />
          <div
            className="dialog-content merge-branch-dialog"
            role="dialog"
            aria-label={"合入 " + target}
          >
            <h2>合入 {target}</h2>
            <p>
              将 {alias} 已推送到远程的个人分支 {source} 合并进 {target}
              。还没推送的个人分支不能合入。不会切换当前检出。
            </p>
            {merge.data?.status === "merged" ? (
              <p>
                已将 {source} 合入远端 {target}。
              </p>
            ) : null}
            {merge.data?.status === "contained" ? (
              <p>
                {source} 的提交已在 {target} 中，没有推送。
              </p>
            ) : null}
            {merge.data?.status === "conflict" ? (
              <div className="merge-conflict" role="alert">
                <p>合入发生冲突，远端 {target} 未更新。</p>
                <ul>
                  {merge.data.files.map((file) => (
                    <li key={file}>
                      <code>{file}</code>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {merge.error instanceof ApiClientError ? <p>{merge.error.message}</p> : null}
            <div className="dialog-actions">
              <button type="button" disabled={merge.isPending} onClick={() => setTarget("")}>
                {merge.data ? "关闭" : "取消"}
              </button>
              {merge.data ? null : (
                <button
                  type="button"
                  className="primary"
                  disabled={merge.isPending}
                  onClick={() =>
                    merge.mutate({
                      workspaceId,
                      repositoryId,
                      branch: source,
                      target,
                    })
                  }
                >
                  {merge.isPending ? "正在合入…" : "确认合入"}
                </button>
              )}
            </div>
          </div>
        </ModalPortal>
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
  const active = drafts.find((draft) => draft.repositoryId === activeId);
  const repository = repositories.find((repo) => repo.id === activeId);
  const blocked = drafts.some(
    (draft) => !draft.branch.trim() || (draft.branchAction === "create" && !draft.fromRef.trim()),
  );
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
        branch: "",
        fromRef: repo.commit_compare_branch || "",
        mode: "worktree",
        subpath: repo.subpath || "",
        branchAction: "existing",
      },
    ]);
    setActiveId(repo.id);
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
            className="dialog-content workspace-editor"
            role="dialog"
            aria-label="编辑 Workspace"
          >
            <header className="we-header">
              <div>
                <h2>编辑 Workspace</h2>
                <p>选择挂载仓库，再配置创建方式与分支。</p>
              </div>
              <span>{item.slug}</span>
            </header>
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
                  Workspace 名称
                  <input
                    aria-label="Workspace 名称"
                    value={slug}
                    required
                    pattern="[A-Za-z0-9][A-Za-z0-9._-]{0,79}"
                    onChange={(event) => setSlug(event.target.value)}
                  />
                  <small>
                    {virtual
                      ? "仅保存名称，不创建本地目录"
                      : "支持字母、数字、点、下划线和短横线；不更改本地路径"}
                  </small>
                </label>
                <label>
                  描述
                  <input
                    aria-label="描述"
                    value={description}
                    onChange={(event) => setDescription(event.target.value)}
                  />
                </label>
              </fieldset>
              <WorkspaceSelectionPreview
                drafts={drafts}
                repositories={repositories}
                originalModes={Object.fromEntries(
                  (item.repositories ?? []).map((repo) => [
                    repo.repository_id,
                    repo.mode || "worktree",
                  ]),
                )}
                activeId={activeId}
                pending={pending}
                onActive={setActiveId}
                onRemove={(id) => {
                  const repo = repositories.find((row) => row.id === id);
                  if (repo) select(repo, false);
                }}
              />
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
                />
                <section className="we-config">
                  {active && repository ? (
                    <>
                      <div className="we-config-heading">
                        <Icon name="repo" />
                        <div>
                          <h3>{repository.alias}</h3>
                          <p title={repository.remote_url || undefined}>
                            {repository.remote_url || "尚未配置远程地址"}
                          </p>
                        </div>
                      </div>
                      <fieldset className="we-fields" disabled={pending}>
                        <label>
                          挂载方式
                          <select
                            aria-label="挂载方式"
                            value={active.mode}
                            onChange={(event) =>
                              setDrafts((items) =>
                                items.map((draft) =>
                                  draft.repositoryId === active.repositoryId
                                    ? {
                                        ...draft,
                                        mode:
                                          event.target.value === "checkout"
                                            ? "checkout"
                                            : "worktree",
                                      }
                                    : draft,
                                ),
                              )
                            }
                          >
                            <option value="checkout">Checkout · 独立仓库副本</option>
                            <option value="worktree">Worktree · 共享 Git 对象</option>
                          </select>
                          <small>
                            {active.mode === "worktree"
                              ? "共享源仓库的 Git 数据；目标分支不能被其他 Worktree 占用。"
                              : "独立工作目录，不改变源仓库当前分支。"}
                          </small>
                        </label>
                        {virtual ? null : (
                          <label>
                            分支操作
                            <select
                              aria-label="分支操作"
                              value={active.branchAction}
                              onChange={(event) =>
                                setDrafts((items) =>
                                  items.map((draft) =>
                                    draft.repositoryId === active.repositoryId
                                      ? {
                                          ...draft,
                                          branchAction:
                                            event.target.value === "create" ? "create" : "existing",
                                        }
                                      : draft,
                                  ),
                                )
                              }
                            >
                              <option value="existing">使用已有分支</option>
                              <option value="create">创建新分支</option>
                            </select>
                          </label>
                        )}
                        <label>
                          {active.branchAction === "create" ? "新分支名称" : "目标分支"}
                          <input
                            aria-label="目标分支"
                            value={active.branch}
                            required
                            onChange={(event) =>
                              setDrafts((items) =>
                                items.map((draft) =>
                                  draft.repositoryId === active.repositoryId
                                    ? { ...draft, branch: event.target.value }
                                    : draft,
                                ),
                              )
                            }
                          />
                        </label>
                        {active.branchAction === "create" || active.fromRef ? (
                          <label>
                            <span>
                              From Branch{" "}
                              {active.branchAction === "create" ? (
                                <span className="we-required">必填</span>
                              ) : null}
                            </span>
                            <input
                              aria-label="From Branch"
                              value={active.fromRef}
                              placeholder="例如 origin/main"
                              onChange={(event) =>
                                setDrafts((items) =>
                                  items.map((draft) =>
                                    draft.repositoryId === active.repositoryId
                                      ? { ...draft, fromRef: event.target.value }
                                      : draft,
                                  ),
                                )
                              }
                            />
                          </label>
                        ) : null}
                        <details className="we-advanced">
                          <summary>高级选项</summary>
                          <label>
                            Subpath
                            <input
                              aria-label="Subpath"
                              value={active.subpath}
                              placeholder="可选，相对目录"
                              onChange={(event) =>
                                setDrafts((items) =>
                                  items.map((draft) =>
                                    draft.repositoryId === active.repositoryId
                                      ? { ...draft, subpath: event.target.value }
                                      : draft,
                                  ),
                                )
                              }
                            />
                            <small>仅挂载仓库中的指定子目录。</small>
                          </label>
                        </details>
                      </fieldset>
                    </>
                  ) : (
                    <div className="we-empty">
                      <Icon name="repo" />
                      <h3>选择一个仓库</h3>
                      <p>勾选左侧仓库，配置它的挂载方式与分支。</p>
                    </div>
                  )}
                </section>
              </div>
              {error ? (
                <div className="we-feedback">
                  <p role="alert">{error}</p>
                </div>
              ) : null}
              <footer className="we-footer">
                <small>
                  {virtual
                    ? "仅更新虚拟 Workspace 配置，不创建本地目录。"
                    : "保留自定义配置；有未提交改动时停止切换分支。"}
                </small>
                <div>
                  <button type="button" disabled={pending} onClick={() => setOpen(false)}>
                    关闭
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
  { id: "cursor-agent", label: "Cursor Agent(Grok Build)", mark: "A" },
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
}: {
  pending: boolean;
  onLaunch: (ide: string) => void;
  compact?: boolean;
  label?: string;
}) {
  const [toolId, setToolId] = useState("vscode");
  const [expanded, setExpanded] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const selected = OPEN_TOOLS.find((tool) => tool.id === toolId) || OPEN_TOOLS[0];
  useEffect(() => {
    if (!expanded) return;
    function outside(event: PointerEvent) {
      if (!root.current?.contains(event.target as Node)) setExpanded(false);
    }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [expanded]);
  function launch(id: string) {
    setToolId(id);
    setExpanded(false);
    onLaunch(id);
  }
  return (
    <div className={"open-control" + (compact ? " compact" : "")} ref={root}>
      <div className="open-split">
        <button
          type="button"
          className="open-main"
          disabled={pending}
          title={"使用 " + selected.label + " 打开" + (label ? " " + label : "")}
          onClick={() => launch(selected.id)}
        >
          <span className={"tool-mark tool-" + selected.id}>{selected.mark}</span>
          <span>{pending ? "打开中" : "打开"}</span>
        </button>
        <button
          type="button"
          className="open-toggle"
          disabled={pending}
          aria-label="选择打开方式"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
          >
            <path d="m4 6 4 4 4-4" />
          </svg>
        </button>
      </div>
      {expanded ? (
        <div className="open-popover" aria-label="打开方式">
          <div className="open-popover-heading">打开方式</div>
          {OPEN_TOOLS.map((tool) => (
            <button
              type="button"
              key={tool.id}
              className={toolId === tool.id ? "chosen" : ""}
              aria-pressed={toolId === tool.id}
              onClick={() => launch(tool.id)}
            >
              <span className={"tool-mark tool-" + tool.id}>{tool.mark}</span>
              <span>{tool.label}</span>
              {toolId === tool.id ? (
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                >
                  <path d="m3 8 3 3 7-7" />
                </svg>
              ) : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
