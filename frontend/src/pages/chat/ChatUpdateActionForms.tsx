import { AlertTriangle } from "lucide-react";
import type { Dispatch, SetStateAction } from "react";
import type { ChatActionCard } from "../../api/chat.ts";
import type { Repository } from "../../api/types.ts";

export type ActionDiffItem = {
  field: string;
  label: string;
  before?: string;
  after?: string;
};

export type EditableRepoEntry = {
  repository_id: string;
  alias?: string;
  branch: string;
  from_ref?: string;
  mode: "worktree" | "checkout";
  subpath?: string;
  branch_action?: "existing" | "create";
};

type ReleaseRenameChange = {
  release_date?: string | null;
  from_name?: string | null;
  to_name?: string | null;
};

type ReleaseRequirementItem = {
  id: string;
  key: string;
  title: string;
};

type UpdateFormsProps = {
  intent: ChatActionCard["intent"];
  payload: Record<string, unknown>;
  preview: Record<string, unknown>;
  setPayload: Dispatch<SetStateAction<Record<string, unknown>>>;
  setPreview: Dispatch<SetStateAction<Record<string, unknown>>>;
  editable: boolean;
  busy: boolean;
  allRepos: Repository[];
  repoEntries: EditableRepoEntry[];
  addRepoEntry: (repositoryId: string) => void;
  updateRepoEntry: (index: number, patch: Partial<EditableRepoEntry>) => void;
  removeRepoEntry: (index: number) => void;
  previewLoading: boolean;
  previewError: string;
  refreshReleasePlanPreview: (nextDate: string) => Promise<void>;
};

function ActionDiffSummary({ changes }: { changes: ActionDiffItem[] }) {
  if (!changes.length) return null;
  return (
    <div className="chat-card-diff-box" role="region" aria-label="本次变更对比">
      <strong>变更项（{changes.length}）</strong>
      <ul className="chat-card-diff-list">
        {changes.map((item, idx) => (
          <li key={`${item.field}-${idx}`}>
            <span className="chat-card-diff-label">{item.label}</span>
            <span className="chat-card-diff-values">
              <span className="chat-card-diff-before">{item.before || "空"}</span>
              <span className="chat-card-diff-arrow">→</span>
              <span className="chat-card-diff-after">{item.after || "空"}</span>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ChatUpdateActionForms({
  intent,
  payload,
  preview,
  setPayload,
  setPreview,
  editable,
  busy,
  allRepos,
  repoEntries,
  addRepoEntry,
  updateRepoEntry,
  removeRepoEntry,
  previewLoading,
  previewError,
  refreshReleasePlanPreview,
}: UpdateFormsProps) {
  const diffChanges: ActionDiffItem[] = Array.isArray(preview.changes)
    ? (preview.changes as ActionDiffItem[])
    : [];

  if (intent === "update_requirement") {
    const keyEditable = preview.key_editable === true;
    const existingCount =
      typeof preview.existing_acceptance_count === "number" ? preview.existing_acceptance_count : 0;
    return (
      <div className="chat-card-form">
        <ActionDiffSummary changes={diffChanges} />
        <div className="chat-card-grid">
          <label>
            需求编号{keyEditable ? "（临时号可补录）" : "（正式号不可改）"}
            <input
              value={String(payload.key || preview.requirement_key || "")}
              disabled={!editable || busy || !keyEditable}
              onChange={(event) => setPayload((c) => ({ ...c, key: event.target.value }))}
            />
          </label>
          <label>
            需求标题
            <input
              value={String(payload.title || "")}
              disabled={!editable || busy}
              onChange={(event) => setPayload((c) => ({ ...c, title: event.target.value }))}
            />
          </label>
        </div>
        <label>
          需求内容（Markdown）
          <textarea
            rows={3}
            value={String(payload.content_md ?? "")}
            disabled={!editable || busy}
            onChange={(event) => setPayload((c) => ({ ...c, content_md: event.target.value }))}
          />
        </label>
        <label>
          追加验收项（每行一条{existingCount > 0 ? `，保留已有 ${existingCount} 项` : ""}）
          <textarea
            rows={2}
            value={
              Array.isArray(payload.add_acceptance_items)
                ? (payload.add_acceptance_items as string[]).join("\n")
                : ""
            }
            disabled={!editable || busy}
            onChange={(event) =>
              setPayload((c) => ({
                ...c,
                add_acceptance_items: event.target.value.split("\n"),
              }))
            }
          />
        </label>
      </div>
    );
  }

  if (intent === "update_workspace") {
    const mountedHere = Boolean(preview.mounted_here);
    const removedAliases = Array.isArray(preview.removed_repo_aliases)
      ? (preview.removed_repo_aliases as string[])
      : [];
    return (
      <div className="chat-card-form">
        <ActionDiffSummary changes={diffChanges} />
        <div className="chat-card-grid">
          <label>
            Workspace 名称
            <input
              value={String(payload.slug || "")}
              disabled={!editable || busy}
              onChange={(event) => setPayload((c) => ({ ...c, slug: event.target.value }))}
            />
          </label>
          <label>
            说明
            <input
              value={String(payload.description ?? "")}
              disabled={!editable || busy}
              onChange={(event) => setPayload((c) => ({ ...c, description: event.target.value }))}
            />
          </label>
        </div>
        {preview.requirement_key ? (
          <p className="chat-card-meta">
            关联需求：<strong>{String(preview.requirement_key)}</strong>{" "}
            {String(preview.requirement_title || "")}
          </p>
        ) : null}
        {mountedHere ? (
          <>
            <p className="chat-card-meta">
              本机目录：<code>{String(preview.local_path || "")}</code>
            </p>
            <div className="chat-card-checks">
              <label>
                <input
                  type="checkbox"
                  checked={payload.sync_local !== false}
                  disabled={!editable || busy}
                  onChange={(event) =>
                    setPayload((c) => ({ ...c, sync_local: event.target.checked }))
                  }
                />
                保存后同步到本机（切换分支 / 同步挂载）
              </label>
            </div>
            {preview.slug_changed_while_mounted ||
            (payload.original_slug && payload.slug !== payload.original_slug) ? (
              <p className="chat-card-meta">
                说明：重命名仅更新共享定义与 `.code-workspace` 名称元数据，不会重命名本机磁盘目录。
              </p>
            ) : null}
          </>
        ) : (
          <p className="chat-card-meta">当前电脑未挂载本机副本，确认后仅更新共享定义。</p>
        )}
        {removedAliases.length > 0 ? (
          <div className="chat-card-warning-box" role="note">
            <div className="chat-card-warning-head">
              <AlertTriangle size={14} />
              <strong>将移除挂载配置：{removedAliases.join("、")}</strong>
            </div>
            <span>仅从 Workspace 移除挂载，本机已有仓库目录与代码会安全保留。</span>
          </div>
        ) : null}
        <div className="chat-card-repos">
          <div className="chat-card-repos-head">
            <span>挂载仓库（{repoEntries.length}）</span>
            {editable && allRepos.length > 0 ? (
              <select
                aria-label="添加仓库到工作区"
                value=""
                disabled={busy}
                onChange={(event) => {
                  if (event.target.value) addRepoEntry(event.target.value);
                }}
              >
                <option value="">+ 添加已登记仓库</option>
                {allRepos
                  .filter((r) => !repoEntries.some((entry) => entry.repository_id === r.id))
                  .map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.alias}
                    </option>
                  ))}
              </select>
            ) : null}
          </div>
          {repoEntries.length > 0 ? (
            <ul>
              {repoEntries.map((entry, idx) => (
                <li
                  key={`${entry.repository_id}-${idx}`}
                  className={editable ? "is-workspace-edit" : "is-workspace-edit is-readonly"}
                >
                  <strong>
                    {entry.alias ||
                      allRepos.find((r) => r.id === entry.repository_id)?.alias ||
                      entry.repository_id}
                  </strong>
                  <input
                    className="is-mono"
                    aria-label="目标分支"
                    placeholder="分支名"
                    value={entry.branch}
                    disabled={!editable || busy}
                    onChange={(event) => updateRepoEntry(idx, { branch: event.target.value })}
                  />
                  <select
                    aria-label="分支动作"
                    value={entry.branch_action === "create" ? "create" : "existing"}
                    disabled={!editable || busy}
                    onChange={(event) =>
                      updateRepoEntry(idx, {
                        branch_action: event.target.value === "create" ? "create" : "existing",
                      })
                    }
                  >
                    <option value="existing">已有分支</option>
                    <option value="create">新建分支</option>
                  </select>
                  <select
                    aria-label="挂载方式"
                    value={entry.mode}
                    disabled={!editable || busy}
                    onChange={(event) =>
                      updateRepoEntry(idx, {
                        mode: event.target.value === "checkout" ? "checkout" : "worktree",
                      })
                    }
                  >
                    <option value="worktree">Worktree</option>
                    <option value="checkout">Checkout</option>
                  </select>
                  {editable ? (
                    <button
                      type="button"
                      className="chat-card-mini-btn"
                      onClick={() => removeRepoEntry(idx)}
                    >
                      移除
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <p className="chat-card-meta">当前无挂载仓库。</p>
          )}
        </div>
      </div>
    );
  }

  if (intent === "update_release") {
    const merged = Boolean(preview.merged);
    const publishedReqsOnly = Boolean(preview.published_requirements_only);
    const renameChanges: ReleaseRenameChange[] = Array.isArray(preview.rename_changes)
      ? (preview.rename_changes as ReleaseRenameChange[])
      : [];
    const reqItems: ReleaseRequirementItem[] = Array.isArray(preview.requirement_items)
      ? (preview.requirement_items as ReleaseRequirementItem[])
      : [];
    const activeReqIds = Array.isArray(payload.requirement_ids)
      ? new Set((payload.requirement_ids as string[]).map(String))
      : null;
    const visibleReqItems = activeReqIds
      ? reqItems.filter((item) => activeReqIds.has(item.id))
      : reqItems;

    const removeReq = (reqId: string) => {
      const nextIds = (
        Array.isArray(payload.requirement_ids)
          ? (payload.requirement_ids as string[])
          : visibleReqItems.map((item) => item.id)
      ).filter((id) => id !== reqId);
      setPayload((c) => ({ ...c, requirement_ids: nextIds, requirements_changed: true }));
      setPreview((c) => ({
        ...c,
        requirement_items: visibleReqItems.filter((item) => item.id !== reqId),
      }));
    };

    return (
      <div className="chat-card-form">
        <ActionDiffSummary changes={diffChanges} />
        <div className="chat-card-grid">
          <label>
            当前版本（按日期自动编号）
            <input value={String(payload.release_name || preview.release_name || "")} disabled />
          </label>
          <label>
            计划发布日期（留空为待定）
            <input
              type="date"
              value={String(payload.release_date || "")}
              disabled={!editable || busy || publishedReqsOnly}
              onChange={(event) => void refreshReleasePlanPreview(event.target.value)}
            />
          </label>
        </div>
        {previewLoading ? <p className="chat-card-meta">正在重新计算版本号与合并预览…</p> : null}
        {previewError ? <p className="chat-card-error">{previewError}</p> : null}
        {merged && preview.summary ? (
          <div className="chat-card-danger-box" role="alert">
            <AlertTriangle size={14} />
            <span>
              <strong>将触发版本合并：</strong>
              {String(preview.summary)}
            </span>
          </div>
        ) : preview.summary ? (
          <div className="chat-card-preview-box">
            <strong>{String(preview.summary)}</strong>
            {renameChanges.length > 0 ? (
              <ul>
                {renameChanges.map((change, idx) => (
                  <li key={idx}>
                    <span>{change.release_date || "未定日期"}</span>
                    <code>
                      {change.from_name
                        ? `${change.from_name} → ${change.to_name || ""}`
                        : change.to_name || ""}
                    </code>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
        <label>
          版本说明（Markdown）
          <textarea
            rows={3}
            value={String(payload.notes_md ?? "")}
            disabled={!editable || busy || publishedReqsOnly}
            onChange={(event) => setPayload((c) => ({ ...c, notes_md: event.target.value }))}
          />
        </label>
        {visibleReqItems.length > 0 ? (
          <div className="chat-card-repos">
            <span>版本内关联需求（{visibleReqItems.length}）</span>
            <div className="chat-card-req-tags">
              {visibleReqItems.map((item) => (
                <span key={item.id} className="chat-card-req-tag">
                  <strong>{item.key}</strong>
                  <span>{item.title}</span>
                  {editable ? (
                    <button
                      type="button"
                      className="chat-card-mini-btn"
                      disabled={busy}
                      onClick={() => removeReq(item.id)}
                    >
                      移出
                    </button>
                  ) : null}
                </span>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    );
  }

  if (intent === "update_repository") {
    return (
      <div className="chat-card-form">
        <ActionDiffSummary changes={diffChanges} />
        <div className="chat-card-grid">
          <label>
            仓库别名（不影响已挂载项目仓库）
            <input
              value={String(payload.alias ?? preview.alias ?? "")}
              disabled={!editable || busy}
              onChange={(event) => setPayload((c) => ({ ...c, alias: event.target.value }))}
            />
          </label>
          <label>
            基线分支
            <input
              value={String(payload.commit_compare_branch || "")}
              disabled={!editable || busy}
              onChange={(event) =>
                setPayload((c) => ({ ...c, commit_compare_branch: event.target.value }))
              }
            />
          </label>
        </div>
        <div className="chat-card-grid">
          <label>
            远程仓库地址
            <input
              value={String(payload.remote_url ?? "")}
              disabled={!editable || busy}
              onChange={(event) => setPayload((c) => ({ ...c, remote_url: event.target.value }))}
            />
          </label>
          <label>
            默认子目录
            <input
              value={String(payload.subpath ?? "")}
              placeholder="仓库内相对路径，可留空"
              disabled={!editable || busy}
              onChange={(event) => setPayload((c) => ({ ...c, subpath: event.target.value }))}
            />
          </label>
        </div>
        {preview.remote_url_changed ? (
          <p className="chat-card-meta">
            提示：修改远程地址仅更新共享仓库目录配置，不会自动修改本机已克隆目录的 `git remote`。
          </p>
        ) : null}
        <div className="chat-card-checks">
          <label>
            <input
              type="checkbox"
              checked={payload.review_enabled !== false}
              disabled={!editable || busy}
              onChange={(event) =>
                setPayload((c) => ({ ...c, review_enabled: event.target.checked }))
              }
            />
            参与版本审查
          </label>
          <label>
            <input
              type="checkbox"
              checked={Boolean(payload.ai_summary_enabled)}
              disabled={!editable || busy}
              onChange={(event) =>
                setPayload((c) => ({ ...c, ai_summary_enabled: event.target.checked }))
              }
            />
            开启自动 AI 摘要
          </label>
        </div>
      </div>
    );
  }

  return null;
}
