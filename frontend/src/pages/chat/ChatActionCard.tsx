import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  Calendar,
  CheckCircle2,
  FilePlus2,
  FolderGit2,
  GitBranchPlus,
  Loader2,
  RotateCcw,
  Trash2,
  XCircle,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useCancelActionCard, useExecuteActionCard, type ChatActionCard } from "../../api/chat.ts";
import { apiFetch } from "../../api/client.ts";
import { useRepositories } from "../../api/hooks.ts";

type ScheduleChange = {
  release_date?: string | null;
  from_name?: string | null;
  to_name?: string | null;
  action?: string;
};

type RepoEntry = {
  repository_id: string;
  alias?: string;
  branch: string;
  from_ref?: string;
  mode: "worktree" | "checkout";
  subpath?: string;
};

const STATUS_LABEL: Record<ChatActionCard["status"], string> = {
  pending: "待确认",
  executing: "执行中",
  succeeded: "已完成",
  partial_failed: "部分完成",
  failed: "执行失败",
  cancelled: "已取消",
};

function IntentIcon({ intent }: { intent: ChatActionCard["intent"] }) {
  if (intent === "create_requirement") return <FilePlus2 size={15} />;
  if (intent === "create_workspace") return <FolderGit2 size={15} />;
  if (intent === "schedule_requirement") return <Calendar size={15} />;
  if (intent === "delete_requirement" || intent === "delete_workspace") return <Trash2 size={15} />;
  return <GitBranchPlus size={15} />;
}

type LinkedReleasePreview = {
  id: string;
  name: string;
  release_date?: string | null;
};

type LinkedWorkspacePreview = {
  id: string;
  slug: string;
  kind: string;
  local_mounted?: boolean;
};

export function ChatActionCardView({ card }: { card: ChatActionCard }) {
  const execute = useExecuteActionCard();
  const cancel = useCancelActionCard();
  const repositories = useRepositories(100);
  const [payload, setPayload] = useState<Record<string, unknown>>(() => ({ ...card.payload }));
  const [preview, setPreview] = useState<Record<string, unknown>>(() => ({ ...card.preview }));
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState("");

  useEffect(() => {
    setPayload({ ...card.payload });
    setPreview({ ...card.preview });
  }, [card.id, card.updated_at, card.status]);

  const editable = card.status === "pending" || card.status === "failed";
  const busy = execute.isPending || cancel.isPending || card.status === "executing";
  const resultHref = typeof card.result?.href === "string" ? card.result.href : "";
  const resultLabel = typeof card.result?.label === "string" ? card.result.label : "查看详情";

  async function refreshSchedulePreview(nextDate: string) {
    const reqId = String(payload.requirement_id || "");
    setPayload((current) => ({ ...current, release_date: nextDate, token: "" }));
    setPreviewError("");
    if (!reqId || !/^\d{4}-\d{2}-\d{2}$/.test(nextDate)) return;
    setPreviewLoading(true);
    try {
      const next = await apiFetch<{ summary: string; token: string; changes: ScheduleChange[] }>(
        `/api/requirements/${encodeURIComponent(reqId)}/schedule-preview?release_date=${encodeURIComponent(nextDate)}`,
      );
      setPayload((current) => ({ ...current, release_date: nextDate, token: next.token }));
      setPreview({ summary: next.summary, changes: next.changes });
    } catch (failure) {
      setPreviewError(failure instanceof Error ? failure.message : "预览版本号失败");
    } finally {
      setPreviewLoading(false);
    }
  }

  const repoEntries: RepoEntry[] = Array.isArray(payload.repositories)
    ? (payload.repositories as RepoEntry[])
    : [];
  const allRepos = repositories.data?.items ?? [];

  function updateRepoEntry(index: number, patch: Partial<RepoEntry>) {
    const next = repoEntries.map((item, idx) => (idx === index ? { ...item, ...patch } : item));
    setPayload((current) => ({ ...current, repositories: next }));
  }

  function removeRepoEntry(index: number) {
    setPayload((current) => ({
      ...current,
      repositories: repoEntries.filter((_item, idx) => idx !== index),
    }));
  }

  function addRepoEntry(repositoryId: string) {
    const repo = allRepos.find((item) => item.id === repositoryId);
    if (!repo || repoEntries.some((item) => item.repository_id === repo.id)) return;
    setPayload((current) => ({
      ...current,
      repositories: [
        ...repoEntries,
        {
          repository_id: repo.id,
          alias: repo.alias,
          branch: "",
          from_ref: repo.commit_compare_branch || "",
          mode: "worktree" as const,
          subpath: repo.subpath || "",
        },
      ],
    }));
  }

  const changes: ScheduleChange[] = Array.isArray(preview.changes)
    ? (preview.changes as ScheduleChange[])
    : [];
  const linkedReleases: LinkedReleasePreview[] = Array.isArray(preview.linked_releases)
    ? (preview.linked_releases as LinkedReleasePreview[])
    : [];
  const linkedWorkspaces: LinkedWorkspacePreview[] = Array.isArray(preview.linked_workspaces)
    ? (preview.linked_workspaces as LinkedWorkspacePreview[])
    : [];
  const deleteWarnings: string[] = Array.isArray(preview.warnings)
    ? (preview.warnings as string[])
    : [];
  const deleteRepoAliases: string[] = Array.isArray(preview.repository_aliases)
    ? (preview.repository_aliases as string[])
    : [];
  const isDeleteRequirement = card.intent === "delete_requirement";
  const isDeleteWorkspace = card.intent === "delete_workspace";
  const isSaveRepoSummary = card.intent === "save_repo_summary";
  const isSavePushPlan = card.intent === "save_push_plan";
  const reqDeleteMode = payload.mode === "permanent" ? "permanent" : "cancel";
  const alreadyCancelled = Boolean(preview.already_cancelled);
  const wsMountedHere = Boolean(preview.mounted_here);
  const wsRequiresConfirmation =
    Boolean(preview.requires_confirmation) && deleteWarnings.length > 0;
  const isDangerousAction =
    (isDeleteRequirement && reqDeleteMode === "permanent") || isDeleteWorkspace;
  const confirmDisabled =
    busy ||
    previewLoading ||
    (isDeleteWorkspace && wsRequiresConfirmation && !Boolean(payload.discard_changes));

  const confirmLabel = (() => {
    if (busy) return "执行中…";
    if (isDeleteRequirement) {
      if (card.status === "failed") {
        return reqDeleteMode === "permanent" ? "重试彻底删除" : "重试取消需求";
      }
      return reqDeleteMode === "permanent" ? "确认彻底删除" : "确认取消需求";
    }
    if (isDeleteWorkspace) {
      if (wsRequiresConfirmation) return "确认丢弃改动并删除";
      if (wsMountedHere) {
        return Boolean(payload.delete_definition) ? "确认删除副本及定义" : "确认移除本机副本";
      }
      return "确认删除 Workspace";
    }
    if (isSaveRepoSummary) return card.status === "failed" ? "重试保存摘要" : "确认保存摘要";
    if (isSavePushPlan) return card.status === "failed" ? "重试保存推送计划" : "确认保存推送计划";
    return card.status === "failed" ? "重试执行" : "确认执行";
  })();

  return (
    <article
      className={`chat-action-card is-${card.status}${isDangerousAction ? " is-danger-intent" : ""}`}
      aria-label={`操作确认卡片：${card.title}`}
    >
      <header className="chat-action-card-header">
        <div className="chat-action-card-title">
          <IntentIcon intent={card.intent} />
          <strong>{card.title}</strong>
        </div>
        <span className={`chat-action-status is-${card.status}`}>
          {card.status === "executing" ? <Loader2 size={12} className="chat-step-spin" /> : null}
          {card.status === "succeeded" ? <CheckCircle2 size={12} /> : null}
          {card.status === "failed" || card.status === "partial_failed" ? (
            <AlertCircle size={12} />
          ) : null}
          {card.status === "cancelled" ? <XCircle size={12} /> : null}
          {STATUS_LABEL[card.status]}
        </span>
      </header>

      <div className="chat-action-card-body">
        {card.intent === "create_requirement" ? (
          <div className="chat-card-form">
            <div className="chat-card-grid">
              <label>
                需求编号
                <input
                  value={String(payload.key || "")}
                  disabled={!editable || busy}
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
                value={String(payload.content_md || "")}
                disabled={!editable || busy}
                onChange={(event) => setPayload((c) => ({ ...c, content_md: event.target.value }))}
              />
            </label>
            <label>
              验收项（每行一条）
              <textarea
                rows={2}
                value={
                  Array.isArray(payload.acceptance_items)
                    ? (payload.acceptance_items as string[]).join("\n")
                    : ""
                }
                disabled={!editable || busy}
                onChange={(event) =>
                  setPayload((c) => ({
                    ...c,
                    acceptance_items: event.target.value.split("\n"),
                  }))
                }
              />
            </label>
            {repoEntries.length > 0 ? (
              <div className="chat-card-repos">
                <span>关联仓库映射</span>
                <ul>
                  {repoEntries.map((entry, idx) => (
                    <li key={`${entry.repository_id}-${idx}`}>
                      <strong>
                        {entry.alias ||
                          allRepos.find((r) => r.id === entry.repository_id)?.alias ||
                          entry.repository_id}
                      </strong>
                      <input
                        aria-label="分支"
                        value={entry.branch}
                        disabled={!editable || busy}
                        onChange={(event) => updateRepoEntry(idx, { branch: event.target.value })}
                      />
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
              </div>
            ) : null}
          </div>
        ) : null}

        {card.intent === "create_workspace" ? (
          <div className="chat-card-form">
            <div className="chat-card-mode-row">
              <span>创建方式</span>
              <div className="chat-card-segment">
                <button
                  type="button"
                  disabled={!editable || busy}
                  aria-pressed={payload.kind !== "virtual"}
                  onClick={() => setPayload((c) => ({ ...c, kind: "local" }))}
                >
                  本机目录并挂载
                </button>
                <button
                  type="button"
                  disabled={!editable || busy}
                  aria-pressed={payload.kind === "virtual"}
                  onClick={() => setPayload((c) => ({ ...c, kind: "virtual" }))}
                >
                  仅虚拟登记
                </button>
              </div>
            </div>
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
                描述
                <input
                  value={String(payload.description || "")}
                  disabled={!editable || busy}
                  onChange={(event) =>
                    setPayload((c) => ({ ...c, description: event.target.value }))
                  }
                />
              </label>
            </div>
            {preview.requirement_key ? (
              <p className="chat-card-meta">
                关联需求：<strong>{String(preview.requirement_key)}</strong>{" "}
                {String(preview.requirement_title || "")}
              </p>
            ) : null}
            {payload.kind !== "virtual" ? (
              <p className="chat-card-meta">
                本机目录：
                <code>
                  {String(
                    preview.target_path ||
                      (preview.local_root
                        ? `${String(preview.local_root)}/cw-${String(payload.slug || "")}`
                        : "尚未在设置页配置工作目录"),
                  )}
                </code>
              </p>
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
              {repoEntries.length ? (
                <ul>
                  {repoEntries.map((entry, idx) => (
                    <li key={`${entry.repository_id}-${idx}`}>
                      <strong>
                        {entry.alias ||
                          allRepos.find((r) => r.id === entry.repository_id)?.alias ||
                          entry.repository_id}
                      </strong>
                      <input
                        aria-label="目标分支"
                        placeholder="分支名，例如 feat/demo"
                        value={entry.branch}
                        disabled={!editable || busy}
                        onChange={(event) => updateRepoEntry(idx, { branch: event.target.value })}
                      />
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
                <p className="chat-card-meta">尚未选择挂载仓库，可在上方下拉添加。</p>
              )}
            </div>
          </div>
        ) : null}

        {card.intent === "schedule_requirement" ? (
          <div className="chat-card-form">
            <div className="chat-card-grid">
              <label>
                目标需求
                <input
                  value={`${String(payload.requirement_key || "")} ${String(payload.requirement_title || "")}`.trim()}
                  disabled
                />
              </label>
              <label>
                目标发布日期
                <input
                  type="date"
                  value={String(payload.release_date || "")}
                  disabled={!editable || busy}
                  onChange={(event) => void refreshSchedulePreview(event.target.value)}
                />
              </label>
            </div>
            {previewLoading ? <p className="chat-card-meta">正在重新计算版本号预览…</p> : null}
            {previewError ? <p className="chat-card-error">{previewError}</p> : null}
            {preview.summary ? (
              <div className="chat-card-preview-box">
                <strong>{String(preview.summary)}</strong>
                {changes.length > 0 ? (
                  <ul>
                    {changes.map((change, idx) => (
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
          </div>
        ) : null}

        {card.intent === "create_repository" ? (
          <div className="chat-card-form">
            <div className="chat-card-grid">
              <label>
                仓库别名
                <input
                  value={String(payload.alias || "")}
                  disabled={!editable || busy}
                  onChange={(event) => setPayload((c) => ({ ...c, alias: event.target.value }))}
                />
              </label>
              <label>
                Commit 对比分支
                <input
                  value={String(payload.commit_compare_branch || "production")}
                  disabled={!editable || busy}
                  onChange={(event) =>
                    setPayload((c) => ({ ...c, commit_compare_branch: event.target.value }))
                  }
                />
              </label>
            </div>
            <label>
              远程仓库地址
              <input
                value={String(payload.remote_url || "")}
                disabled={!editable || busy}
                onChange={(event) => setPayload((c) => ({ ...c, remote_url: event.target.value }))}
              />
            </label>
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
                  checked={Boolean(payload.clone_after_create)}
                  disabled={!editable || busy}
                  onChange={(event) =>
                    setPayload((c) => ({ ...c, clone_after_create: event.target.checked }))
                  }
                />
                登记后立即克隆到本机
              </label>
            </div>
          </div>
        ) : null}

        {isDeleteRequirement ? (
          <div className="chat-card-form">
            <div className="chat-card-grid">
              <label>
                目标需求编号
                <input
                  value={String(payload.requirement_key || preview.requirement_key || "")}
                  disabled
                />
              </label>
              <label>
                需求标题
                <input
                  value={String(payload.requirement_title || preview.requirement_title || "")}
                  disabled
                />
              </label>
            </div>
            {alreadyCancelled ? (
              <p className="chat-card-meta">
                该需求已处于「已取消」状态，确认后将彻底删除记录（不可恢复）。
              </p>
            ) : (
              <div className="chat-card-mode-row">
                <span>处理方式</span>
                <div className="chat-card-segment">
                  <button
                    type="button"
                    disabled={!editable || busy}
                    aria-pressed={reqDeleteMode === "cancel"}
                    onClick={() => setPayload((c) => ({ ...c, mode: "cancel" }))}
                  >
                    取消需求（进归档，可恢复）
                  </button>
                  <button
                    type="button"
                    disabled={!editable || busy}
                    aria-pressed={reqDeleteMode === "permanent"}
                    onClick={() => setPayload((c) => ({ ...c, mode: "permanent" }))}
                  >
                    彻底删除（不可恢复）
                  </button>
                </div>
              </div>
            )}
            {linkedReleases.length > 0 ? (
              <p className="chat-card-meta">
                关联版本：
                {linkedReleases
                  .map((rel) =>
                    rel.release_date ? `${rel.name}（${rel.release_date}）` : rel.name,
                  )
                  .join("、")}
              </p>
            ) : null}
            {linkedWorkspaces.length > 0 ? (
              <p className="chat-card-meta">
                关联 Workspace：
                {linkedWorkspaces.map((ws) => ws.slug).join("、")}
                （操作不会删除本机代码目录）
              </p>
            ) : null}
            {reqDeleteMode === "permanent" ? (
              <div className="chat-card-danger-box" role="note">
                <AlertTriangle size={14} />
                <span>
                  彻底删除将永久移除该需求、验收项与仓库映射，并解除关联版本及 Workspace
                  绑定，操作不可恢复。
                </span>
              </div>
            ) : (
              <p className="chat-card-meta">
                取消需求后将移入归档中心，保留正文、验收项与关联记录，可随时恢复。
              </p>
            )}
          </div>
        ) : null}

        {isDeleteWorkspace ? (
          <div className="chat-card-form">
            <div className="chat-card-grid">
              <label>
                Workspace 名称
                <input value={String(payload.slug || preview.slug || "")} disabled />
              </label>
              <label>
                类型
                <input
                  value={preview.kind === "virtual" ? "虚拟 Workspace" : "本地 Workspace"}
                  disabled
                />
              </label>
            </div>
            {preview.description ? (
              <p className="chat-card-meta">说明：{String(preview.description)}</p>
            ) : null}
            {preview.requirement_key ? (
              <p className="chat-card-meta">
                关联需求：<strong>{String(preview.requirement_key)}</strong>{" "}
                {String(preview.requirement_title || "")}
              </p>
            ) : null}
            {deleteRepoAliases.length > 0 ? (
              <p className="chat-card-meta">包含仓库：{deleteRepoAliases.join("、")}</p>
            ) : null}
            {wsMountedHere ? (
              <>
                <p className="chat-card-meta">
                  本机目录：<code>{String(preview.local_path || "")}</code>
                </p>
                <p className="chat-card-meta">
                  默认仅移除当前电脑的本机副本（保留共享定义与其他电脑副本）。
                </p>
                <div className="chat-card-checks">
                  <label>
                    <input
                      type="checkbox"
                      checked={Boolean(payload.delete_definition)}
                      disabled={!editable || busy}
                      onChange={(event) =>
                        setPayload((c) => ({ ...c, delete_definition: event.target.checked }))
                      }
                    />
                    同步删除 Workspace 定义记录（不可恢复）
                  </label>
                </div>
              </>
            ) : (
              <div className="chat-card-danger-box" role="note">
                <AlertTriangle size={14} />
                <span>
                  当前电脑无该 Workspace 的本机副本，确认后将直接删除 Workspace
                  定义记录（不可恢复）。
                </span>
              </div>
            )}
            {wsRequiresConfirmation ? (
              <div className="chat-card-warning-box" role="alert">
                <div className="chat-card-warning-head">
                  <AlertTriangle size={14} />
                  <strong>发现本地变更风险，需要二次确认</strong>
                </div>
                <ul>
                  {deleteWarnings.map((warning, idx) => (
                    <li key={idx}>{warning}</li>
                  ))}
                </ul>
                <label className="chat-card-confirm-check">
                  <input
                    type="checkbox"
                    checked={Boolean(payload.discard_changes)}
                    disabled={!editable || busy}
                    onChange={(event) =>
                      setPayload((c) => ({ ...c, discard_changes: event.target.checked }))
                    }
                  />
                  我已了解风险，确认丢弃本地未提交/未推送改动并继续删除
                </label>
              </div>
            ) : null}
          </div>
        ) : null}

        {card.intent === "save_repo_summary" ? (
          <div className="chat-card-form">
            <p className="chat-card-meta">
              仓库：<code>{String(payload.alias || preview.alias || "")}</code>
              {preview.head_sha ? (
                <>
                  {" "}
                  · HEAD <code>{String(preview.head_sha)}</code>
                </>
              ) : null}
              {typeof preview.entity_count === "number"
                ? ` · 扫描实体 ${preview.entity_count} 个`
                : ""}
            </p>
            <div className="chat-card-grid">
              <label>
                业务域
                <input
                  value={String(payload.domain || "")}
                  disabled={!editable || busy}
                  onChange={(event) => setPayload((c) => ({ ...c, domain: event.target.value }))}
                />
              </label>
              <label>
                仓库角色
                <select
                  value={String(payload.role || "unknown")}
                  disabled={!editable || busy}
                  onChange={(event) => setPayload((c) => ({ ...c, role: event.target.value }))}
                >
                  <option value="domain-service">domain-service（领域服务）</option>
                  <option value="bff-api">bff-api（聚合/网关 API）</option>
                  <option value="frontend">frontend（前端应用）</option>
                  <option value="fullstack">fullstack（全栈/前后端一体）</option>
                  <option value="library">library（公共库/SDK/组件库）</option>
                  <option value="infra">infra（基础设施）</option>
                  <option value="unknown">unknown（未确定）</option>
                </select>
              </label>
            </div>
            <label>
              匹配词（逗号分隔）
              <input
                value={
                  Array.isArray(payload.match_terms)
                    ? (payload.match_terms as string[]).join(", ")
                    : ""
                }
                disabled={!editable || busy}
                onChange={(event) =>
                  setPayload((c) => ({
                    ...c,
                    match_terms: event.target.value
                      .split(/[,，\n]/)
                      .map((item) => item.trim())
                      .filter(Boolean),
                  }))
                }
              />
            </label>
            <label>
              仓库摘要说明
              <textarea
                rows={3}
                value={String(payload.summary || "")}
                disabled={!editable || busy}
                onChange={(event) => setPayload((c) => ({ ...c, summary: event.target.value }))}
              />
            </label>
          </div>
        ) : null}

        {card.intent === "save_push_plan" ? (
          <div className="chat-card-form">
            <p className="chat-card-meta">
              版本：<code>{String(payload.version_name || preview.version_name || "")}</code>
              {preview.release_date ? ` · 发版日期 ${String(preview.release_date)}` : ""}
              {typeof preview.requirement_count === "number"
                ? ` · ${preview.requirement_count} 条需求`
                : ""}
            </p>
            <div className="chat-card-grid">
              <label>
                项目名称
                <input
                  value={String(payload.project_name || "")}
                  disabled={!editable || busy}
                  onChange={(event) =>
                    setPayload((c) => ({ ...c, project_name: event.target.value }))
                  }
                />
              </label>
              <label>
                版本类型
                <input
                  value={String(payload.version_type || "小版本")}
                  disabled={!editable || busy}
                  onChange={(event) =>
                    setPayload((c) => ({ ...c, version_type: event.target.value }))
                  }
                />
              </label>
            </div>
            <label>
              Wiki / 文档链接
              <textarea
                rows={2}
                value={String(payload.wiki || "")}
                disabled={!editable || busy}
                onChange={(event) => setPayload((c) => ({ ...c, wiki: event.target.value }))}
              />
            </label>
            <label>
              SQL / 数据脚本
              <textarea
                rows={3}
                value={String(payload.scripts || "")}
                disabled={!editable || busy}
                onChange={(event) => setPayload((c) => ({ ...c, scripts: event.target.value }))}
              />
            </label>
            <label>
              配置变更
              <textarea
                rows={2}
                value={String(payload.configs || "")}
                disabled={!editable || busy}
                onChange={(event) => setPayload((c) => ({ ...c, configs: event.target.value }))}
              />
            </label>
          </div>
        ) : null}

        {card.error_message ? (
          <p className="chat-card-error" role="alert">
            {card.error_message}
          </p>
        ) : null}
        {card.status === "succeeded" &&
        typeof card.result?.path === "string" &&
        card.result.path ? (
          <p className="chat-card-meta">
            本机路径：<code>{card.result.path}</code>
          </p>
        ) : null}
      </div>

      <footer className="chat-action-card-footer">
        {editable ? (
          <>
            <button type="button" disabled={busy} onClick={() => cancel.mutate(card.id)}>
              取消
            </button>
            <button
              type="button"
              className={isDangerousAction ? "danger" : "primary"}
              disabled={confirmDisabled}
              onClick={() => execute.mutate({ cardId: card.id, payload })}
            >
              {confirmLabel}
            </button>
          </>
        ) : null}

        {card.status === "partial_failed" ? (
          <>
            {resultHref ? (
              <Link className="chat-card-link" to={resultHref}>
                {resultLabel} <ArrowRight size={13} />
              </Link>
            ) : null}
            <button
              type="button"
              className={isDeleteWorkspace ? "danger" : "primary"}
              disabled={busy}
              onClick={() =>
                execute.mutate({
                  cardId: card.id,
                  retryMaterialize: card.intent === "create_workspace",
                  retryClone: card.intent === "create_repository",
                  retryDeleteDefinition: card.intent === "delete_workspace",
                })
              }
            >
              <RotateCcw size={13} />
              {card.intent === "create_workspace"
                ? "重试挂载到本机"
                : card.intent === "delete_workspace"
                  ? "重试删除定义记录"
                  : "重试克隆到本机"}
            </button>
          </>
        ) : null}

        {card.status === "succeeded" && resultHref ? (
          <Link className="chat-card-link" to={resultHref}>
            {resultLabel} <ArrowRight size={13} />
          </Link>
        ) : null}
      </footer>
    </article>
  );
}
