import { ApiClientError, apiFetch } from "../../api/client.ts";
import {
  useCancelRequirement,
  useCreateRequirement,
  useReleases,
  useRepositories,
  useRequirements,
  useUpdateRequirement,
  useRestoreRequirement,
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
} from "../../api/local.ts";
import { Sparkles } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import ReactMarkdown from "react-markdown";
import { Link, useNavigate, useParams } from "react-router-dom";
import remarkGfm from "remark-gfm";
import { buildChatHandoffState } from "../../lib/agent-handoff.ts";
import { isTemporaryRequirementKey } from "../../lib/requirement-key.ts";
import { AssociateWorkspaceDialog } from "./BindDialogs.tsx";
import { ScheduleListDialog } from "./ScheduleListDialog.tsx";
import { ImportRequirementsDialog } from "./ImportRequirementsDialog.tsx";
import { VirtualWorkspaceDialog } from "./VirtualWorkspaceDialog.tsx";
import { ArchivedNotice, Empty, Icon, ModalPortal, Search } from "../../components/Ui.tsx";
import { archivedRequirementIds, WorkbenchFrame } from "../workbench/WorkbenchPage.tsx";

export function RequirementsPage() {
  const requirements = useRequirements(100);
  const releases = useReleases(100);
  const workspaces = useWorkspaces(100);
  const mounts = useLocalMounts();
  const create = useCreateRequirement();
  const [search, setSearch] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState("");
  const keyword = search.trim().toLowerCase();
  const links = useMemo(() => {
    const grouped = new Map<string, string[]>();
    for (const workspace of workspaces.data?.items ?? []) {
      if (!workspace.requirement_id) continue;
      const names = grouped.get(workspace.requirement_id) ?? [];
      names.push(workspace.slug);
      grouped.set(workspace.requirement_id, names);
    }
    return grouped;
  }, [workspaces.data]);
  const archivedRequirements = useMemo(
    () => archivedRequirementIds(releases.data?.items),
    [releases.data?.items],
  );
  const items = (requirements.data?.items ?? []).filter((item) => {
    if (archivedRequirements.has(item.id) || item.cancelled_at) return false;
    const names = links.get(item.id)?.join(" ") ?? "";
    const versions = (releases.data?.items ?? [])
      .filter((release) => (release.requirement_ids ?? []).includes(item.id))
      .map((release) => `${release.name} ${release.release_date || ""}`)
      .join(" ");
    return `${item.key} ${item.title} ${names} ${versions}`.toLowerCase().includes(keyword);
  });

  return (
    <WorkbenchFrame>
      <section className="page enter requirement-list-page">
        <header className="agent-page-header">
          <div className="agent-page-title-group">
            <h1 className="agent-page-title">需求</h1>
            <span className="agent-count-pill">{items.length}</span>
          </div>
          <div className="agent-page-actions">
            <Search
              ariaLabel="搜索需求"
              value={search}
              placeholder="搜索编号、标题或 Workspace"
              onChange={setSearch}
            />
            <ImportRequirementsDialog />
            <button type="button" className="primary" onClick={() => setCreating(true)}>
              新建需求
            </button>
          </div>
        </header>
        {requirements.isError ? <div className="error-box">需求加载失败</div> : null}
        <div className="list-panel">
          {items.length ? (
            items.map((item) => {
              const related = (workspaces.data?.items ?? []).filter(
                (workspace) => workspace.requirement_id === item.id,
              );
              const names = related.map((workspace) => workspace.slug);
              const virtualOnly =
                related.length === 1 &&
                related[0] != null &&
                effectiveWorkspaceKind(related[0], mounts.data?.items) === "virtual";
              const repositoryCount = related.length
                ? new Set(
                    related.flatMap((workspace) =>
                      (workspace.repositories ?? []).map((repository) => repository.repository_id),
                    ),
                  ).size
                : (item.repositories ?? []).length;
              const release = (releases.data?.items ?? []).find((row) =>
                (row.requirement_ids ?? []).includes(item.id),
              );
              return (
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
                        {!item.cancelled_at && (!related.length || virtualOnly) ? (
                          <VirtualWorkspaceDialog
                            requirementId={item.id}
                            requirement={item}
                            workspace={virtualOnly ? related[0] : undefined}
                            compact
                          />
                        ) : related.length ? (
                          <span className="workspace-link-status linked">已关联</span>
                        ) : (
                          <span className="workspace-link-status unlinked">未关联</span>
                        )}
                        <small className="requirement-workspace-name">
                          {names.length ? names.join("、") : "待创建或绑定 Workspace"}
                        </small>
                        <small className="requirement-repository-count">
                          · {repositoryCount} 仓库
                        </small>
                        {item.cancelled_at ? <span className="archive-label">已取消</span> : null}
                      </span>
                    </div>
                    <div className="requirement-schedule-actions">
                      {item.cancelled_at ? null : (
                        <ScheduleListDialog requirement={item} release={release} />
                      )}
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
              );
            })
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
        {creating ? (
          <NewRequirementDialog
            pending={create.isPending}
            error={
              createError || (create.error instanceof ApiClientError ? create.error.message : "")
            }
            onClose={() => {
              setCreateError("");
              setCreating(false);
            }}
            onCreate={async (body) => {
              setCreateError("");
              try {
                const created = await create.mutateAsync({
                  ...(body.key ? { key: body.key } : {}),
                  title: body.title,
                  content_md: body.content,
                  repositories: body.repositories,
                });
                for (const content of body.acceptance) {
                  await apiFetch(`/api/requirements/${created.id}/acceptance-items`, {
                    method: "POST",
                    body: JSON.stringify({ content }),
                  });
                }
                setCreating(false);
              } catch (failure) {
                setCreateError(failure instanceof Error ? failure.message : "创建需求失败");
              }
            }}
          />
        ) : null}
      </section>
    </WorkbenchFrame>
  );
}

function NewRequirementDialog({
  pending,
  error,
  onClose,
  onCreate,
}: {
  pending: boolean;
  error?: string;
  onClose: () => void;
  onCreate: (body: {
    key: string;
    title: string;
    content: string;
    acceptance: string[];
    repositories: Array<{ repository_id: string; branch: string; mode: "worktree" }>;
  }) => void;
}) {
  const repositories = useRepositories(100);
  const [key, setKey] = useState("");
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [acceptance, setAcceptance] = useState("");
  const [selected, setSelected] = useState<Record<string, string>>({});
  return (
    <ModalPortal>
      <div className="dialog-overlay" onClick={() => !pending && onClose()} />
      <div className="dialog-content" role="dialog" aria-label="创建需求">
        <h2>创建需求</h2>
        <p>需求只描述内容、验收和仓库映射，不包含优先级或进度。</p>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            onCreate({
              key: key.trim(),
              title: title.trim(),
              content,
              acceptance: acceptance
                .split("\n")
                .map((line) => line.trim())
                .filter(Boolean),
              repositories: Object.entries(selected).map(([repositoryId, branch]) => ({
                repository_id: repositoryId,
                branch: branch.trim() || "main",
                mode: "worktree" as const,
              })),
            });
          }}
        >
          <label>
            需求编号
            <input
              aria-label="需求编号"
              value={key}
              placeholder="#31584（留空自动生成 D-xxx）"
              onChange={(event) => setKey(event.target.value)}
            />
          </label>
          <label>
            标题
            <input
              aria-label="标题"
              value={title}
              required
              placeholder="例如：工作台启动桥接"
              onChange={(event) => setTitle(event.target.value)}
            />
          </label>
          <label>
            需求内容
            <textarea
              aria-label="需求内容"
              rows={5}
              value={content}
              placeholder="支持 Markdown"
              onChange={(event) => setContent(event.target.value)}
            />
          </label>
          <label>
            验收项
            <textarea
              aria-label="验收项"
              rows={3}
              value={acceptance}
              placeholder="每行一项"
              onChange={(event) => setAcceptance(event.target.value)}
            />
          </label>
          <fieldset>
            <legend>关联仓库</legend>
            {(repositories.data?.items ?? []).map((repository) => (
              <label key={repository.id}>
                <input
                  type="checkbox"
                  checked={repository.id in selected}
                  onChange={(event) =>
                    setSelected((current) => {
                      const next = { ...current };
                      if (event.target.checked)
                        next[repository.id] = current[repository.id] || "main";
                      else delete next[repository.id];
                      return next;
                    })
                  }
                />
                {repository.alias}
                <input
                  aria-label={`${repository.alias} 分支`}
                  value={selected[repository.id] || "main"}
                  onChange={(event) =>
                    setSelected((current) => ({ ...current, [repository.id]: event.target.value }))
                  }
                />
              </label>
            ))}
          </fieldset>
          {error ? <p role="alert">{error}</p> : null}
          <div className="dialog-actions">
            <button type="button" disabled={pending} onClick={onClose}>
              取消
            </button>
            <button className="primary" disabled={pending}>
              {pending ? "提交中" : "创建"}
            </button>
          </div>
        </form>
      </div>
    </ModalPortal>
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
  const mounts = useLocalMounts();
  const cancel = useCancelRequirement();
  const restore = useRestoreRequirement();
  const [creatingWorkspace, setCreatingWorkspace] = useState<{ id: string; slug: string } | null>(
    null,
  );
  const materialize = useMaterializeWorkspace();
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
  return (
    <WorkbenchFrame>
      <section className="page enter unified-detail requirement-detail requirement-focused">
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
        {!item && requirements.data ? <p>找不到需求</p> : null}
        {item ? (
          <>
            <div className="detail-hero">
              <div>
                <div className="eyebrow">
                  {item.key}
                  {isTemporaryRequirementKey(item.key) && !item.cancelled_at && !readOnly ? (
                    <AssignNumberButton requirementId={item.id} />
                  ) : null}
                </div>
                <h1>{item.title}</h1>
                <div className="requirement-release-meta">
                  {linkedReleases.length ? (
                    linkedReleases.map((release) => (
                      <Link
                        className="requirement-release-badge"
                        key={release.id}
                        to={"/versions/" + release.id}
                      >
                        <Icon name="tag" />
                        <strong>{release.name}</strong>
                        <span>
                          {release.release_date ? "发布 " + release.release_date : "发布日期待定"}
                        </span>
                      </Link>
                    ))
                  ) : (
                    <Link className="requirement-release-unlinked" to="/versions/unscheduled">
                      待排期
                    </Link>
                  )}
                  {item.updated_at ? (
                    <span className="requirement-updated-at">
                      更新于 {formatStamp(item.updated_at)}
                    </span>
                  ) : null}
                </div>
              </div>
              {!readOnly ? (
                <div className="workspace-actions">
                  {!item.cancelled_at ? (
                    <Link
                      className="agent-handoff-btn"
                      to="/chat"
                      state={buildChatHandoffState({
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
                    </Link>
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
                  {item.cancelled_at ? (
                    <button type="button" onClick={() => restore.mutate(item.id)}>
                      恢复需求
                    </button>
                  ) : (
                    <CancelRequirementButton
                      requirementKey={item.key}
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
            </div>
            <div className="unified-main">
              <article className="panel prose">
                <div className="panel-heading">
                  <h3>需求内容</h3>
                </div>
                {item.content_md ? (
                  <div className="markdown-body">
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>{item.content_md}</ReactMarkdown>
                  </div>
                ) : (
                  <p className="muted">尚未填写需求内容。</p>
                )}
                {(item.acceptance_items ?? []).length ? (
                  <div className="requirement-acceptance">
                    <h4>验收项</h4>
                    <ul>
                      {(item.acceptance_items ?? []).map((entry) => (
                        <li key={entry.id}>{entry.content}</li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </article>
              <article className="panel requirement-workspace-panel">
                <div className="panel-heading">
                  <h3>
                    {linked.length
                      ? "关联 Workspace"
                      : item.repositories?.length
                        ? "预期仓库映射"
                        : "关联 Workspace"}{" "}
                    <small>{linked.length || item.repositories?.length || ""}</small>
                  </h3>
                  {item.cancelled_at || readOnly ? null : (
                    <RequirementRepositoryEditor
                      requirementId={item.id}
                      current={item.repositories ?? []}
                      repositories={repositories.data?.items ?? []}
                    />
                  )}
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
                  <div className="requirement-workspace-list">
                    {linked.map((workspace) => {
                      const effectiveKind = effectiveWorkspaceKind(workspace, mounts.data?.items);
                      const isVirtual = effectiveKind === "virtual";
                      return (
                        <section className="requirement-workspace-item" key={workspace.id}>
                          <div className="requirement-workspace-row">
                            <div className="requirement-workspace-title">
                              <strong title={workspace.slug}>{workspace.slug}</strong>
                              <span
                                className={
                                  "workspace-kind-pill " + (isVirtual ? "virtual" : "local")
                                }
                              >
                                {isVirtual ? "虚拟" : "本地"}
                              </span>
                            </div>
                            <div className="workspace-actions">
                              {isVirtual && !item.cancelled_at && !readOnly ? (
                                <VirtualWorkspaceDialog
                                  requirementId={item.id}
                                  requirement={item}
                                  workspace={workspace}
                                />
                              ) : null}
                              <Link to={"/workspaces/" + workspace.id}>
                                查看 <Icon name="arrow" />
                              </Link>
                            </div>
                          </div>
                          <p
                            className="requirement-workspace-path"
                            title={workspace.description?.trim() || "未添加说明"}
                          >
                            {workspace.description?.trim() || "未添加说明"}
                          </p>
                          {(workspace.repositories ?? []).length ? (
                            <ul className="requirement-mount-list">
                              {(workspace.repositories ?? []).map((mount) => (
                                <li key={mount.repository_id + (mount.branch || "")}>
                                  <strong>
                                    {repositories.data?.items.find(
                                      (row) => row.id === mount.repository_id,
                                    )?.alias || mount.repository_id}
                                  </strong>
                                  <code>{mount.branch || "未记录分支"}</code>
                                  <span className="repo-mode-pill">
                                    {isVirtual ? "虚拟" : mount.mode || "未记录模式"}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          ) : (
                            <p className="requirement-workspace-empty">暂无仓库挂载</p>
                          )}
                          <RequirementSessions workspaceId={workspace.id} virtual={isVirtual} />
                        </section>
                      );
                    })}
                  </div>
                ) : item.repositories?.length ? null : (
                  <p>尚未关联 Workspace。可以从右上角关联已有 Workspace，或新建一个。</p>
                )}
                {linked.length && (item.repositories ?? []).length ? (
                  <details className="expected-repositories">
                    <summary>
                      预期仓库映射 <span>{item.repositories?.length}</span>
                    </summary>
                    <ul className="requirement-mount-list">
                      {(item.repositories ?? []).map((mapping) => (
                        <li key={mapping.repository_id}>
                          <strong>
                            {repositories.data?.items.find(
                              (row) => row.id === mapping.repository_id,
                            )?.alias || mapping.repository_id}
                          </strong>
                          <code>{mapping.branch || "未记录分支"}</code>
                          <span className="repo-mode-pill">{mapping.mode || "未记录模式"}</span>
                        </li>
                      ))}
                    </ul>
                  </details>
                ) : !linked.length && (item.repositories ?? []).length ? (
                  <ul className="requirement-mount-list">
                    {(item.repositories ?? []).map((mapping) => (
                      <li key={mapping.repository_id}>
                        <strong>
                          {repositories.data?.items.find((row) => row.id === mapping.repository_id)
                            ?.alias || mapping.repository_id}
                        </strong>
                        <code>{mapping.branch || "未记录分支"}</code>
                        <span className="repo-mode-pill">{mapping.mode || "未记录模式"}</span>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </article>
            </div>
          </>
        ) : null}
      </section>
    </WorkbenchFrame>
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
                  {item.updatedAt ? <small>{formatStamp(item.updatedAt)}</small> : null}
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

function AssignNumberButton({ requirementId }: { requirementId: string }) {
  const update = useUpdateRequirement();
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");
  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)}>
        补录编号
      </button>
    );
  }
  return (
    <>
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
    </>
  );
}

function CancelRequirementButton({
  requirementKey,
  pending,
  onConfirm,
}: {
  requirementKey: string;
  pending: boolean;
  onConfirm: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  return (
    <>
      <button type="button" className="repository-delete" onClick={() => setOpen(true)}>
        取消需求
      </button>
      {open ? (
        <>
          <div className="dialog-overlay" onClick={() => !pending && setOpen(false)} />
          <div className="dialog-content" role="dialog" aria-label="取消需求">
            <h2>取消需求</h2>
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
        </>
      ) : null}
    </>
  );
}

function RequirementRepositoryEditor({
  requirementId,
  current,
  repositories,
}: {
  requirementId: string;
  current: Array<{ repository_id: string; branch: string }>;
  repositories: Array<{ id: string; alias: string }>;
}) {
  const update = useUpdateRequirement();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<Record<string, string>>({});
  return open ? (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        update.mutate(
          {
            id: requirementId,
            repositories: Object.entries(selected).map(([id, branch]) => ({
              repository_id: id,
              branch: branch.trim() || "main",
              mode: "worktree" as const,
            })),
          },
          { onSuccess: () => setOpen(false) },
        );
      }}
    >
      <fieldset>
        <legend>编辑仓库映射</legend>
        {repositories.map((repository) => (
          <label key={repository.id}>
            <input
              type="checkbox"
              checked={repository.id in selected}
              onChange={(event) =>
                setSelected((items) => {
                  const next = { ...items };
                  if (event.target.checked) next[repository.id] = items[repository.id] || "main";
                  else delete next[repository.id];
                  return next;
                })
              }
            />
            {repository.alias}
            <input
              aria-label={`${repository.alias} 分支`}
              value={selected[repository.id] || "main"}
              onChange={(event) =>
                setSelected((items) => ({ ...items, [repository.id]: event.target.value }))
              }
            />
          </label>
        ))}
      </fieldset>
      {update.error instanceof ApiClientError ? <p>{update.error.message}</p> : null}
      <button type="submit" disabled={update.isPending}>
        {update.isPending ? "保存中" : "保存仓库映射"}
      </button>
      <button type="button" disabled={update.isPending} onClick={() => setOpen(false)}>
        取消
      </button>
    </form>
  ) : (
    <button
      type="button"
      onClick={() => {
        setSelected(
          Object.fromEntries(current.map((item) => [item.repository_id, item.branch || "main"])),
        );
        setOpen(true);
      }}
    >
      编辑仓库映射
    </button>
  );
}
