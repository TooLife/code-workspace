import { Search as SearchIcon, Star, X } from "lucide-react";
import { useMemo, useState } from "react";
import type { Repository, RepositoryGroup } from "../../api/types.ts";
import { ModalPortal } from "../../components/Ui.tsx";

type DraftMember = {
  repository_id: string;
  is_primary: boolean;
};

export function RepositoryGroupDialog({
  group,
  repositories,
  pending,
  error,
  onClose,
  onSubmit,
}: {
  group?: RepositoryGroup | null;
  repositories: Repository[];
  pending: boolean;
  error?: string;
  onClose: () => void;
  onSubmit: (body: {
    name: string;
    description: string;
    members: Array<{ repository_id: string; is_primary: boolean; sort_order: number }>;
  }) => void;
}) {
  const [name, setName] = useState(group?.name || "");
  const [description, setDescription] = useState(group?.description || "");
  const [search, setSearch] = useState("");
  const [members, setMembers] = useState<DraftMember[]>(() =>
    (group?.members ?? []).map((item) => ({
      repository_id: item.repository_id,
      is_primary: item.is_primary,
    })),
  );

  const memberMap = useMemo(
    () => new Map(members.map((item) => [item.repository_id, item])),
    [members],
  );
  const repoById = useMemo(
    () => new Map(repositories.map((repo) => [repo.id, repo])),
    [repositories],
  );
  const keyword = search.trim().toLowerCase();
  const filteredRepos = useMemo(
    () =>
      repositories.filter((repo) =>
        keyword ? `${repo.alias} ${repo.remote_url || ""}`.toLowerCase().includes(keyword) : true,
      ),
    [repositories, keyword],
  );

  function toggleRepository(repoId: string, checked: boolean) {
    if (!checked) {
      setMembers((current) => current.filter((item) => item.repository_id !== repoId));
      return;
    }
    setMembers((current) =>
      current.some((item) => item.repository_id === repoId)
        ? current
        : [...current, { repository_id: repoId, is_primary: true }],
    );
  }

  function togglePrimary(repoId: string) {
    setMembers((current) =>
      current.map((item) =>
        item.repository_id === repoId ? { ...item, is_primary: !item.is_primary } : item,
      ),
    );
  }

  const orderedMembers = useMemo(() => {
    return [...members].sort((left, right) => {
      if (left.is_primary !== right.is_primary) return left.is_primary ? -1 : 1;
      const leftAlias = repoById.get(left.repository_id)?.alias || left.repository_id;
      const rightAlias = repoById.get(right.repository_id)?.alias || right.repository_id;
      return leftAlias.localeCompare(rightAlias);
    });
  }, [members, repoById]);

  return (
    <ModalPortal>
      <div className="dialog-overlay" onClick={() => !pending && onClose()} />
      <div
        className="dialog-content repo-group-dialog"
        role="dialog"
        aria-label={group ? "编辑仓库分组" : "新建仓库分组"}
      >
        <div className="repo-group-dialog-head">
          <div>
            <h2>{group ? "编辑业务模块分组" : "新建业务模块分组"}</h2>
            <p>
              按业务领域组合关联仓库并标记主要仓库，创建 Workspace 或 AI
              对话编排时可直接按模板一键带出。
            </p>
          </div>
          <button
            type="button"
            className="repo-group-dialog-close"
            aria-label="关闭弹窗"
            disabled={pending}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>

        <form
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit({
              name: name.trim(),
              description: description.trim(),
              members: orderedMembers.map((item, index) => ({
                repository_id: item.repository_id,
                is_primary: item.is_primary,
                sort_order: index,
              })),
            });
          }}
        >
          <div className="repo-group-dialog-fields">
            <label>
              分组名称
              <input
                aria-label="分组名称"
                value={name}
                required
                maxLength={120}
                placeholder="例如：ERP价格模块、ERP基础数据"
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            <label>
              模块说明
              <input
                aria-label="模块说明"
                value={description}
                maxLength={500}
                placeholder="简要说明该模块覆盖的业务边界或核心服务（选填）"
                onChange={(event) => setDescription(event.target.value)}
              />
            </label>
          </div>

          <div className="repo-group-picker-grid">
            <div className="repo-group-picker-col">
              <div className="repo-group-picker-head">
                <span>全部仓库</span>
                <small>{repositories.length}</small>
              </div>
              <div className="repo-group-search-box">
                <SearchIcon size={13} />
                <input
                  aria-label="筛选候选仓库"
                  placeholder="搜索仓库别名…"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
              </div>
              <div className="repo-group-candidate-list">
                {filteredRepos.length ? (
                  filteredRepos.map((repo) => {
                    const checked = memberMap.has(repo.id);
                    return (
                      <label
                        key={repo.id}
                        className={"repo-group-candidate" + (checked ? " is-selected" : "")}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={pending}
                          onChange={(event) => toggleRepository(repo.id, event.target.checked)}
                        />
                        <span className="repo-group-candidate-body">
                          <strong>{repo.alias}</strong>
                          <code>{repo.commit_compare_branch || "production"}</code>
                        </span>
                      </label>
                    );
                  })
                ) : (
                  <p className="repo-group-empty-hint">没有匹配的仓库</p>
                )}
              </div>
            </div>

            <div className="repo-group-picker-col">
              <div className="repo-group-picker-head">
                <span>已选模板仓库</span>
                <small>
                  主要 {members.filter((m) => m.is_primary).length} / 共 {members.length}
                </small>
              </div>
              <p className="repo-group-role-hint">
                点击「主要 / 辅助」切换角色；模板一键选入默认带出主要仓库。
              </p>
              <div className="repo-group-selected-list">
                {orderedMembers.length ? (
                  orderedMembers.map((member) => {
                    const repo = repoById.get(member.repository_id);
                    const alias = repo?.alias || member.repository_id;
                    return (
                      <div className="repo-group-selected-row" key={member.repository_id}>
                        <span className="repo-group-selected-alias" title={alias}>
                          {alias}
                        </span>
                        <div className="repo-group-selected-actions">
                          <button
                            type="button"
                            className={
                              "repo-role-toggle" + (member.is_primary ? " is-primary" : "")
                            }
                            aria-pressed={member.is_primary}
                            disabled={pending}
                            onClick={() => togglePrimary(member.repository_id)}
                          >
                            <Star size={11} />
                            {member.is_primary ? "主要仓库" : "辅助仓库"}
                          </button>
                          <button
                            type="button"
                            className="repo-role-remove"
                            aria-label={"从分组移除 " + alias}
                            disabled={pending}
                            onClick={() => toggleRepository(member.repository_id, false)}
                          >
                            <X size={13} />
                          </button>
                        </div>
                      </div>
                    );
                  })
                ) : (
                  <p className="repo-group-empty-hint">从左侧勾选需要纳入此模块模板的仓库</p>
                )}
              </div>
            </div>
          </div>

          {error ? <p role="alert">{error}</p> : null}
          <div className="dialog-actions">
            <button type="button" disabled={pending} onClick={onClose}>
              取消
            </button>
            <button type="submit" className="primary" disabled={pending || !name.trim()}>
              {pending ? "保存中…" : group ? "保存分组" : "创建分组"}
            </button>
          </div>
        </form>
      </div>
    </ModalPortal>
  );
}
