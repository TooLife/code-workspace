import {
  ChevronDown,
  Download,
  FolderGit2,
  FolderKanban,
  Search as SearchIcon,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { ApiClientError } from "../../api/client.ts";
import { useRepositoryGroups } from "../../api/hooks.ts";
import { useCloneRepository, useRepositoryPath } from "../../api/local.ts";
import type { Repository, RepositoryGroup } from "../../api/types.ts";
import { RegisterRepositoryButton } from "../repositories/RegisterRepositoryDialog.tsx";

export type WorkspaceRepoDraft = {
  repositoryId: string;
  branch: string;
  fromRef: string;
  mode: "worktree" | "checkout";
  subpath: string;
  branchAction?: "existing" | "create";
};

export function workspaceSlugFrom(key: string, used: string[] = []) {
  const base =
    "requirement-" +
    (key
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[^a-z0-9]+/, "")
      .replace(/\.{2,}/g, "-")
      .replace(/^requirements?-/, "")
      .slice(0, 64) || "workspace");
  const taken = new Set(used);
  if (!taken.has(base)) return base;
  let index = 2;
  while (taken.has(`${base}-${index}`) && index < 100) index += 1;
  return `${base}-${index}`;
}

export function workspaceDefaultsFrom(
  requirement: { key: string; title: string },
  used: string[] = [],
) {
  return {
    slug: workspaceSlugFrom(requirement.key, used),
    description: requirement.title,
  };
}

export function WorkspaceEditorHeader({
  title,
  modeLabel,
  modeTone,
  context,
  onClose,
  pending = false,
}: {
  title: string;
  modeLabel: string;
  modeTone: "local" | "virtual";
  context?: ReactNode;
  onClose?: () => void;
  pending?: boolean;
}) {
  return (
    <header className="we-header we-agent-header">
      <div className="we-header-left">
        <div className="we-header-title-row">
          <span className="we-header-icon">
            <FolderGit2 size={15} />
          </span>
          <h2>{title}</h2>
          <span className={"we-mode-badge " + modeTone}>{modeLabel}</span>
        </div>
        {context ? <div className="we-header-context">{context}</div> : null}
      </div>
      {onClose ? (
        <button
          type="button"
          className="we-header-close"
          aria-label="关闭弹窗"
          title="关闭弹窗"
          disabled={pending}
          onClick={onClose}
        >
          <X size={15} />
        </button>
      ) : null}
    </header>
  );
}

export function WorkspaceFooterStatus({
  count,
  missingCount,
  allowEmpty = false,
  note,
}: {
  count: number;
  missingCount: number;
  allowEmpty?: boolean;
  note?: string;
}) {
  if (note) {
    return <small className="we-footer-note">{note}</small>;
  }
  if (count === 0) {
    return (
      <small className="we-footer-note">
        {allowEmpty
          ? "尚未选择仓库，可直接保存基础信息或从左侧勾选"
          : "请先从左侧选择至少 1 个仓库"}
      </small>
    );
  }
  if (missingCount > 0) {
    return (
      <small className="we-footer-status is-warn">
        已选 {count} 仓 · 还有 {missingCount} 个待填分支
      </small>
    );
  }
  return <small className="we-footer-status is-ready">已选 {count} 仓 · 全部分支就绪</small>;
}

export function WorkspaceSelectedReposTable({
  drafts,
  repositories,
  originalModes = {},
  activeId,
  batchBranch,
  onBatchBranchChange,
  onApplyBatchBranch,
  pending,
  isLocal,
  isEdit = false,
  showBranchAction = false,
  showLocalClone = false,
  allowCheckoutEmptyBranch = false,
  isDraftIncomplete,
  onActive,
  onChangeDraft,
  onRemove,
  onClearAll,
}: {
  drafts: WorkspaceRepoDraft[];
  repositories: Repository[];
  originalModes?: Record<string, string>;
  activeId: string;
  batchBranch: string;
  onBatchBranchChange: (value: string) => void;
  onApplyBatchBranch: () => void;
  pending: boolean;
  isLocal: boolean;
  isEdit?: boolean;
  showBranchAction?: boolean;
  showLocalClone?: boolean;
  allowCheckoutEmptyBranch?: boolean;
  isDraftIncomplete?: (draft: WorkspaceRepoDraft) => boolean;
  onActive: (id: string) => void;
  onChangeDraft: (repositoryId: string, changes: Partial<WorkspaceRepoDraft>) => void;
  onRemove: (repositoryId: string) => void;
  onClearAll: () => void;
}) {
  const [expandedId, setExpandedId] = useState("");
  const repoById = new Map(repositories.map((item) => [item.id, item]));
  const checkIncomplete =
    isDraftIncomplete ??
    ((draft: WorkspaceRepoDraft) => draft.mode === "worktree" && !draft.branch.trim());
  const missingCount = drafts.filter(checkIncomplete).length;

  return (
    <section className="we-config we-selected-panel" aria-label="已选择的仓库">
      <div className="we-table-toolbar">
        <div className="we-table-toolbar-left">
          <span className="we-selected-count">
            已选 <small>{drafts.length}</small>
          </span>
          {drafts.length > 0 ? (
            missingCount > 0 ? (
              <span className="we-status-pill is-warn">{missingCount} 个待填分支</span>
            ) : (
              <span className="we-status-pill is-ready">分支已就绪</span>
            )
          ) : null}
        </div>
        {drafts.length > 0 ? (
          <div className="we-table-toolbar-right">
            <div className="we-batch-fill">
              <input
                type="text"
                aria-label="批量目标分支"
                placeholder="批量分支，如 feat/d-016"
                value={batchBranch}
                disabled={pending}
                onChange={(event) => onBatchBranchChange(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    if (batchBranch.trim()) onApplyBatchBranch();
                  }
                }}
              />
              <button
                type="button"
                disabled={pending || !batchBranch.trim()}
                onClick={onApplyBatchBranch}
              >
                应用全部
              </button>
            </div>
            <button type="button" className="we-clear-btn" disabled={pending} onClick={onClearAll}>
              清空
            </button>
          </div>
        ) : null}
      </div>

      {drafts.length === 0 ? (
        <div className="we-empty">
          <span className="we-empty-icon">
            <FolderGit2 size={18} />
          </span>
          <h3>尚未选择仓库</h3>
          <p>勾选左侧仓库或点击模块模板一键选入，即可在此直接填写目标分支。</p>
        </div>
      ) : (
        <div className="we-table-shell">
          <div className="we-table-head" aria-hidden="true">
            <span>仓库</span>
            <span>目标分支</span>
            <span className="we-table-head-actions">操作</span>
          </div>
          <div className="we-table-rows">
            {drafts.map((draft) => {
              const repo = repoById.get(draft.repositoryId);
              const alias = repo?.alias || draft.repositoryId;
              const incomplete = checkIncomplete(draft);
              const expanded = expandedId === draft.repositoryId;
              const modeChanged =
                Boolean(originalModes[draft.repositoryId]) &&
                originalModes[draft.repositoryId] !== draft.mode;
              const showFromBadge =
                (showBranchAction && draft.branchAction === "create") ||
                (!isEdit && isLocal && Boolean(draft.fromRef.trim()));
              const hasCustomAdvanced =
                draft.mode === "checkout" ||
                Boolean(draft.subpath.trim()) ||
                (showBranchAction && draft.branchAction === "create") ||
                (isLocal &&
                  Boolean(draft.fromRef.trim()) &&
                  draft.fromRef.trim() !== (repo?.commit_compare_branch || ""));
              const branchRequired =
                isEdit || !allowCheckoutEmptyBranch || draft.mode === "worktree";
              const branchPlaceholder =
                allowCheckoutEmptyBranch && draft.mode === "checkout"
                  ? draft.fromRef.trim()
                    ? `留空沿用 ${draft.fromRef.trim()}`
                    : "留空沿用 From Branch"
                  : draft.branchAction === "create"
                    ? "输入新分支名称"
                    : "例如 feat/order-detail";

              return (
                <div
                  key={draft.repositoryId}
                  className={
                    "we-table-row" +
                    (activeId === draft.repositoryId ? " is-active" : "") +
                    (incomplete ? " is-incomplete" : "") +
                    (expanded ? " is-expanded" : "")
                  }
                >
                  <div className="we-table-row-main">
                    <div className="we-row-repo" onClick={() => onActive(draft.repositoryId)}>
                      <strong title={alias}>{alias}</strong>
                      <div className="we-row-tags">
                        <span className={"we-row-tag mode " + draft.mode}>
                          {draft.mode === "worktree" ? "Worktree" : "Checkout"}
                          {modeChanged ? <small className="we-row-tag-change">转换</small> : null}
                        </span>
                        {showFromBadge ? (
                          <span className="we-row-tag mono">
                            From: {draft.fromRef.trim() || "待填"}
                          </span>
                        ) : null}
                        {draft.subpath.trim() ? (
                          <span className="we-row-tag mono" title={draft.subpath.trim()}>
                            {draft.subpath.trim()}
                          </span>
                        ) : null}
                      </div>
                    </div>
                    <div className="we-row-branch">
                      <input
                        type="text"
                        aria-label={drafts.length === 1 ? "目标分支" : `目标分支 ${alias}`}
                        className={"we-row-branch-input" + (incomplete ? " is-missing" : "")}
                        value={draft.branch}
                        disabled={pending}
                        required={branchRequired}
                        placeholder={branchPlaceholder}
                        onFocus={() => onActive(draft.repositoryId)}
                        onChange={(event) =>
                          onChangeDraft(draft.repositoryId, { branch: event.target.value })
                        }
                      />
                    </div>
                    <div className="we-row-actions">
                      <button
                        type="button"
                        className={
                          "we-row-icon-btn" +
                          (expanded ? " is-open" : "") +
                          (hasCustomAdvanced ? " has-custom" : "")
                        }
                        aria-label={`高级配置 ${alias}`}
                        aria-expanded={expanded}
                        title="挂载方式与高级配置"
                        disabled={pending}
                        onClick={() => {
                          onActive(draft.repositoryId);
                          setExpandedId((current) =>
                            current === draft.repositoryId ? "" : draft.repositoryId,
                          );
                        }}
                      >
                        <SlidersHorizontal size={13} />
                      </button>
                      <button
                        type="button"
                        className="we-row-icon-btn is-danger"
                        aria-label={`移除 ${alias}`}
                        title={`移除 ${alias}`}
                        disabled={pending}
                        onClick={() => {
                          if (expandedId === draft.repositoryId) setExpandedId("");
                          onRemove(draft.repositoryId);
                        }}
                      >
                        <X size={13} />
                      </button>
                    </div>
                  </div>
                  {expanded ? (
                    <div className="we-row-drawer">
                      <fieldset disabled={pending} className="we-drawer-grid">
                        <label className="we-drawer-field">
                          <span>挂载方式</span>
                          <div className="we-select-wrap">
                            <select
                              aria-label="挂载方式"
                              value={draft.mode}
                              onChange={(event) =>
                                onChangeDraft(draft.repositoryId, {
                                  mode: event.target.value === "checkout" ? "checkout" : "worktree",
                                })
                              }
                            >
                              <option value="worktree">Worktree · 共享 Git 对象</option>
                              <option value="checkout">Checkout · 独立仓库副本</option>
                            </select>
                            <ChevronDown size={13} className="we-select-chevron" />
                          </div>
                        </label>
                        {showBranchAction ? (
                          <label className="we-drawer-field">
                            <span>分支操作</span>
                            <div className="we-select-wrap">
                              <select
                                aria-label="分支操作"
                                value={draft.branchAction || "existing"}
                                onChange={(event) =>
                                  onChangeDraft(draft.repositoryId, {
                                    branchAction:
                                      event.target.value === "create" ? "create" : "existing",
                                  })
                                }
                              >
                                <option value="existing">使用已有分支</option>
                                <option value="create">创建新分支</option>
                              </select>
                              <ChevronDown size={13} className="we-select-chevron" />
                            </div>
                          </label>
                        ) : null}
                        {isLocal ||
                        (showBranchAction &&
                          (draft.branchAction === "create" || Boolean(draft.fromRef))) ? (
                          <label className="we-drawer-field">
                            <span>
                              From Branch{" "}
                              {showBranchAction && draft.branchAction === "create" ? (
                                <span className="we-required">必填</span>
                              ) : null}
                            </span>
                            <input
                              type="text"
                              aria-label="From Branch"
                              value={draft.fromRef}
                              placeholder="例如 origin/main"
                              onChange={(event) =>
                                onChangeDraft(draft.repositoryId, { fromRef: event.target.value })
                              }
                            />
                          </label>
                        ) : null}
                        {isLocal || isEdit ? (
                          <label className="we-drawer-field">
                            <span>Subpath</span>
                            <input
                              type="text"
                              aria-label="Subpath"
                              value={draft.subpath}
                              placeholder="可选，相对目录"
                              onChange={(event) =>
                                onChangeDraft(draft.repositoryId, { subpath: event.target.value })
                              }
                            />
                          </label>
                        ) : null}
                      </fieldset>
                      {showLocalClone && repo ? (
                        <RepositoryLocalSourceBar repository={repo} disabled={pending} />
                      ) : !isLocal && !isEdit ? (
                        <p className="we-drawer-note">仅记录挂载方式，不创建本地目录或切换分支。</p>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}

function RepositoryLocalSourceBar({
  repository,
  disabled,
}: {
  repository: Repository;
  disabled: boolean;
}) {
  const localPath = useRepositoryPath(repository.id, true);
  const clone = useCloneRepository();
  const pathText =
    localPath.data?.path ||
    (repository.remote_url ? "创建时自动从远程拉取到当前电脑" : "请先到仓库管理中配置本地来源");

  return (
    <div className="we-drawer-source">
      <span
        className="we-drawer-source-path"
        title={localPath.data?.path || repository.remote_url || undefined}
      >
        {pathText}
      </span>
      {repository.remote_url ? (
        <button
          type="button"
          className="we-meta-pill-btn"
          disabled={clone.isPending || disabled}
          onClick={() => clone.mutate(repository.id)}
        >
          <Download size={12} />
          <span>克隆到本机</span>
        </button>
      ) : null}
      {clone.error instanceof ApiClientError ? (
        <p className="we-inline-error" role="alert">
          {clone.error.message}
        </p>
      ) : null}
    </div>
  );
}

export function WorkspaceRepositoryPicker({
  repositories,
  loading,
  selectedIds,
  mountedIds = [],
  activeId,
  busy,
  search,
  onSearch,
  onActive,
  onSelect,
  onSelectMany,
  onDeselectMany,
  headingAction,
}: {
  repositories: Repository[];
  loading: boolean;
  selectedIds: string[];
  mountedIds?: string[];
  activeId: string;
  busy: boolean;
  search: string;
  onSearch: (value: string) => void;
  onActive: (id: string) => void;
  onSelect: (repo: Repository, checked: boolean) => void;
  onSelectMany?: (repos: Repository[]) => void;
  onDeselectMany?: (repositoryIds: string[]) => void;
  headingAction?: ReactNode;
}) {
  const groups = useRepositoryGroups();
  const groupItems = (groups.data?.items ?? []).filter((item) => item.members.length > 0);
  const selected = new Set(selectedIds);
  const mounted = new Set(mountedIds);
  const repoById = new Map(repositories.map((repo) => [repo.id, repo]));
  const filteredRepos = repositories.filter((repo) =>
    repo.alias.toLowerCase().includes(search.toLowerCase()),
  );

  function resolveGroupRepos(group: RepositoryGroup, includeAll = false): Repository[] {
    const primary = group.members.filter((item) => item.is_primary);
    const chosen = includeAll || !primary.length ? group.members : primary;
    return chosen
      .map((member) => repoById.get(member.repository_id))
      .filter((repo): repo is Repository => repo != null);
  }

  function toggleGroupTemplate(group: RepositoryGroup, includeAll = false) {
    const targetRepos = resolveGroupRepos(group, includeAll);
    if (!targetRepos.length) return;
    const allApplied = targetRepos.every((repo) => selected.has(repo.id));
    if (allApplied) {
      const protectedIds = new Set<string>();
      for (const other of groupItems) {
        if (other.id === group.id) continue;
        const otherRepos = resolveGroupRepos(other, false);
        if (otherRepos.length && otherRepos.every((repo) => selected.has(repo.id))) {
          for (const repo of otherRepos) protectedIds.add(repo.id);
        }
      }
      const exclusive = targetRepos.filter((repo) => !protectedIds.has(repo.id));
      const toRemove = exclusive.length ? exclusive : targetRepos;
      if (onDeselectMany) {
        onDeselectMany(toRemove.map((repo) => repo.id));
      } else {
        for (const repo of toRemove) onSelect(repo, false);
      }
      return;
    }
    const toAdd = targetRepos.filter((repo) => !selected.has(repo.id));
    if (!toAdd.length) {
      const firstId = targetRepos[0]?.id;
      if (firstId && selected.has(firstId)) onActive(firstId);
      return;
    }
    if (onSelectMany) {
      onSelectMany(toAdd);
    } else {
      for (const repo of toAdd) onSelect(repo, true);
    }
  }

  return (
    <aside className="we-picker">
      <div className="we-picker-heading">
        <span className="we-picker-title">
          仓库 <small>{repositories.length}</small>
        </span>
        <span className="we-picker-meta">
          {headingAction}
          <RegisterRepositoryButton disabled={busy} />
        </span>
      </div>
      <div className="we-search-wrap">
        <SearchIcon size={13} className="we-search-icon" />
        <input
          className="we-search"
          aria-label="搜索仓库"
          placeholder="筛选仓库名称…"
          value={search}
          onChange={(event) => onSearch(event.target.value)}
        />
      </div>
      {groupItems.length ? (
        <div className="we-template-strip" aria-label="按模块模板快捷选入">
          <span className="we-template-label" title="点击模板快捷选入主要仓库，再次点击可取消">
            <FolderKanban size={11} />
            <span>模板</span>
          </span>
          <div className="we-template-chips">
            {groupItems.map((group) => {
              const targetRepos = resolveGroupRepos(group, false);
              const allApplied =
                targetRepos.length > 0 && targetRepos.every((repo) => selected.has(repo.id));
              return (
                <button
                  type="button"
                  key={group.id}
                  className={"we-template-chip" + (allApplied ? " is-applied" : "")}
                  aria-pressed={allApplied}
                  disabled={busy}
                  title={`${allApplied ? "点击取消选入" : "点击一键选入"} ${group.name}：${targetRepos.map((repo) => repo.alias).join("、")}`}
                  onClick={() => toggleGroupTemplate(group, false)}
                >
                  <span>{group.name}</span>
                  <small>{targetRepos.length}</small>
                  {allApplied ? <X size={10} className="we-template-chip-x" /> : null}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
      <div className="we-repo-list">
        {filteredRepos.map((repo) => {
          const checked = selected.has(repo.id);
          const isMounted = mounted.has(repo.id);
          return (
            <div
              className={
                "we-repo-option" +
                (activeId === repo.id ? " active" : "") +
                (checked ? " is-checked" : "")
              }
              key={repo.id}
            >
              <input
                type="checkbox"
                aria-label={"挂载 " + repo.alias}
                checked={checked}
                disabled={busy}
                onChange={(event) => onSelect(repo, event.target.checked)}
              />
              <button
                type="button"
                className="we-repo-item"
                disabled={busy}
                onClick={() => (checked ? onActive(repo.id) : onSelect(repo, true))}
              >
                <strong title={repo.alias}>{repo.alias}</strong>
                <small className={isMounted ? "is-mounted" : undefined}>
                  {isMounted ? "已挂载" : repo.remote_url ? "远程" : "未配"}
                </small>
              </button>
            </div>
          );
        })}
        {loading ? <p className="we-repo-status-hint">正在加载仓库…</p> : null}
        {!loading && filteredRepos.length === 0 ? (
          <p className="we-repo-status-hint">未找到匹配仓库</p>
        ) : null}
      </div>
    </aside>
  );
}
