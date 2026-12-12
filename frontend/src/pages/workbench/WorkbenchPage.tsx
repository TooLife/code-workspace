import {
  useCreateWorkspace,
  useReleases,
  useRepositories,
  useRepositoryGroups,
  useRequirements,
  useVersionNumbering,
  useWorkspaces,
} from "../../api/hooks.ts";
import {
  effectiveWorkspaceKind,
  useCloneRepository,
  useDiscoveredWorkspaces,
  useLocalMounts,
  useLocalSettings,
  useMaterializeLog,
  useMaterializeWorkspace,
  useRecognizeWorkspace,
  useRepositoryPath,
  useSelectDirectory,
} from "../../api/local.ts";
import type { Release, Repository, WorkspaceDefinition } from "../../api/types.ts";
import { ApiClientError } from "../../api/client.ts";
import {
  ArrowRight,
  Calendar,
  ChevronDown,
  FolderGit2,
  FolderOpen,
  LayoutGrid,
  List,
  Sparkles,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { AppShell } from "../../components/AppShell.tsx";
import { Empty, Icon, ModalPortal, Search } from "../../components/Ui.tsx";
import { buildChatHandoffState } from "../../lib/agent-handoff.ts";
import { workspaceDisplayTitle, workspaceSecondarySlug } from "../../lib/workspace-display.ts";
import { releaseDisplayName } from "../versions/release-calendar.ts";
import {
  WorkspaceRepositoryPicker,
  WorkspaceSelectionPreview,
  workspaceDefaultsFrom,
} from "./WorkspaceEditorParts.tsx";

export { WorkspaceSelectionPreview };

export function archivedRequirementIds(releases: Release[] | undefined) {
  return new Set(
    (releases ?? [])
      .filter((release) => release.archived_at)
      .flatMap((release) => release.requirement_ids ?? []),
  );
}

export function isOpenWorkspace(item: WorkspaceDefinition, archivedRequirements: Set<string>) {
  return (
    !item.archived_at && !(item.requirement_id && archivedRequirements.has(item.requirement_id))
  );
}

function formatTime(value?: string) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${date.getMonth() + 1}月${date.getDate()}日 ${hours}:${minutes}`;
}

type WorkbenchFilter = "all" | "local" | "virtual" | "linked" | "unlinked";
type WorkbenchViewMode = "grid" | "list";

const WORKBENCH_VIEW_STORAGE_KEY = "cwm.workbench.viewMode";

function loadWorkbenchViewMode(): WorkbenchViewMode {
  try {
    return window.localStorage.getItem(WORKBENCH_VIEW_STORAGE_KEY) === "list" ? "list" : "grid";
  } catch {
    return "grid";
  }
}

export function WorkbenchPage() {
  const navigate = useNavigate();
  const workspaces = useWorkspaces(100);
  const requirements = useRequirements(100);
  const releases = useReleases(100);
  const repositories = useRepositories(100);
  const repoGroups = useRepositoryGroups();
  const numbering = useVersionNumbering();
  const numberingEnabled = numbering.data?.enabled !== false;
  const [searchParams, setSearchParams] = useSearchParams();
  const appliedTemplateRef = useRef("");
  const create = useCreateWorkspace();
  const materialize = useMaterializeWorkspace();
  const [creatingWorkspace, setCreatingWorkspace] = useState<{ id: string; slug: string } | null>(
    null,
  );
  const materializeProgress = useMaterializeLog(
    creatingWorkspace?.id || "",
    Boolean(creatingWorkspace),
  );
  const settings = useLocalSettings();
  const mounts = useLocalMounts();
  const discovered = useDiscoveredWorkspaces();
  const recognize = useRecognizeWorkspace();
  const selectDirectory = useSelectDirectory();
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<WorkbenchFilter>("all");
  const [viewMode, setViewMode] = useState<WorkbenchViewMode>(loadWorkbenchViewMode);
  const [creating, setCreating] = useState(false);
  const [slug, setSlug] = useState("");
  const [description, setDescription] = useState("");
  const [requirementId, setRequirementId] = useState("");
  const [pickingRequirement, setPickingRequirement] = useState(false);
  const [requirementSearch, setRequirementSearch] = useState("");
  const [pickedRequirement, setPickedRequirement] = useState("");
  const [repoSearch, setRepoSearch] = useState("");
  const [activeId, setActiveId] = useState("");
  const [drafts, setDrafts] = useState<MountDraft[]>([]);
  const templateGroupId = searchParams.get("templateGroup") || "";
  const switchViewMode = (next: WorkbenchViewMode) => {
    setViewMode(next);
    try {
      window.localStorage.setItem(WORKBENCH_VIEW_STORAGE_KEY, next);
    } catch {
      // ignore storage errors in restricted environments
    }
  };
  useEffect(() => {
    if (
      !templateGroupId ||
      appliedTemplateRef.current === templateGroupId ||
      !repoGroups.data?.items ||
      !repositories.data?.items
    ) {
      return;
    }
    const group = repoGroups.data.items.find((item) => item.id === templateGroupId);
    if (!group) return;
    appliedTemplateRef.current = templateGroupId;
    const primary = group.members.filter((m) => m.is_primary);
    const chosen = primary.length > 0 ? primary : group.members;
    const repoById = new Map(repositories.data.items.map((r) => [r.id, r]));
    const nextDrafts: MountDraft[] = chosen
      .map((member) => repoById.get(member.repository_id))
      .filter((repo): repo is Repository => Boolean(repo))
      .map((repo) => ({
        repositoryId: repo.id,
        branch: "",
        fromRef: repo.commit_compare_branch || "",
        mode: "worktree" as const,
        subpath: repo.subpath || "",
      }));
    setDrafts(nextDrafts);
    setActiveId(nextDrafts[0]?.repositoryId || "");
    setCreating(true);
    setSearchParams({}, { replace: true });
  }, [templateGroupId, repoGroups.data, repositories.data, setSearchParams]);
  const keys = useMemo(
    () => new Map((requirements.data?.items ?? []).map((item) => [item.id, item.key])),
    [requirements.data],
  );
  const titles = useMemo(
    () => new Map((requirements.data?.items ?? []).map((item) => [item.id, item.title])),
    [requirements.data],
  );
  const repoAliases = useMemo(
    () => new Map((repositories.data?.items ?? []).map((item) => [item.id, item.alias])),
    [repositories.data],
  );
  const releaseByRequirementId = useMemo(() => {
    const map = new Map<string, Release>();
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
  const items = (workspaces.data?.items ?? []).filter((item) =>
    isOpenWorkspace(item, archivedRequirements),
  );
  const openRequirements = (requirements.data?.items ?? []).filter(
    (item) => !archivedRequirements.has(item.id),
  );
  const kindById = useMemo(
    () => new Map(items.map((item) => [item.id, effectiveWorkspaceKind(item, mounts.data?.items)])),
    [items, mounts.data?.items],
  );
  const filterCounts = useMemo(() => {
    let local = 0;
    let virtual = 0;
    let linked = 0;
    let unlinked = 0;
    for (const item of items) {
      if (kindById.get(item.id) === "virtual") virtual += 1;
      else local += 1;
      if (item.requirement_id) linked += 1;
      else unlinked += 1;
    }
    return { all: items.length, local, virtual, linked, unlinked };
  }, [items, kindById]);
  const visible = items.filter((item) => {
    const kind = kindById.get(item.id) ?? "local";
    if (filter === "local" && kind !== "local") return false;
    if (filter === "virtual" && kind !== "virtual") return false;
    if (filter === "linked" && !item.requirement_id) return false;
    if (filter === "unlinked" && item.requirement_id) return false;
    const requirementKey = item.requirement_id ? keys.get(item.requirement_id) : "";
    const requirementTitle = item.requirement_id ? titles.get(item.requirement_id) : "";
    const versions = (releases.data?.items ?? [])
      .filter(
        (release) =>
          item.requirement_id && (release.requirement_ids ?? []).includes(item.requirement_id),
      )
      .map((release) => `${release.name} ${release.release_date || ""}`)
      .join(" ");
    const aliases = (item.repositories ?? [])
      .map((repo) => repoAliases.get(repo.repository_id))
      .filter(Boolean)
      .join(" ");
    const text =
      `${item.slug} ${item.description} ${requirementKey ?? ""} ${requirementTitle ?? ""} ${versions} ${aliases}`.toLowerCase();
    return text.includes(search.trim().toLowerCase());
  });
  const discoveredUnregistered = (discovered.data?.items ?? []).filter(
    (item) => item.directory && !items.some((workspace) => workspace.slug === item.slug),
  );

  return (
    <WorkbenchFrame>
      <section className="page enter wb-page">
        <header className="agent-page-header">
          <div className="agent-page-title-group">
            <h1 className="agent-page-title">工作台</h1>
            <span className="agent-count-pill">{items.length}</span>
          </div>
          <div className="agent-page-actions">
            <Search
              ariaLabel="搜索"
              value={search}
              placeholder={
                workspaces.isLoading
                  ? "加载 Workspace…"
                  : `搜索 ${items.length} 个 Workspace、需求、版本或仓库`
              }
              onChange={setSearch}
            />
            <button type="button" className="primary" onClick={() => setCreating(true)}>
              创建 Workspace
            </button>
          </div>
        </header>
        {items.length > 0 ? (
          <div className="wb-toolbar">
            <div className="wb-filter-tabs" role="tablist" aria-label="Workspace 筛选">
              {(
                [
                  ["all", "全部", filterCounts.all],
                  ["local", "本地", filterCounts.local],
                  ["virtual", "虚拟", filterCounts.virtual],
                  ["linked", "已关联需求", filterCounts.linked],
                  ["unlinked", "未关联", filterCounts.unlinked],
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
            <div className="wb-view-switch" role="group" aria-label="视图切换">
              <button
                type="button"
                className={"wb-view-btn" + (viewMode === "grid" ? " is-active" : "")}
                aria-pressed={viewMode === "grid"}
                onClick={() => switchViewMode("grid")}
              >
                <LayoutGrid size={13} />
                <span>卡片</span>
              </button>
              <button
                type="button"
                className={"wb-view-btn" + (viewMode === "list" ? " is-active" : "")}
                aria-pressed={viewMode === "list"}
                onClick={() => switchViewMode("list")}
              >
                <List size={13} />
                <span>列表</span>
              </button>
            </div>
          </div>
        ) : null}
        {workspaces.isError ? <div className="error-box">工作台加载失败</div> : null}
        {discoveredUnregistered.length > 0 ? (
          <div className="wb-discovered" role="region" aria-label="发现本机目录">
            <div className="wb-discovered-head">
              <FolderOpen size={14} />
              <span>发现 {discoveredUnregistered.length} 个未登记的本机工作台目录</span>
            </div>
            <div className="wb-discovered-list">
              {discoveredUnregistered.map((item) => (
                <div className="wb-discovered-row" key={item.directory}>
                  <div className="wb-discovered-info">
                    <div className="wb-discovered-title">
                      <strong>{item.slug}</strong>
                      <span className="muted">{item.description || "未添加说明"}</span>
                    </div>
                    <code>{item.directory}</code>
                  </div>
                  <button
                    type="button"
                    className="primary"
                    disabled={recognize.isPending}
                    onClick={() => recognize.mutate(item.directory)}
                  >
                    登记到工作台
                  </button>
                </div>
              ))}
            </div>
          </div>
        ) : null}
        {recognize.error instanceof ApiClientError ? (
          <p role="alert">{recognize.error.message}</p>
        ) : null}
        {workspaces.isLoading ? (
          <div className="skeleton-grid" />
        ) : !visible.length && !creatingWorkspace ? (
          <Empty
            title={search.trim() || filter !== "all" ? "没有匹配的 Workspace" : "还没有 Workspace"}
            detail={
              search.trim() || filter !== "all"
                ? "试试切换筛选条件，或按名称、需求编号、版本号或仓库名搜索。"
                : "点击「创建 Workspace」选择仓库并生成本地目录；已存在于本机的工作台目录会自动识别。"
            }
          />
        ) : viewMode === "list" ? (
          <div className="wb-list-wrap">
            {creatingWorkspace ? (
              <CreateJobCard
                slug={creatingWorkspace.slug}
                running={materialize.isPending}
                logs={
                  Array.isArray(materializeProgress.data?.logs) ? materializeProgress.data.logs : []
                }
                error={materialize.error instanceof ApiClientError ? materialize.error.message : ""}
              />
            ) : null}
            <div className="wb-table">
              <div className="wb-table-head">
                <span>Workspace</span>
                <span>需求 / 排期</span>
                <span>挂载仓库</span>
                <span>状态</span>
                <span>更新时间</span>
                <span />
              </div>
              {visible.map((item) => {
                const effectiveKind = kindById.get(item.id) ?? "local";
                const requirementKey = keys.get(item.requirement_id || "");
                const requirementTitle = titles.get(item.requirement_id || "");
                const scheduledRelease = item.requirement_id
                  ? releaseByRequirementId.get(item.requirement_id)
                  : undefined;
                const releaseLabel = scheduledRelease
                  ? releaseDisplayName(scheduledRelease, numberingEnabled)
                  : "";
                const mountedRepos = (item.repositories ?? []).map(
                  (repo) => repoAliases.get(repo.repository_id) || repo.repository_id,
                );
                return (
                  <WorkspaceListRow
                    key={item.id}
                    item={item}
                    effectiveKind={effectiveKind}
                    requirementKey={requirementKey}
                    requirementTitle={requirementTitle}
                    releaseLabel={releaseLabel}
                    mountedRepos={mountedRepos}
                  />
                );
              })}
            </div>
          </div>
        ) : (
          <div className="workspace-grid wb-grid">
            {creatingWorkspace ? (
              <CreateJobCard
                slug={creatingWorkspace.slug}
                running={materialize.isPending}
                logs={
                  Array.isArray(materializeProgress.data?.logs) ? materializeProgress.data.logs : []
                }
                error={materialize.error instanceof ApiClientError ? materialize.error.message : ""}
              />
            ) : null}
            {visible.map((item, index) => {
              const scheduledRelease = item.requirement_id
                ? releaseByRequirementId.get(item.requirement_id)
                : undefined;
              const releaseLabel = scheduledRelease
                ? releaseDisplayName(scheduledRelease, numberingEnabled)
                : "";
              const mountedRepos = (item.repositories ?? []).map(
                (repo) => repoAliases.get(repo.repository_id) || repo.repository_id,
              );
              return (
                <WorkspaceCard
                  key={item.id}
                  index={index}
                  item={item}
                  effectiveKind={kindById.get(item.id) ?? "local"}
                  requirementKey={keys.get(item.requirement_id || "")}
                  requirementTitle={titles.get(item.requirement_id || "")}
                  releaseLabel={releaseLabel}
                  mountedRepos={mountedRepos}
                />
              );
            })}
          </div>
        )}
      </section>
      {creating ? (
        <CreateWorkspaceForm
          slug={slug}
          description={description}
          requirementId={requirementId}
          requirements={openRequirements}
          repositories={repositories.data?.items ?? []}
          repositoriesLoading={repositories.isLoading}
          root={settings.data?.root || ""}
          drafts={drafts}
          activeId={activeId}
          repoSearch={repoSearch}
          pickingRequirement={pickingRequirement}
          requirementSearch={requirementSearch}
          pickedRequirement={pickedRequirement}
          pending={create.isPending}
          error={
            create.error instanceof ApiClientError
              ? create.error.message
              : materialize.error instanceof ApiClientError
                ? materialize.error.message
                : ""
          }
          onSlug={setSlug}
          onDescription={setDescription}
          onClose={() => setCreating(false)}
          onSelectDirectory={() => selectDirectory.mutate()}
          onRepoSearch={setRepoSearch}
          onActive={setActiveId}
          onDrafts={setDrafts}
          onPickRequirement={() => {
            setPickedRequirement(requirementId);
            setRequirementSearch("");
            setPickingRequirement(true);
          }}
          onClearRequirement={() => setRequirementId("")}
          onRequirementSearch={setRequirementSearch}
          onPickedRequirement={setPickedRequirement}
          onCancelRequirement={() => setPickingRequirement(false)}
          onConfirmRequirement={() => {
            setRequirementId(pickedRequirement);
            const selected = openRequirements.find((item) => item.id === pickedRequirement);
            if (selected) {
              const defaults = workspaceDefaultsFrom(
                selected,
                (workspaces.data?.items ?? []).map((item) => item.slug),
              );
              setSlug((current) => (current.trim() ? current : defaults.slug));
              setDescription((current) => (current.trim() ? current : defaults.description));
            }
            setPickingRequirement(false);
          }}
          onSubmit={() => {
            const mounts = drafts.map((draft) => ({
              repository_id: draft.repositoryId,
              branch: draft.branch.trim() || draft.fromRef.trim(),
              from_ref: draft.fromRef.trim(),
              mode: draft.mode,
              subpath: draft.subpath.trim(),
            }));
            create.mutate(
              {
                slug,
                description,
                kind: "local",
                ...(requirementId ? { requirement_id: requirementId } : {}),
                repositories: mounts,
              },
              {
                onSuccess: (created) => {
                  const finish = () => {
                    setCreatingWorkspace(null);
                    navigate("/workspaces/" + created.id, { state: { created: true } });
                  };
                  setSlug("");
                  setDescription("");
                  setRequirementId("");
                  setDrafts([]);
                  setActiveId("");
                  setCreating(false);
                  if (mounts.length > 0) {
                    setCreatingWorkspace({ id: created.id, slug: created.slug || slug });
                    materialize.mutate(created.id, { onSuccess: finish });
                    return;
                  }
                  finish();
                },
              },
            );
          }}
        />
      ) : null}
    </WorkbenchFrame>
  );
}

export function WorkbenchFrame({ children }: { children: ReactNode }) {
  return <AppShell>{children}</AppShell>;
}

export type MountDraft = {
  repositoryId: string;
  branch: string;
  fromRef: string;
  mode: "worktree" | "checkout";
  subpath: string;
};

export function CreateWorkspaceForm({
  slug,
  description,
  requirementId,
  requirements,
  repositories,
  repositoriesLoading,
  root,
  drafts,
  activeId,
  repoSearch,
  pickingRequirement,
  requirementSearch,
  pickedRequirement,
  pending,
  error,
  onSlug,
  onDescription,
  onClose,
  onSelectDirectory,
  onRepoSearch,
  onActive,
  onDrafts,
  onPickRequirement,
  onClearRequirement,
  onRequirementSearch,
  onPickedRequirement,
  onCancelRequirement,
  onConfirmRequirement,
  onSubmit,
  embedded = false,
  requirementLocked = false,
}: {
  slug: string;
  description: string;
  requirementId: string;
  requirements: Array<{ id: string; key: string; title: string }>;
  repositories: Repository[];
  repositoriesLoading: boolean;
  root: string;
  drafts: MountDraft[];
  activeId: string;
  repoSearch: string;
  pickingRequirement: boolean;
  requirementSearch: string;
  pickedRequirement: string;
  pending: boolean;
  error: string;
  onSlug: (value: string) => void;
  onDescription: (value: string) => void;
  onClose: () => void;
  onSelectDirectory: () => void;
  onRepoSearch: (value: string) => void;
  onActive: (id: string) => void;
  onDrafts: (drafts: MountDraft[]) => void;
  onPickRequirement: () => void;
  onClearRequirement: () => void;
  onRequirementSearch: (value: string) => void;
  onPickedRequirement: (id: string) => void;
  onCancelRequirement: () => void;
  onConfirmRequirement: () => void;
  onSubmit: () => void;
  embedded?: boolean;
  requirementLocked?: boolean;
}) {
  const linked = requirements.find((item) => item.id === requirementId);
  const active = drafts.find((draft) => draft.repositoryId === activeId);
  const repository = repositories.find((repo) => repo.id === activeId);
  const requirementItems = requirements.filter((item) =>
    `${item.key} ${item.title}`.toLowerCase().includes(requirementSearch.trim().toLowerCase()),
  );
  const missingBranch = drafts.some((draft) => draft.mode === "worktree" && !draft.branch.trim());
  function select(repo: Repository, checked: boolean) {
    if (!checked) {
      const next = drafts.filter((draft) => draft.repositoryId !== repo.id);
      onDrafts(next);
      if (activeId === repo.id) onActive(next[0]?.repositoryId || "");
      return;
    }
    onDrafts([
      ...drafts,
      {
        repositoryId: repo.id,
        branch: "",
        fromRef: repo.commit_compare_branch || "",
        mode: "worktree",
        subpath: repo.subpath || "",
      },
    ]);
    onActive(repo.id);
  }
  function selectMany(reposToAdd: Repository[]) {
    const existing = new Set(drafts.map((item) => item.repositoryId));
    const additions: MountDraft[] = reposToAdd
      .filter((repo) => !existing.has(repo.id))
      .map((repo) => ({
        repositoryId: repo.id,
        branch: "",
        fromRef: repo.commit_compare_branch || "",
        mode: "worktree",
        subpath: repo.subpath || "",
      }));
    if (!additions.length) return;
    onDrafts([...drafts, ...additions]);
    onActive(additions[0].repositoryId);
  }
  function remove(id: string) {
    const next = drafts.filter((draft) => draft.repositoryId !== id);
    onDrafts(next);
    if (activeId === id) onActive(next[0]?.repositoryId || "");
  }
  const editor = (
    <>
      <header className="we-header">
        <div>
          <h2>创建 Workspace</h2>
          <p>选择挂载仓库，再配置创建方式与分支。</p>
        </div>
      </header>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit();
        }}
      >
        <div className="we-requirement-link">
          {requirementLocked ? null : (
            <button type="button" disabled={pending} onClick={onPickRequirement}>
              {linked ? linked.key + " · " + linked.title : "选择需求"}
            </button>
          )}
          {linked && !requirementLocked ? (
            <button type="button" disabled={pending} onClick={onClearRequirement}>
              清除
            </button>
          ) : null}
          <span className="muted" title={root || undefined}>
            {root || "未选择工作目录"}
          </span>
          <button type="button" onClick={onSelectDirectory}>
            选择工作目录
          </button>
        </div>
        {pickingRequirement
          ? createPortal(
              <>
                <div
                  className="dialog-overlay we-requirement-overlay"
                  onClick={onCancelRequirement}
                />
                <div
                  className="dialog-content we-requirement-dialog"
                  role="dialog"
                  aria-label="选择需求"
                >
                  <h2>选择需求</h2>
                  <p>
                    创建后关联该需求。需求已有 Workspace
                    时会再增加一个，不改写已有仓库映射。可不选。
                  </p>
                  <input
                    aria-label="搜索需求"
                    placeholder="搜索编号或标题"
                    value={requirementSearch}
                    onChange={(event) => onRequirementSearch(event.target.value)}
                  />
                  <div className="binding-options">
                    {requirementItems.map((item) => (
                      <label className="simple-option" key={item.id}>
                        <input
                          type="radio"
                          name="create-requirement"
                          checked={pickedRequirement === item.id}
                          onChange={() => onPickedRequirement(item.id)}
                        />
                        <span>
                          {item.key} · {item.title}
                        </span>
                      </label>
                    ))}
                  </div>
                  {!requirementItems.length ? <p>没有可关联的需求。</p> : null}
                  <div className="dialog-actions">
                    <button type="button" onClick={onCancelRequirement}>
                      取消
                    </button>
                    <button
                      type="button"
                      className="primary"
                      disabled={!pickedRequirement}
                      onClick={onConfirmRequirement}
                    >
                      确认
                    </button>
                  </div>
                </div>
              </>,
              document.body,
            )
          : null}
        <fieldset className="we-basics" disabled={pending}>
          <label>
            Workspace 名称
            <input
              name="slug"
              aria-label="Workspace 名称"
              value={slug}
              pattern="[A-Za-z0-9][A-Za-z0-9._-]{0,79}"
              required
              onChange={(event) => onSlug(event.target.value)}
            />
            <small>支持字母、数字、点、下划线和短横线</small>
          </label>
          <label>
            描述
            <input
              name="description"
              aria-label="描述"
              value={description}
              onChange={(event) => onDescription(event.target.value)}
            />
          </label>
        </fieldset>
        <WorkspaceSelectionPreview
          drafts={drafts}
          repositories={repositories}
          activeId={activeId}
          pending={pending}
          onActive={onActive}
          onRemove={remove}
        />
        <div className="we-body">
          <WorkspaceRepositoryPicker
            repositories={repositories}
            loading={repositoriesLoading}
            selectedIds={drafts.map((draft) => draft.repositoryId)}
            activeId={activeId}
            busy={pending}
            search={repoSearch}
            onSearch={onRepoSearch}
            onActive={onActive}
            onSelect={select}
            onSelectMany={selectMany}
          />
          <section className="we-config">
            {active && repository ? (
              <RepositoryConfig
                repository={repository}
                draft={active}
                disabled={pending}
                onChange={(changes) =>
                  onDrafts(
                    drafts.map((draft) =>
                      draft.repositoryId === active.repositoryId ? { ...draft, ...changes } : draft,
                    ),
                  )
                }
              />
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
            {requirementLocked
              ? "创建后自动关联当前需求。该需求已有 Workspace 时会再增加一个。"
              : linked
                ? "创建后将与 " + linked.key + " 关联，不改写该需求已有仓库映射。"
                : "创建本地目录与 .code-workspace；不会自动关联需求，可稍后在详情中绑定。"}
          </small>
          <div>
            <button type="button" disabled={pending} onClick={onClose}>
              取消
            </button>
            <button className="primary" disabled={!drafts.length || missingBranch || pending}>
              {pending ? "提交中" : "创建 Workspace"}
            </button>
          </div>
        </footer>
      </form>
    </>
  );
  if (embedded) return editor;
  return (
    <ModalPortal>
      <div className="dialog-overlay" onClick={onClose} />
      <div
        className="dialog-content workspace-editor workspace-creator"
        role="dialog"
        aria-label="创建 Workspace"
      >
        {editor}
      </div>
    </ModalPortal>
  );
}

function CreateJobCard({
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
        <i className={error ? "failed" : running ? "running" : "pending"} />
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

function RepositoryConfig({
  repository,
  draft,
  disabled,
  onChange,
}: {
  repository: Repository;
  draft: MountDraft;
  disabled: boolean;
  onChange: (changes: Partial<MountDraft>) => void;
}) {
  const localPath = useRepositoryPath(repository.id, true);
  const clone = useCloneRepository();
  return (
    <>
      <div className="we-config-heading">
        <Icon name="repo" />
        <div>
          <h3>{repository.alias}</h3>
          <p title={localPath.data?.path || repository.remote_url || undefined}>
            {localPath.data?.path ||
              (repository.remote_url
                ? "创建时从远程地址拉取到当前电脑"
                : "请先到仓库管理中配置本地来源")}
          </p>
        </div>
      </div>
      <fieldset disabled={disabled} className="we-fields">
        <label>
          挂载方式
          <div className="we-select-wrap">
            <select
              aria-label="挂载方式"
              value={draft.mode}
              onChange={(event) =>
                onChange({ mode: event.target.value === "checkout" ? "checkout" : "worktree" })
              }
            >
              <option value="checkout">Checkout · 独立仓库副本</option>
              <option value="worktree">Worktree · 共享 Git 对象</option>
            </select>
            <ChevronDown size={14} className="we-select-chevron" />
          </div>
          <small>
            {draft.mode === "worktree"
              ? "共享源仓库的 Git 数据；目标分支不能被其他 Worktree 占用。"
              : "独立工作目录，不改变源仓库当前分支。"}
          </small>
        </label>
        <label>
          目标分支
          <input
            aria-label="目标分支"
            value={draft.branch}
            placeholder="例如 feature/order-detail"
            onChange={(event) => onChange({ branch: event.target.value })}
          />
          <small>Worktree 需填写目标分支；Checkout 留空时使用 From Branch。</small>
        </label>
        <label>
          From Branch
          <input
            aria-label="From Branch"
            value={draft.fromRef}
            placeholder="例如 origin/main"
            onChange={(event) => onChange({ fromRef: event.target.value })}
          />
        </label>
        <details className="we-advanced">
          <summary>高级选项</summary>
          <label>
            Subpath
            <input
              aria-label="Subpath"
              value={draft.subpath}
              placeholder="可选，相对目录"
              onChange={(event) => onChange({ subpath: event.target.value })}
            />
            <small>仅挂载仓库中的指定子目录。</small>
          </label>
        </details>
        {repository.remote_url ? (
          <button
            type="button"
            disabled={clone.isPending}
            onClick={() => clone.mutate(repository.id)}
          >
            克隆到本机
          </button>
        ) : null}
        {clone.error instanceof ApiClientError ? <span>{clone.error.message}</span> : null}
      </fieldset>
    </>
  );
}

function WorkspaceCard({
  item,
  index,
  effectiveKind,
  requirementKey,
  requirementTitle,
  releaseLabel,
  mountedRepos,
}: {
  item: WorkspaceDefinition;
  index: number;
  effectiveKind: "local" | "virtual";
  requirementKey?: string;
  requirementTitle?: string;
  releaseLabel?: string;
  mountedRepos: string[];
}) {
  const linked = Boolean(item.requirement_id);
  const displayTitle = workspaceDisplayTitle(item, requirementTitle);
  const secondarySlug = workspaceSecondarySlug(item, requirementTitle);
  const shownRepos = mountedRepos.slice(0, 3);
  const extraRepos = mountedRepos.length - shownRepos.length;
  return (
    <article className="workspace-card wb-card" style={{ animationDelay: `${index * 35}ms` }}>
      <Link to={"/workspaces/" + item.id} className="wb-card-main">
        <div className="wb-card-top">
          <h2 title={displayTitle}>{displayTitle}</h2>
          <span
            className={
              "workspace-kind-badge " + (effectiveKind === "virtual" ? "virtual" : "local")
            }
          >
            {effectiveKind === "virtual" ? "虚拟" : "本地"}
          </span>
        </div>
        <div className="wb-card-identity">
          {secondarySlug ? (
            <code className="wb-slug-code" title={secondarySlug}>
              {secondarySlug}
            </code>
          ) : (
            <span className="wb-empty-desc">未添加说明</span>
          )}
          {linked ? (
            <span
              className="wb-req-pill"
              title={[requirementKey, requirementTitle].filter(Boolean).join(" · ")}
            >
              已关联 · {requirementKey || "需求"}
            </span>
          ) : null}
          {releaseLabel ? (
            <span className="wb-release-pill">
              <Calendar size={11} />
              {releaseLabel}
            </span>
          ) : null}
          {item.archived_at ? <span className="archive-label">已归档</span> : null}
        </div>
        <div className="wb-card-repos">
          {shownRepos.length ? (
            <>
              {shownRepos.map((alias) => (
                <span className="wb-repo-pill" key={alias} title={alias}>
                  <FolderGit2 size={11} />
                  <span>{alias}</span>
                </span>
              ))}
              {extraRepos > 0 ? <span className="wb-repo-more">+{extraRepos}</span> : null}
            </>
          ) : (
            <span className="wb-repo-empty">暂无挂载仓库</span>
          )}
        </div>
      </Link>
      <footer className="wb-card-foot">
        <span className="wb-card-foot-meta">
          <span>{formatTime(item.updated_at || item.created_at)}</span>
          <span className="wb-foot-dot" />
          <strong>{mountedRepos.length} 个仓库</strong>
        </span>
        <Link
          className="wb-chat-quick"
          to="/chat"
          state={buildChatHandoffState({
            prefillMentions: [{ type: "workspace", id: item.id, label: item.slug }],
          })}
          title={"在对话中引用 " + item.slug}
        >
          <Sparkles size={11} />
          <span>对话</span>
        </Link>
      </footer>
    </article>
  );
}

function WorkspaceListRow({
  item,
  effectiveKind,
  requirementKey,
  requirementTitle,
  releaseLabel,
  mountedRepos,
}: {
  item: WorkspaceDefinition;
  effectiveKind: "local" | "virtual";
  requirementKey?: string;
  requirementTitle?: string;
  releaseLabel?: string;
  mountedRepos: string[];
}) {
  const linked = Boolean(item.requirement_id);
  const displayTitle = workspaceDisplayTitle(item, requirementTitle);
  const secondarySlug = workspaceSecondarySlug(item, requirementTitle);
  const shownRepos = mountedRepos.slice(0, 2);
  const extraRepos = mountedRepos.length - shownRepos.length;
  return (
    <div className="wb-table-row">
      <Link to={"/workspaces/" + item.id} className="wb-table-primary">
        <strong title={displayTitle}>{displayTitle}</strong>
        {secondarySlug ? (
          <code className="wb-slug-code" title={secondarySlug}>
            {secondarySlug}
          </code>
        ) : (
          <span className="wb-empty-desc">未添加说明</span>
        )}
      </Link>
      <div className="wb-table-req">
        {linked ? (
          <>
            <span
              className="wb-req-pill"
              title={[requirementKey, requirementTitle].filter(Boolean).join(" · ")}
            >
              已关联 · {requirementKey || "需求"}
            </span>
            {releaseLabel ? (
              <span className="wb-release-pill">
                <Calendar size={11} />
                {releaseLabel}
              </span>
            ) : null}
          </>
        ) : (
          <span className="wb-empty-desc">—</span>
        )}
      </div>
      <div className="wb-table-repos" title={mountedRepos.join(", ") || "暂无挂载仓库"}>
        {shownRepos.length ? (
          <>
            {shownRepos.map((alias) => (
              <span className="wb-repo-pill" key={alias}>
                <FolderGit2 size={11} />
                <span>{alias}</span>
              </span>
            ))}
            {extraRepos > 0 ? <span className="wb-repo-more">+{extraRepos}</span> : null}
          </>
        ) : (
          <span className="wb-empty-desc">0 个仓库</span>
        )}
      </div>
      <div className="wb-table-kind">
        <span
          className={"workspace-kind-badge " + (effectiveKind === "virtual" ? "virtual" : "local")}
        >
          {effectiveKind === "virtual" ? "虚拟" : "本地"}
        </span>
      </div>
      <span className="wb-table-time">{formatTime(item.updated_at || item.created_at)}</span>
      <div className="wb-table-actions">
        <Link
          className="wb-chat-quick"
          to="/chat"
          state={buildChatHandoffState({
            prefillMentions: [{ type: "workspace", id: item.id, label: item.slug }],
          })}
          title={"在对话中引用 " + item.slug}
        >
          <Sparkles size={11} />
          <span>对话</span>
        </Link>
        <Link
          className="wb-table-enter"
          to={"/workspaces/" + item.id}
          aria-label={"打开 " + displayTitle}
        >
          <ArrowRight size={14} />
        </Link>
      </div>
    </div>
  );
}
