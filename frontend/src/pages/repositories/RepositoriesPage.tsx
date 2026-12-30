import {
  useCreateRepository,
  useCreateRepositoryGroup,
  useDeleteRepository,
  useDeleteRepositoryGroup,
  useMembers,
  useRepositories,
  useRepositoryGroups,
  useRepositoryRequirements,
  useUpdateRepository,
  useUpdateRepositoryGroup,
} from "../../api/hooks.ts";
import {
  useCloneRepository,
  useTeamMode,
  type GeneratedRepositorySummary,
} from "../../api/local.ts";
import type { Repository, RepositoryGroup } from "../../api/types.ts";
import { ApiClientError } from "../../api/client.ts";
import {
  FolderKanban,
  GitBranch,
  GripVertical,
  Layers,
  Pencil,
  Plus,
  Sparkles,
  Star,
  Trash2,
} from "lucide-react";
import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { AppShell } from "../../components/AppShell.tsx";
import { endEntityDrag, startEntityDrag } from "../../lib/entity-dnd.ts";
import {
  buildMemberDisplayMap,
  matchesOwnerFilter,
  OwnerBadge,
  OwnerFilterBar,
  useOwnerFilter,
} from "../../components/OwnerFilter.tsx";
import {
  Empty,
  ErrorState,
  formatStamp,
  Icon,
  NotFoundState,
  Search,
  SoftPath,
  ToastMessage,
} from "../../components/Ui.tsx";
import { BringToChatAction } from "../../components/BringToChatAction.tsx";
import { EntitySessionsButton } from "../../components/EntitySessionsPanel.tsx";
import { buildChatHandoffState } from "../../lib/agent-handoff.ts";
import { RepositoryFormDialog } from "./RegisterRepositoryDialog.tsx";
import { RepositoryGroupDialog } from "./RepositoryGroupDialog.tsx";

type GroupFilter = "all" | "ungrouped" | string;

export function RepositoriesPage() {
  const repositories = useRepositories(100);
  const groups = useRepositoryGroups();
  const create = useCreateRepository();
  const createGroup = useCreateRepositoryGroup();
  const updateGroup = useUpdateRepositoryGroup();
  const deleteGroup = useDeleteRepositoryGroup();
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [editingGroup, setEditingGroup] = useState<RepositoryGroup | null>(null);
  const [confirmDeleteGroupId, setConfirmDeleteGroupId] = useState<string>("");
  const [activeFilter, setActiveFilter] = useState<GroupFilter>("all");
  const [search, setSearch] = useState("");

  const items = repositories.data?.items ?? [];
  const groupItems = groups.data?.items ?? [];
  const repoById = useMemo(() => new Map(items.map((repo) => [repo.id, repo])), [items]);

  const activeGroup = useMemo(
    () =>
      activeFilter !== "all" && activeFilter !== "ungrouped"
        ? (groupItems.find((item) => item.id === activeFilter) ?? null)
        : null,
    [activeFilter, groupItems],
  );

  const groupedRepoIds = useMemo(() => {
    const ids = new Set<string>();
    for (const group of groupItems) {
      for (const member of group.members) {
        ids.add(member.repository_id);
      }
    }
    for (const repo of items) {
      if ((repo.groups?.length ?? 0) > 0) ids.add(repo.id);
    }
    return ids;
  }, [groupItems, items]);

  const ungroupedCount = useMemo(
    () => items.filter((repo) => !groupedRepoIds.has(repo.id)).length,
    [items, groupedRepoIds],
  );

  const keyword = search.trim().toLowerCase();

  const visibleEntries = useMemo(() => {
    if (activeGroup) {
      return activeGroup.members
        .map((member) => {
          const fullRepo = repoById.get(member.repository_id);
          const repo: Repository = fullRepo ?? {
            id: member.repository_id,
            alias: member.alias,
            remote_url: member.remote_url,
            subpath: member.subpath,
            commit_compare_branch: member.commit_compare_branch,
            review_enabled: member.review_enabled,
            ai_summary_enabled: member.ai_summary_enabled,
          };
          return { repo, isPrimary: member.is_primary };
        })
        .filter(({ repo }) =>
          keyword
            ? `${repo.alias} ${repo.remote_url || ""} ${repo.subpath || ""} ${repo.commit_compare_branch || ""}`
                .toLowerCase()
                .includes(keyword)
            : true,
        );
    }
    const base =
      activeFilter === "ungrouped" ? items.filter((repo) => !groupedRepoIds.has(repo.id)) : items;
    return base
      .filter((repo) => {
        if (!keyword) return true;
        const groupText = (repo.groups ?? []).map((g) => g.name).join(" ");
        return `${repo.alias} ${repo.remote_url || ""} ${repo.subpath || ""} ${repo.commit_compare_branch || ""} ${groupText}`
          .toLowerCase()
          .includes(keyword);
      })
      .map((repo) => ({ repo, isPrimary: undefined as boolean | undefined }));
  }, [activeGroup, activeFilter, items, groupedRepoIds, keyword, repoById]);

  const groupError =
    createGroup.error instanceof ApiClientError
      ? createGroup.error.message
      : updateGroup.error instanceof ApiClientError
        ? updateGroup.error.message
        : deleteGroup.error instanceof ApiClientError
          ? deleteGroup.error.message
          : "";

  return (
    <AppShell>
      <section className="page enter repository-list-page">
        <header className="agent-page-header">
          <div className="agent-page-title-group">
            <h1 className="agent-page-title">仓库</h1>
            <span className="agent-count-pill">{items.length}</span>
            {groupItems.length > 0 ? (
              <span className="repo-header-meta">{groupItems.length} 个业务分组模板</span>
            ) : null}
          </div>
          <div className="agent-page-actions">
            <Search
              ariaLabel="搜索仓库"
              value={search}
              placeholder={`搜索 ${items.length} 个仓库别名、地址或分组`}
              onChange={setSearch}
            />
            <button type="button" onClick={() => setCreatingGroup(true)}>
              <Plus size={14} />
              新建分组
            </button>
            <button type="button" className="primary" onClick={() => setCreating(true)}>
              新增仓库
            </button>
          </div>
        </header>
        {groupError && !creatingGroup && !editingGroup ? (
          <div className="error-box" role="alert">
            {groupError}
          </div>
        ) : null}

        <div className="repo-workbench">
          <aside className="repo-group-rail" aria-label="仓库业务分组">
            <div className="repo-rail-section">
              <button
                type="button"
                className={"repo-rail-item" + (activeFilter === "all" ? " active" : "")}
                onClick={() => {
                  setActiveFilter("all");
                  setConfirmDeleteGroupId("");
                }}
              >
                <Layers size={14} />
                <span>全部仓库</span>
                <small>{items.length}</small>
              </button>
              <button
                type="button"
                className={"repo-rail-item" + (activeFilter === "ungrouped" ? " active" : "")}
                onClick={() => {
                  setActiveFilter("ungrouped");
                  setConfirmDeleteGroupId("");
                }}
              >
                <GitBranch size={14} />
                <span>未分组</span>
                <small>{ungroupedCount}</small>
              </button>
            </div>

            <div className="repo-rail-divider" />

            <div className="repo-rail-section">
              <div className="repo-rail-heading">
                <span>业务模块模板</span>
                <button
                  type="button"
                  className="repo-rail-add"
                  aria-label="新建业务模块分组"
                  title="新建业务模块分组"
                  onClick={() => setCreatingGroup(true)}
                >
                  <Plus size={13} />
                </button>
              </div>
              {groupItems.length ? (
                <div className="repo-rail-groups">
                  {groupItems.map((group) => (
                    <button
                      type="button"
                      key={group.id}
                      className={"repo-rail-item" + (activeFilter === group.id ? " active" : "")}
                      onClick={() => {
                        setActiveFilter(group.id);
                        setConfirmDeleteGroupId("");
                      }}
                    >
                      <FolderKanban size={14} />
                      <span title={group.name}>{group.name}</span>
                      <small>{group.total_count}</small>
                    </button>
                  ))}
                </div>
              ) : (
                <div className="repo-rail-empty">
                  <p>按业务模块（如 ERP价格模块、ERP基础数据）组合主要仓库，建工作台时一键带出。</p>
                  <button type="button" onClick={() => setCreatingGroup(true)}>
                    <Plus size={12} />
                    创建首个模板
                  </button>
                </div>
              )}
            </div>
          </aside>

          <div className="repo-main-pane">
            {activeGroup ? (
              <div className="repo-group-banner">
                <div className="repo-group-banner-info">
                  <div className="repo-group-banner-head">
                    <h2>{activeGroup.name}</h2>
                    <span className="repo-group-stat-pill">
                      主要 {activeGroup.primary_count} · 共 {activeGroup.total_count} 仓
                    </span>
                  </div>
                  {activeGroup.description ? <p>{activeGroup.description}</p> : null}
                </div>
                <div className="repo-group-banner-actions">
                  <Link
                    className="button-link primary"
                    to={`/workspaces?templateGroup=${encodeURIComponent(activeGroup.id)}`}
                  >
                    <Sparkles size={13} />
                    以此模板建 Workspace
                  </Link>
                  <button type="button" onClick={() => setEditingGroup(activeGroup)}>
                    <Pencil size={13} />
                    编辑分组
                  </button>
                  {confirmDeleteGroupId === activeGroup.id ? (
                    <div className="repo-group-delete-confirm">
                      <button
                        type="button"
                        className="danger"
                        disabled={deleteGroup.isPending}
                        onClick={() =>
                          deleteGroup.mutate(activeGroup.id, {
                            onSuccess: () => {
                              setConfirmDeleteGroupId("");
                              setActiveFilter("all");
                            },
                          })
                        }
                      >
                        {deleteGroup.isPending ? "删除中…" : "确认删除"}
                      </button>
                      <button type="button" onClick={() => setConfirmDeleteGroupId("")}>
                        取消
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="repo-group-delete-btn"
                      aria-label={"删除分组 " + activeGroup.name}
                      onClick={() => setConfirmDeleteGroupId(activeGroup.id)}
                    >
                      <Trash2 size={13} />
                    </button>
                  )}
                </div>
              </div>
            ) : null}

            <div className="repo-list-panel">
              {repositories.isLoading ? (
                <div className="skeleton detail" />
              ) : repositories.isError ? (
                <ErrorState
                  title="仓库列表加载失败"
                  error={repositories.error}
                  onRetry={() => void repositories.refetch()}
                />
              ) : visibleEntries.length ? (
                <>
                  <div
                    className={
                      "repo-list-header" + (activeGroup ? " is-group-view" : " is-all-view")
                    }
                    aria-hidden="true"
                  >
                    <span>仓库</span>
                    <span>{activeGroup ? "模块角色" : "业务分组"}</span>
                    <span>基线分支</span>
                    <span>审查状态</span>
                    <span>画像</span>
                    <span />
                  </div>
                  {visibleEntries.map(({ repo, isPrimary }) => {
                    const hasProfile = Boolean(readSummary(repo.ai_summary_json)?.summary);
                    const reviewEnabled = repo.review_enabled !== false;
                    const repoGroups = repo.groups ?? [];
                    return (
                      <Link
                        className={
                          "repo-list-row is-draggable-entity" +
                          (activeGroup ? " is-group-view" : " is-all-view")
                        }
                        to={"/repositories/" + repo.id}
                        key={repo.id}
                        draggable
                        onDragStart={(event) =>
                          startEntityDrag(event, {
                            type: "repository",
                            id: repo.id,
                            label: repo.alias,
                          })
                        }
                        onDragEnd={endEntityDrag}
                      >
                        <div className="repo-row-main">
                          <div className="repo-row-head">
                            <span
                              className="entity-drag-grip"
                              aria-hidden="true"
                              title="拖动仓库到底部对话框快速引用"
                            >
                              <GripVertical size={13} />
                            </span>
                            <GitBranch size={14} className="repo-row-icon" />
                            <h2 className="repo-row-alias">{repo.alias}</h2>
                            {repo.subpath ? (
                              <code className="repo-row-subpath">{repo.subpath}</code>
                            ) : null}
                          </div>
                          <p className="repo-row-remote" title={repo.remote_url || undefined}>
                            {repo.remote_url || "尚未配置远程地址"}
                          </p>
                        </div>
                        <div className="repo-col-groups">
                          {activeGroup ? (
                            <span className={"repo-role-badge" + (isPrimary ? " is-primary" : "")}>
                              {isPrimary ? <Star size={11} /> : null}
                              {isPrimary ? "主要仓库" : "辅助仓库"}
                            </span>
                          ) : repoGroups.length ? (
                            <div className="repo-group-chip-list">
                              {repoGroups.slice(0, 2).map((g) => (
                                <span
                                  key={g.id}
                                  className={
                                    "repo-group-chip" + (g.is_primary ? " is-primary" : "")
                                  }
                                  title={g.name + (g.is_primary ? "（主要）" : "（辅助）")}
                                >
                                  {g.name}
                                </span>
                              ))}
                              {repoGroups.length > 2 ? (
                                <span className="repo-group-chip-more">
                                  +{repoGroups.length - 2}
                                </span>
                              ) : null}
                            </div>
                          ) : (
                            <span className="repo-profile-empty">未分组</span>
                          )}
                        </div>
                        <div className="repo-col-branch">
                          <span className="repo-branch-pill">
                            <code>{repo.commit_compare_branch || "production"}</code>
                          </span>
                        </div>
                        <div className="repo-col-review">
                          <span
                            className={
                              "repository-review-label" + (reviewEnabled ? " enabled" : "")
                            }
                          >
                            {reviewEnabled ? "参与审查" : "不参与审查"}
                          </span>
                        </div>
                        <div className="repo-col-profile">
                          {hasProfile ? (
                            <span className="repo-profile-pill">已建画像</span>
                          ) : (
                            <span className="repo-profile-empty">—</span>
                          )}
                        </div>
                        <span className="repo-row-arrow">
                          <Icon name="arrow" />
                        </span>
                      </Link>
                    );
                  })}
                </>
              ) : (
                <Empty
                  title={
                    keyword
                      ? "没有匹配的仓库"
                      : activeGroup
                        ? `分组「${activeGroup.name}」还没有配置仓库`
                        : activeFilter === "ungrouped"
                          ? "全部仓库均已归入业务分组"
                          : "还没有仓库"
                  }
                  detail={
                    keyword
                      ? "试试按仓库别名、远程地址或分组名称搜索。"
                      : activeGroup
                        ? "点击上方「编辑分组」为该模块添加主要仓库。"
                        : activeFilter === "ungrouped"
                          ? "你可以切换到「全部仓库」或具体模块模板查看。"
                          : "点击「新增仓库」登记远程地址，不会克隆代码。"
                  }
                />
              )}
            </div>
          </div>
        </div>

        {creating ? (
          <RepositoryFormDialog
            title="新增仓库"
            description="登记仓库别名和来源，不克隆代码，也不创建本地目录。"
            pending={create.isPending}
            error={create.error instanceof ApiClientError ? create.error.message : ""}
            onClose={() => setCreating(false)}
            onSubmit={(body) =>
              create.mutate(body, {
                onSuccess: (repository) =>
                  navigate("/repositories/" + repository.id, { state: { registered: true } }),
              })
            }
          />
        ) : null}
        {creatingGroup ? (
          <RepositoryGroupDialog
            repositories={items}
            pending={createGroup.isPending}
            error={createGroup.error instanceof ApiClientError ? createGroup.error.message : ""}
            onClose={() => setCreatingGroup(false)}
            onSubmit={(body) =>
              createGroup.mutate(body, {
                onSuccess: (created) => {
                  setCreatingGroup(false);
                  setActiveFilter(created.id);
                },
              })
            }
          />
        ) : null}
        {editingGroup ? (
          <RepositoryGroupDialog
            group={editingGroup}
            repositories={items}
            pending={updateGroup.isPending}
            error={updateGroup.error instanceof ApiClientError ? updateGroup.error.message : ""}
            onClose={() => setEditingGroup(null)}
            onSubmit={(body) =>
              updateGroup.mutate(
                { id: editingGroup.id, ...body },
                { onSuccess: () => setEditingGroup(null) },
              )
            }
          />
        ) : null}
      </section>
    </AppShell>
  );
}

export function RepositoryDetailPage() {
  const { id = "" } = useParams();
  const repositories = useRepositories(100);
  const linked = useRepositoryRequirements(id);
  const teamMode = useTeamMode();
  const members = useMembers(teamMode.enabled);
  const update = useUpdateRepository();
  const remove = useDeleteRepository();
  const clone = useCloneRepository();
  const navigate = useNavigate();
  const registered = Boolean((useLocation().state as { registered?: boolean } | null)?.registered);
  const item = repositories.data?.items.find((row) => row.id === id);
  const [editing, setEditing] = useState(false);
  const currentMember = teamMode.currentMember;
  const [ownerFilter, setOwnerFilter] = useOwnerFilter(currentMember);
  const memberMap = useMemo(
    () => buildMemberDisplayMap(members.data?.items),
    [members.data?.items],
  );
  const linkedItems = Array.isArray(linked.data) ? linked.data : [];
  const visibleLinked = linkedItems.filter((requirement) =>
    matchesOwnerFilter(requirement.owner, ownerFilter, currentMember),
  );
  return (
    <AppShell>
      <section className="page enter unified-detail repository-detail repository-focused">
        <div className="workspace-breadcrumb">
          <Link to="/repositories">仓库</Link>
          <span>/</span>
          <span>{item?.alias || "详情"}</span>
        </div>
        {!item && repositories.isLoading ? <div className="skeleton detail" /> : null}
        {!item && repositories.isError ? (
          <ErrorState
            title="仓库详情加载失败"
            error={repositories.error}
            onRetry={() => void repositories.refetch()}
          />
        ) : null}
        {!item && !repositories.isLoading && !repositories.isError && repositories.data ? (
          <NotFoundState
            title="找不到该仓库"
            detail="该仓库可能已被删除，或当前访问链接已失效。"
            backTo="/repositories"
            backLabel="返回仓库列表"
          />
        ) : null}
        {item ? (
          <>
            <header className="vd-header repo-detail-header">
              <div className="vd-header-main">
                <div className="vd-title-row">
                  <GitBranch size={17} className="vd-title-icon" />
                  <h1>{item.alias}</h1>
                </div>
                {registered ? <ToastMessage>仓库已登记</ToastMessage> : null}
                <RepositoryLabels repository={item} />
                {(item.groups ?? []).length ? (
                  <div className="repo-detail-groups">
                    {(item.groups ?? []).map((g) => (
                      <span
                        key={g.id}
                        className={"repo-group-chip" + (g.is_primary ? " is-primary" : "")}
                      >
                        {g.name}
                        {g.is_primary ? " · 主要" : " · 辅助"}
                      </span>
                    ))}
                  </div>
                ) : null}
                <div className="repository-hero-remote">
                  {item.remote_url ? (
                    <SoftPath text={item.remote_url} />
                  ) : (
                    <code>尚未配置远程地址</code>
                  )}
                  {item.subpath ? (
                    <code className="repository-hero-subpath">{item.subpath}</code>
                  ) : null}
                </div>
                {clone.data?.path ? <p className="muted">本机目录：{clone.data.path}</p> : null}
                {clone.error instanceof ApiClientError ? (
                  <div className="error-box" role="alert">
                    {clone.error.message}
                  </div>
                ) : null}
              </div>
              <div className="vd-header-actions">
                {item.remote_url ? (
                  <button
                    type="button"
                    className="primary"
                    disabled={clone.isPending}
                    onClick={() => clone.mutate(item.id)}
                  >
                    克隆到本机
                  </button>
                ) : null}
                <button type="button" onClick={() => setEditing(true)}>
                  编辑仓库
                </button>
                <DeleteRepositoryButton
                  alias={item.alias}
                  linkedCount={linked.data?.length ?? 0}
                  pending={remove.isPending}
                  error={remove.error instanceof ApiClientError ? remove.error.message : ""}
                  onConfirm={() =>
                    remove.mutate(item.id, { onSuccess: () => navigate("/repositories") })
                  }
                />
              </div>
            </header>
            <div className="unified-main repository-detail-main">
              <RepositorySummary repository={item} />
              <div className="panel repository-requirements-panel">
                <div className="panel-heading">
                  <div className="vd-panel-title">
                    <h3>关联需求</h3>
                    <span>
                      {visibleLinked.length !== linkedItems.length
                        ? `${visibleLinked.length}/${linkedItems.length}`
                        : linkedItems.length}
                    </span>
                  </div>
                  {linkedItems.length > 0 ? (
                    <OwnerFilterBar
                      compact
                      value={ownerFilter}
                      onChange={setOwnerFilter}
                      members={members.data?.items}
                      currentMember={currentMember}
                      ownersInList={linkedItems.map((req) => req.owner)}
                      ariaLabel="按负责人筛选关联需求"
                    />
                  ) : null}
                </div>
                <div className="repository-requirement-list">
                  {visibleLinked.length ? (
                    visibleLinked.map((requirement) => (
                      <Link
                        className="repository-requirement-row"
                        key={requirement.id}
                        to={"/requirements/" + requirement.id}
                      >
                        <b>{requirement.key}</b>
                        <span className="vr-req-main">
                          <strong>{requirement.title}</strong>
                          {ownerFilter !== "mine" ? (
                            <OwnerBadge
                              owner={requirement.owner}
                              memberMap={memberMap}
                              currentMember={currentMember}
                            />
                          ) : null}
                        </span>
                        <Icon name="arrow" />
                      </Link>
                    ))
                  ) : linkedItems.length > 0 ? (
                    <p className="muted">
                      当前负责人视角下暂无关联需求，切换为「全部」可查看其余 {linkedItems.length}{" "}
                      条需求。
                    </p>
                  ) : (
                    <p className="muted">尚未关联需求</p>
                  )}
                </div>
              </div>
            </div>
          </>
        ) : null}
        {editing && item ? (
          <RepositoryFormDialog
            title="编辑仓库"
            description="修改仓库别名或来源；不会移动本地文件，也不影响已有 Workspace 挂载路径。"
            repository={item}
            pending={update.isPending}
            error={update.error instanceof ApiClientError ? update.error.message : ""}
            onClose={() => setEditing(false)}
            onSubmit={(body) =>
              update.mutate({ id: item.id, ...body }, { onSuccess: () => setEditing(false) })
            }
          />
        ) : null}
      </section>
    </AppShell>
  );
}

const SUMMARY_ROLES = [
  "domain-service",
  "bff-api",
  "frontend",
  "fullstack",
  "library",
  "infra",
  "unknown",
] as const;

function readSummary(value?: string): GeneratedRepositorySummary | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as GeneratedRepositorySummary;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function TagInput({
  label,
  values,
  onChange,
}: {
  label: string;
  values: string[];
  onChange: (values: string[]) => void;
}) {
  const [text, setText] = useState("");
  const valuesRef = useRef(values);
  valuesRef.current = values;
  function commit(raw: string) {
    const next = raw.trim().slice(0, 40);
    const current = valuesRef.current;
    setText("");
    if (!next || current.includes(next) || current.length >= 40) return;
    onChange([...current, next]);
  }
  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter" || event.key === ",") {
      event.preventDefault();
      commit(text);
      return;
    }
    if (event.key === "Backspace" && !text && valuesRef.current.length)
      onChange(valuesRef.current.slice(0, -1));
  }
  return (
    <label>
      {label}
      <div className="repository-tag-input">
        {values.map((item) => (
          <span className="repository-tag" key={item}>
            {item}
            <button
              type="button"
              aria-label={"移除 " + item}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onChange(valuesRef.current.filter((value) => value !== item))}
            >
              ×
            </button>
          </span>
        ))}
        <input
          aria-label={label}
          value={text}
          placeholder={values.length ? "" : "输入后回车添加"}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={onKeyDown}
          onBlur={() => (text.trim() ? commit(text) : setText(""))}
        />
      </div>
    </label>
  );
}

function RepositorySummary({ repository }: { repository: Repository }) {
  const update = useUpdateRepository();
  const [editing, setEditing] = useState(false);
  const [domain, setDomain] = useState("");
  const [role, setRole] = useState<(typeof SUMMARY_ROLES)[number]>("unknown");
  const [text, setText] = useState("");
  const [strong, setStrong] = useState<string[]>([]);
  const [terms, setTerms] = useState<string[]>([]);
  const [tech, setTech] = useState<string[]>([]);
  const [saved, setSaved] = useState("");
  const [entitiesOpen, setEntitiesOpen] = useState(false);
  const [entityHintOpen, setEntityHintOpen] = useState(false);
  const [fullOpen, setFullOpen] = useState(false);
  const stored = readSummary(repository.ai_summary_json);
  const summary = stored;
  const entityRecord = summary?.entities;
  const entities = entityRecord?.items ?? [];
  const matchWords = summary?.matchHints?.strong ?? [];
  const termsView = summary?.matchTerms ?? [];
  const techItems = summary?.techStack?.items ?? [];

  function beginEdit(source: GeneratedRepositorySummary | null) {
    setDomain(source?.domain || "");
    setRole(
      SUMMARY_ROLES.includes((source?.role || "") as (typeof SUMMARY_ROLES)[number])
        ? (source?.role as (typeof SUMMARY_ROLES)[number])
        : "unknown",
    );
    setText(source?.summary || "");
    setStrong([...(source?.matchHints?.strong || [])]);
    setTerms([...(source?.matchTerms || [])]);
    setTech([...(source?.techStack?.items || [])]);
    setSaved("");
    setEditing(true);
  }

  const reviewEnabled = repository.review_enabled !== false;

  return (
    <article className="panel repository-profile-panel">
      <div className="panel-heading repository-profile-heading">
        <h3>仓库画像</h3>
        <div className="repository-profile-actions">
          {editing ? (
            <>
              <button type="button" disabled={update.isPending} onClick={() => setEditing(false)}>
                取消
              </button>
              <button
                type="submit"
                form="repository-profile-form"
                className="primary"
                disabled={update.isPending}
              >
                {update.isPending ? "保存中…" : "保存"}
              </button>
            </>
          ) : (
            <>
              <EntitySessionsButton
                entityType="repository"
                entityId={repository.id}
                entityLabel={repository.alias}
              />
              <BringToChatAction
                className="agent-handoff-btn"
                handoff={buildChatHandoffState({
                  prefillSkillId: "repo-summary",
                  prefillMentions: [
                    { type: "repository", id: repository.id, label: repository.alias },
                  ],
                })}
              >
                <Sparkles size={13} />
                <code>/repo-summary</code>
              </BringToChatAction>
              <button type="button" onClick={() => beginEdit(summary)}>
                编辑
              </button>
            </>
          )}
        </div>
      </div>
      <div className="repository-profile-meta">
        <span className="repository-compare-label">
          基线 <code>{repository.commit_compare_branch || "production"}</code>
        </span>
        <span className={"repository-review-label " + (reviewEnabled ? "enabled" : "disabled")}>
          {reviewEnabled ? "参与审查" : "不参与审查"}
        </span>
        {summary?.domain ? (
          <span className="repository-compare-label">{summary.domain}</span>
        ) : null}
        {summary?.role && summary.role !== "unknown" ? (
          <span className="repository-compare-label">{summary.role}</span>
        ) : null}
        {summary?.userRevised ? (
          <span className="repository-review-label enabled">含手工修订</span>
        ) : null}
      </div>
      {summary?.error || repository.ai_summary_error ? (
        <p role="alert">{summary?.error || repository.ai_summary_error}</p>
      ) : null}
      {editing ? (
        <form
          id="repository-profile-form"
          className="repository-profile-edit"
          onSubmit={(event) => {
            event.preventDefault();
            const current = stored || {};
            const next = {
              ...current,
              domain: domain.trim().slice(0, 40),
              role: SUMMARY_ROLES.includes(role) ? role : "unknown",
              summary: text.trim().slice(0, 800),
              matchTerms: terms.slice(0, 40),
              matchHints: { strong: strong.slice(0, 40), weak: current.matchHints?.weak || [] },
              techStack: { items: tech.slice(0, 40), evidence: current.techStack?.evidence || [] },
              structured: true,
              status: "complete",
              userRevised: true,
              userRevisedAt: new Date().toISOString(),
            };
            update.mutate(
              { id: repository.id, ai_summary_json: JSON.stringify(next) },
              {
                onSuccess: () => {
                  setEditing(false);
                  setSaved("仓库画像已保存，下次在对话页使用 /repo-summary 生成时会参考此修订");
                },
              },
            );
          }}
        >
          <label>
            业务域
            <input
              aria-label="业务域"
              maxLength={40}
              value={domain}
              onChange={(event) => setDomain(event.target.value)}
            />
          </label>
          <label>
            角色
            <select
              aria-label="角色"
              value={role}
              onChange={(event) => setRole(event.target.value as (typeof SUMMARY_ROLES)[number])}
            >
              {SUMMARY_ROLES.map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </select>
          </label>
          <label>
            摘要说明
            <textarea
              aria-label="摘要"
              rows={5}
              maxLength={800}
              value={text}
              onChange={(event) => setText(event.target.value)}
            />
          </label>
          <TagInput label="匹配词" values={strong} onChange={setStrong} />
          <TagInput label="检索词 matchTerms" values={terms} onChange={setTerms} />
          <TagInput label="技术栈" values={tech} onChange={setTech} />
          <p className="muted">
            保存后，在对话页使用 <code>/repo-summary</code>{" "}
            生成时会把上述内容作为参考底稿；匹配词会与模型结果合并，不会直接丢掉你加的词。
          </p>
          {update.error instanceof ApiClientError ? (
            <p role="alert">{update.error.message}</p>
          ) : null}
        </form>
      ) : (
        <>
          {summary?.summary ? (
            <p className="repository-profile-summary">{summary.summary}</p>
          ) : (
            <p className="muted repository-profile-empty">
              尚无仓库画像，可在对话页输入 <code>/repo-summary</code>{" "}
              生成并保存，或点击「编辑」手动维护。
            </p>
          )}
          {entityRecord?.scanned && entities.length ? (
            <div className="repository-profile-band">
              <div className="repository-profile-band-title">
                <h4>实体边界</h4>
                <button
                  type="button"
                  className="repository-hint-button"
                  aria-label="实体边界说明"
                  aria-expanded={entityHintOpen}
                  onClick={() => setEntityHintOpen((value) => !value)}
                >
                  !
                </button>
                {entityHintOpen ? (
                  <div className="repository-hint-popover" role="note">
                    <p>页面仅展示核心实体（最多 20 个），完整列表已写入摘要结果。</p>
                    <button
                      type="button"
                      className="repository-text-link"
                      onClick={() => {
                        setEntityHintOpen(false);
                        setEntitiesOpen(true);
                      }}
                    >
                      完整实体
                    </button>
                  </div>
                ) : null}
              </div>
              {entityRecord.note ? <p className="muted">{entityRecord.note}</p> : null}
              <div className="repository-labels repository-summary-labels">
                {entities.slice(0, 20).map((item) => (
                  <span
                    className="repository-entity-label"
                    key={`${item.path}#${item.name}`}
                    title={item.kind ? `${item.kind} · ${item.path}` : item.path}
                  >
                    {item.name}
                  </span>
                ))}
              </div>
            </div>
          ) : null}
          {entityRecord && !entityRecord.scanned ? (
            <div className="repository-profile-band">
              <h4>实体边界</h4>
              <p className="muted">{entityRecord.note || "未扫描实体边界"}</p>
            </div>
          ) : null}
          {matchWords.length ? (
            <div className="repository-profile-band">
              <h4>匹配词</h4>
              <div className="repository-labels repository-summary-labels">
                {matchWords.slice(0, 20).map((term) => (
                  <span className="repository-compare-label" key={term}>
                    {term}
                  </span>
                ))}
              </div>
            </div>
          ) : null}
          {techItems.length ? (
            <div className="repository-profile-band">
              <h4>技术栈</h4>
              <div className="repository-labels repository-summary-labels">
                {techItems.map((item) => (
                  <span className="repository-entity-label" key={item}>
                    {item}
                  </span>
                ))}
              </div>
            </div>
          ) : null}
          {repository.ai_summary_updated_at || summary?.summary ? (
            <p className="muted repository-profile-updated">
              {repository.ai_summary_updated_at
                ? "更新于 " + formatStamp(repository.ai_summary_updated_at)
                : ""}
              {summary?.model ? " · " + summary.model : ""}
              {summary?.summary ? (
                <>
                  {" "}
                  <button
                    type="button"
                    className="repository-text-link"
                    onClick={() => setFullOpen(true)}
                  >
                    完整摘要
                  </button>
                </>
              ) : null}
              {summary?.userRevisedAt ? " · 手工修订 " + formatStamp(summary.userRevisedAt) : ""}
            </p>
          ) : null}
          {saved ? <ToastMessage>{saved}</ToastMessage> : null}
        </>
      )}
      {entitiesOpen
        ? createPortal(
            <>
              <div className="dialog-overlay" onClick={() => setEntitiesOpen(false)} />
              <div
                className="dialog-content repository-profile-dialog"
                role="dialog"
                aria-label="完整实体"
              >
                <h2>完整实体</h2>
                <p>
                  共 {entities.length} 个实体
                  {entityRecord?.truncated ? "（扫描结果已截断）" : ""}。
                </p>
                <div className="repository-dialog-labels repository-labels repository-summary-labels">
                  {entities.map((item) => (
                    <span
                      className="repository-entity-label"
                      key={`${item.path}#${item.name}`}
                      title={item.kind ? `${item.kind} · ${item.path}` : item.path}
                    >
                      {item.name}
                    </span>
                  ))}
                </div>
                <div className="dialog-actions">
                  <button type="button" onClick={() => setEntitiesOpen(false)}>
                    关闭
                  </button>
                </div>
              </div>
            </>,
            document.body,
          )
        : null}
      {fullOpen
        ? createPortal(
            <>
              <div className="dialog-overlay" onClick={() => setFullOpen(false)} />
              <div
                className="dialog-content repository-profile-dialog"
                role="dialog"
                aria-label="完整摘要"
              >
                <h2>完整摘要</h2>
                <p>
                  {summary?.domain || repository.alias}
                  {summary?.role && summary.role !== "unknown" ? " · " + summary.role : ""}
                  {summary?.model ? " · " + summary.model : ""}
                </p>
                <div className="repository-full-summary">
                  <p>{summary?.summary || "暂无摘要正文"}</p>
                  {matchWords.length ? (
                    <section>
                      <h4>匹配词</h4>
                      <div className="repository-labels repository-summary-labels">
                        {matchWords.map((term) => (
                          <span className="repository-compare-label" key={term}>
                            {term}
                          </span>
                        ))}
                      </div>
                    </section>
                  ) : null}
                  {termsView.length ? (
                    <section>
                      <h4>检索词</h4>
                      <div className="repository-labels repository-summary-labels">
                        {termsView.map((term) => (
                          <span className="repository-compare-label" key={term}>
                            {term}
                          </span>
                        ))}
                      </div>
                    </section>
                  ) : null}
                  {techItems.length ? (
                    <section>
                      <h4>技术栈</h4>
                      <div className="repository-labels repository-summary-labels">
                        {techItems.map((item) => (
                          <span className="repository-entity-label" key={item}>
                            {item}
                          </span>
                        ))}
                      </div>
                    </section>
                  ) : null}
                  {entities.length ? (
                    <section>
                      <h4>实体边界（{entities.length}）</h4>
                      <div className="repository-labels repository-summary-labels">
                        {entities.map((item) => (
                          <span
                            className="repository-entity-label"
                            key={`${item.path}#${item.name}`}
                            title={item.kind ? `${item.kind} · ${item.path}` : item.path}
                          >
                            {item.name}
                          </span>
                        ))}
                      </div>
                    </section>
                  ) : null}
                </div>
                <div className="dialog-actions">
                  <button type="button" onClick={() => setFullOpen(false)}>
                    关闭
                  </button>
                </div>
              </div>
            </>,
            document.body,
          )
        : null}
    </article>
  );
}

function RepositoryLabels({ repository }: { repository: Repository }) {
  const review = repository.review_enabled !== false;
  const branch = repository.commit_compare_branch || "production";
  return (
    <div className="repository-labels">
      <span className="repository-compare-label" title={"基线分支：" + branch}>
        基线分支 <code>{branch}</code>
      </span>
      <span className={"repository-review-label " + (review ? "enabled" : "disabled")}>
        {review ? "参与审查" : "不参与审查"}
      </span>
    </div>
  );
}

function DeleteRepositoryButton({
  alias,
  linkedCount,
  pending,
  error,
  onConfirm,
}: {
  alias: string;
  linkedCount: number;
  pending: boolean;
  error: string;
  onConfirm: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  return (
    <>
      <button type="button" className="repository-delete" onClick={() => setOpen(true)}>
        删除仓库
      </button>
      {open ? (
        <>
          <div className="dialog-overlay" onClick={() => !pending && setOpen(false)} />
          <div className="dialog-content" role="dialog" aria-label="删除仓库登记">
            <h2>删除仓库登记</h2>
            <p>
              仅移除工作台登记和仓库目录配置，不删除本地仓库、文件或远端仓库。有需求或 Workspace
              引用时禁止删除。
            </p>
            {linkedCount ? (
              <p role="alert">当前有 {linkedCount} 个关联需求，请先解除关联。</p>
            ) : null}
            <label>
              输入 {alias} 确认
              <input
                aria-label={"输入 " + alias + " 确认"}
                value={confirmation}
                autoComplete="off"
                disabled={pending}
                onChange={(event) => setConfirmation(event.target.value)}
              />
            </label>
            {error ? <p role="alert">{error}</p> : null}
            <div className="dialog-actions">
              <button type="button" disabled={pending} onClick={() => setOpen(false)}>
                取消
              </button>
              <button
                type="button"
                className="repository-delete"
                disabled={pending || confirmation !== alias || linkedCount > 0}
                onClick={onConfirm}
              >
                {pending ? "删除中" : "确认删除"}
              </button>
            </div>
          </div>
        </>
      ) : null}
    </>
  );
}
