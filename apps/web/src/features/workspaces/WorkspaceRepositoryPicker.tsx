import { type ReactNode } from "react";
import { type RepoRef, type Repository } from "../../shared/types.ts";
import { NewRepositoryDialog } from "../repositories/NewRepositoryDialog.tsx";
export type WorkspaceSelectionDraft = {
  repositoryId: string;
  branch: string;
  mode: string;
  fromRef: string;
  branchAction?: "existing" | "create";
};

export function WorkspaceRepositoryPicker({
  repositories,
  loading,
  drafts,
  mountedRepositories = [],
  activeId,
  busy,
  search,
  setSearch,
  setActiveId,
  select,
  headingAction,
}: {
  repositories: Repository[];
  loading: boolean;
  drafts: WorkspaceSelectionDraft[];
  mountedRepositories?: RepoRef[];
  activeId: string;
  busy: boolean;
  search: string;
  setSearch: (value: string) => void;
  setActiveId: (value: string) => void;
  select: (repo: Repository, checked: boolean) => void;
  headingAction?: ReactNode;
}) {
  const repos = { data: repositories, isLoading: loading };
  return (
    <aside className="we-picker">
      <div className="we-picker-heading">
        <span>仓库</span>
        <span className="we-picker-meta">
          {headingAction}
          <NewRepositoryDialog
            embedded
            trigger={
              <button type="button" className="we-recognize-toggle" disabled={busy}>
                新增
              </button>
            }
          />
        </span>
      </div>
      <input
        className="we-search"
        aria-label="搜索仓库"
        placeholder="搜索仓库名称"
        value={search}
        onChange={(event) => setSearch(event.target.value)}
      />
      <div className="we-repo-list">
        {repos.data
          ?.filter((repo) => repo.alias.toLowerCase().includes(search.toLowerCase()))
          .map((repo) => {
            const checked = drafts.some((draft) => draft.repositoryId === repo.id);
            const current = mountedRepositories.find((item) => item.repositoryId === repo.id);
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
                  onChange={(event) => select(repo, event.target.checked)}
                />
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => (checked ? setActiveId(repo.id) : select(repo, true))}
                >
                  <strong>{repo.alias}</strong>
                  <small>
                    {current
                      ? "已挂载"
                      : repo.path
                        ? "可添加"
                        : repo.remoteUrl
                          ? "可从远程拉取"
                          : "未配置本地来源"}
                  </small>
                </button>
              </div>
            );
          })}
        {repos.isLoading && <p>正在加载仓库…</p>}
      </div>
    </aside>
  );
}

export function WorkspaceSelectionPreview({
  drafts,
  repositories,
  mountedRepositories = [],
  activeId,
  busy,
  setActiveId,
  onRemove,
}: {
  drafts: WorkspaceSelectionDraft[];
  repositories: Repository[];
  mountedRepositories?: RepoRef[];
  activeId: string;
  busy: boolean;
  setActiveId: (value: string) => void;
  onRemove: (id: string) => void;
}) {
  const repos = { data: repositories };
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
          const repo = repos.data?.find((item) => item.id === draft.repositoryId);
          const original = mountedRepositories.find(
            (item) => item.repositoryId === draft.repositoryId,
          );
          return (
            <div
              className={"we-preview-row" + (activeId === draft.repositoryId ? " active" : "")}
              key={draft.repositoryId}
            >
              <button
                className="we-preview-config"
                type="button"
                disabled={busy}
                onClick={() => setActiveId(draft.repositoryId)}
              >
                <strong>{repo?.alias || draft.repositoryId}</strong>
                <span className="we-preview-branch">
                  <code>{draft.branch || "待填写分支"}</code>
                  {draft.branchAction === "create" && (
                    <small>From: {draft.fromRef || "待填写"}</small>
                  )}
                </span>
                <span className={"we-preview-mode " + draft.mode}>
                  {draft.mode === "worktree" ? "Worktree" : "Checkout"}
                  {original && original.fromMode !== draft.mode && <small>转换</small>}
                </span>
              </button>
              <button
                type="button"
                className="we-preview-remove"
                aria-label={"移除 " + (repo?.alias || draft.repositoryId)}
                disabled={busy}
                onClick={() => onRemove(draft.repositoryId)}
              >
                ×
              </button>
            </div>
          );
        })}
        {!drafts.length && <p>尚未选择仓库</p>}
      </div>
    </section>
  );
}
