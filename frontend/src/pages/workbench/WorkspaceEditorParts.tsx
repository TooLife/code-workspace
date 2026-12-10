import type { ReactNode } from "react";
import type { Repository } from "../../api/types.ts";
import { RegisterRepositoryButton } from "../repositories/RegisterRepositoryDialog.tsx";

export type WorkspacePreviewDraft = {
  repositoryId: string;
  branch: string;
  mode: string;
  fromRef?: string;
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

export function WorkspaceSelectionPreview({
  drafts,
  repositories,
  originalModes = {},
  activeId,
  pending,
  onActive,
  onRemove,
}: {
  drafts: WorkspacePreviewDraft[];
  repositories: Array<{ id: string; alias: string }>;
  originalModes?: Record<string, string>;
  activeId: string;
  pending: boolean;
  onActive: (id: string) => void;
  onRemove: (id: string) => void;
}) {
  return (
    <section className="we-selection-preview" aria-label="已选择的仓库">
      <div className="we-preview-heading">
        <span>
          已选择 <small>{drafts.length}</small>
        </span>
        <small>点击条目继续配置</small>
      </div>
      <div className="we-preview-list">
        {drafts.map((draft) => {
          const repo = repositories.find((item) => item.id === draft.repositoryId);
          return (
            <div
              className={"we-preview-row" + (activeId === draft.repositoryId ? " active" : "")}
              key={draft.repositoryId}
            >
              <button
                className="we-preview-config"
                type="button"
                disabled={pending}
                onClick={() => onActive(draft.repositoryId)}
              >
                <strong>{repo?.alias || draft.repositoryId}</strong>
                <span className="we-preview-branch">
                  <code>{draft.branch || "待填写分支"}</code>
                  {draft.branchAction === "create" || (!draft.branchAction && draft.fromRef) ? (
                    <small>From: {draft.fromRef || "待填写"}</small>
                  ) : null}
                </span>
                <span className={"we-preview-mode " + draft.mode}>
                  {draft.mode === "worktree" ? "Worktree" : "Checkout"}
                  {originalModes[draft.repositoryId] &&
                  originalModes[draft.repositoryId] !== draft.mode ? (
                    <small>转换</small>
                  ) : null}
                </span>
              </button>
              <button
                type="button"
                className="we-preview-remove"
                aria-label={"移除 " + (repo?.alias || draft.repositoryId)}
                disabled={pending}
                onClick={() => onRemove(draft.repositoryId)}
              >
                ×
              </button>
            </div>
          );
        })}
        {drafts.length ? null : <p>尚未选择仓库</p>}
      </div>
    </section>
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
  headingAction?: ReactNode;
}) {
  const selected = new Set(selectedIds);
  const mounted = new Set(mountedIds);
  return (
    <aside className="we-picker">
      <div className="we-picker-heading">
        <span>仓库</span>
        <span className="we-picker-meta">
          {headingAction}
          <RegisterRepositoryButton disabled={busy} />
        </span>
      </div>
      <input
        className="we-search"
        aria-label="搜索仓库"
        placeholder="搜索仓库名称"
        value={search}
        onChange={(event) => onSearch(event.target.value)}
      />
      <div className="we-repo-list">
        {repositories
          .filter((repo) => repo.alias.toLowerCase().includes(search.toLowerCase()))
          .map((repo) => {
            const checked = selected.has(repo.id);
            const isMounted = mounted.has(repo.id);
            return (
              <div
                className={"we-repo-option" + (activeId === repo.id ? " active" : "")}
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
                  disabled={busy}
                  onClick={() => (checked ? onActive(repo.id) : onSelect(repo, true))}
                >
                  <strong>{repo.alias}</strong>
                  <small>
                    {isMounted ? "已挂载" : repo.remote_url ? "可从远程拉取" : "未配置本地来源"}
                  </small>
                </button>
              </div>
            );
          })}
        {loading ? <p>正在加载仓库…</p> : null}
      </div>
    </aside>
  );
}
