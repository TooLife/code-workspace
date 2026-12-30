import {
  AlertTriangle,
  Calendar,
  Check,
  Copy,
  FilePlus2,
  FolderGit2,
  FolderOpen,
  GitBranchPlus,
  Pencil,
  SlidersHorizontal,
  Trash2,
} from "lucide-react";
import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { ChatActionCard } from "../../api/chat.ts";
import { apiFetch } from "../../api/client.ts";
import type { Repository } from "../../api/types.ts";
import type { EditableRepoEntry } from "./ChatUpdateActionForms.tsx";
import { WorkflowIntentIcon } from "./ChatWorkflowActionForms.tsx";

export type ScheduleChange = {
  release_date?: string | null;
  from_name?: string | null;
  to_name?: string | null;
  action?: string;
};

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

export function CopyablePathChip({ path, label }: { path: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  async function handleCopy() {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(path);
      } else {
        const ta = document.createElement("textarea");
        ta.value = path;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
      }
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard restrictions
    }
  }

  return (
    <div className="chat-card-path-row">
      <FolderOpen size={12} className="chat-card-path-icon" aria-hidden="true" />
      {label ? <span className="chat-card-path-label">{label}</span> : null}
      <code className="chat-card-path-code" title={path}>
        {path}
      </code>
      <button
        type="button"
        className={"chat-card-path-copy" + (copied ? " is-copied" : "")}
        aria-label={copied ? "已复制路径" : `复制路径 ${path}`}
        onClick={() => void handleCopy()}
      >
        {copied ? <Check size={11} /> : <Copy size={11} />}
        <span>{copied ? "已复制" : "复制"}</span>
      </button>
    </div>
  );
}

export function ActionIntentIcon({
  intent,
  size = 15,
}: {
  intent: ChatActionCard["intent"];
  size?: number;
}) {
  if (intent === "create_requirement") return <FilePlus2 size={size} />;
  if (intent === "create_workspace") return <FolderGit2 size={size} />;
  if (intent === "schedule_requirement") return <Calendar size={size} />;
  if (intent === "delete_requirement" || intent === "delete_workspace") {
    return <Trash2 size={size} />;
  }
  if (
    intent === "update_requirement" ||
    intent === "update_workspace" ||
    intent === "update_release" ||
    intent === "update_repository"
  ) {
    return <Pencil size={size} />;
  }
  if (
    intent === "open_workspace_tool" ||
    intent === "dispatch_workers" ||
    intent === "archive_release" ||
    intent === "send_notification" ||
    intent === "manage_repository_group" ||
    intent === "call_mcp_tool" ||
    intent === "upsert_mcp_server" ||
    intent === "system_upgrade" ||
    intent === "configure_user" ||
    intent === "create_handoff" ||
    intent === "send_team_reminder" ||
    intent === "start_deploy_watch"
  ) {
    return <WorkflowIntentIcon intent={intent} />;
  }
  if (intent === "system_control") return <SlidersHorizontal size={size} />;
  return <GitBranchPlus size={size} />;
}

export async function fetchSchedulePreviewData(requirementId: string, releaseDate: string) {
  return await apiFetch<{
    summary: string;
    token: string;
    expected_release_id?: string | null;
    changes: ScheduleChange[];
  }>(
    `/api/requirements/${encodeURIComponent(requirementId)}/schedule-preview?release_date=${encodeURIComponent(releaseDate)}`,
  );
}

export async function fetchReleasePlanPreviewData(releaseId: string, releaseDate: string) {
  const url =
    `/api/releases/${encodeURIComponent(releaseId)}/plan-preview?operation=edit` +
    (releaseDate ? `&release_date=${encodeURIComponent(releaseDate)}` : "");
  return await apiFetch<{
    summary: string;
    token: string;
    merged: boolean;
    name: string;
    changes: ScheduleChange[];
  }>(url);
}

export function createDefaultRepoEntry(repo: Repository): EditableRepoEntry {
  return {
    repository_id: repo.id,
    alias: repo.alias,
    branch: "",
    from_ref: repo.commit_compare_branch || "",
    mode: "worktree",
    subpath: repo.subpath || "",
    branch_action: "existing",
  };
}

function MatchTermsInput({
  terms,
  disabled,
  onChange,
}: {
  terms: string[];
  disabled: boolean;
  onChange: (nextTerms: string[]) => void;
}) {
  const serialized = terms.join(", ");
  const [rawText, setRawText] = useState(serialized);
  const lastEmittedRef = useRef(serialized);

  useEffect(() => {
    if (serialized !== lastEmittedRef.current) {
      lastEmittedRef.current = serialized;
      setRawText(serialized);
    }
  }, [serialized]);

  return (
    <input
      value={rawText}
      disabled={disabled}
      onChange={(event) => {
        const nextRaw = event.target.value;
        setRawText(nextRaw);
        const parsed = nextRaw
          .split(/[,，\n]/)
          .map((item) => item.trim())
          .filter(Boolean);
        lastEmittedRef.current = parsed.join(", ");
        onChange(parsed);
      }}
    />
  );
}

export type ChatCoreActionFormsProps = {
  intent: ChatActionCard["intent"];
  payload: Record<string, unknown>;
  preview: Record<string, unknown>;
  editable: boolean;
  busy: boolean;
  allRepos: Repository[];
  repoEntries: EditableRepoEntry[];
  setPayload: Dispatch<SetStateAction<Record<string, unknown>>>;
  onRequirementIdentityChange?: (field: "key" | "title", value: string) => void;
  addRepoEntry: (repositoryId: string) => void;
  updateRepoEntry: (index: number, patch: Partial<EditableRepoEntry>) => void;
  removeRepoEntry: (index: number) => void;
  previewLoading: boolean;
  previewError: string;
  refreshSchedulePreview: (nextDate: string) => Promise<void>;
  /** True when rendered inside a TaskPlan card step. */
  inTaskPlan?: boolean;
  refStepNo?: number;
  /** Real materialized path already rendered outside the form (avoids duplicate/stale path line). */
  resolvedPath?: string;
  /** Already linked requirement IDs when a batch schedule_requirement task resumes from partial_failed. */
  completedRequirementIds?: string[];
};

export function ChatCoreActionForms({
  intent,
  payload,
  preview,
  editable,
  busy,
  allRepos,
  repoEntries,
  setPayload,
  onRequirementIdentityChange,
  addRepoEntry,
  updateRepoEntry,
  removeRepoEntry,
  previewLoading,
  previewError,
  refreshSchedulePreview,
  inTaskPlan = false,
  refStepNo,
  resolvedPath = "",
  completedRequirementIds,
}: ChatCoreActionFormsProps) {
  if (intent === "create_requirement") {
    const contentText = String(payload.content_md || "");
    const acceptanceList = Array.isArray(payload.acceptance_items)
      ? (payload.acceptance_items as string[])
      : [];
    const contentRows = contentText.length > 160 ? 10 : inTaskPlan ? 2 : 3;
    const acceptanceRows = Math.min(6, Math.max(2, acceptanceList.length || 2));
    const showContentField = editable || contentText.trim().length > 0;
    const showAcceptanceField =
      editable || acceptanceList.some((item) => String(item || "").trim().length > 0);
    const hasPredevPayload = Boolean(
      (typeof payload.predev_analysis_json === "string" && payload.predev_analysis_json.trim()) ||
      (typeof payload.predev_analysis_md === "string" && payload.predev_analysis_md.trim()),
    );
    return (
      <div className="chat-card-form">
        <div className="chat-card-grid">
          <label>
            需求编号
            <input
              className="is-mono"
              value={String(payload.key || "")}
              disabled={!editable || busy}
              onChange={(event) => {
                if (onRequirementIdentityChange) {
                  onRequirementIdentityChange("key", event.target.value);
                } else {
                  setPayload((c) => ({ ...c, key: event.target.value }));
                }
              }}
            />
          </label>
          <label>
            需求标题
            <input
              value={String(payload.title || "")}
              disabled={!editable || busy}
              onChange={(event) => {
                if (onRequirementIdentityChange) {
                  onRequirementIdentityChange("title", event.target.value);
                } else {
                  setPayload((c) => ({ ...c, title: event.target.value }));
                }
              }}
            />
          </label>
        </div>
        {showContentField ? (
          <label>
            需求内容（Markdown）
            <textarea
              rows={contentRows}
              value={contentText}
              disabled={!editable || busy}
              onChange={(event) => setPayload((c) => ({ ...c, content_md: event.target.value }))}
            />
          </label>
        ) : null}
        {showAcceptanceField ? (
          <label>
            验收项（每行一条）
            <textarea
              rows={acceptanceRows}
              value={acceptanceList.join("\n")}
              disabled={!editable || busy}
              onChange={(event) =>
                setPayload((c) => ({
                  ...c,
                  acceptance_items: event.target.value.split("\n"),
                }))
              }
            />
          </label>
        ) : null}
        {hasPredevPayload ? (
          <p className="chat-card-meta">
            已附带源码核验坐标与前置分析锚点，确认创建后将同步沉淀至需求详情与{" "}
            <code>.cwm-handoff.md</code>。
          </p>
        ) : null}
      </div>
    );
  }

  if (intent === "create_workspace") {
    const previewLocalPath = inTaskPlan
      ? String(
          preview.local_root
            ? `${String(preview.local_root)}/cw-${String(payload.slug || "")}`
            : preview.target_path || "",
        )
      : String(
          preview.target_path ||
            (preview.local_root
              ? `${String(preview.local_root)}/cw-${String(payload.slug || "")}`
              : ""),
        );
    const localPathText = resolvedPath || previewLocalPath || "尚未在设置页配置工作目录";
    const showPreviewLocalPath =
      payload.kind !== "virtual" && !resolvedPath && (editable || Boolean(previewLocalPath));
    const descriptionValue = String(payload.description || "");
    const showDescriptionField = editable || descriptionValue.trim().length > 0;

    return (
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
        <div className={showDescriptionField ? "chat-card-grid" : "chat-card-grid is-single"}>
          <label>
            Workspace 名称
            <input
              className="is-mono"
              value={String(payload.slug || "")}
              disabled={!editable || busy}
              onChange={(event) => setPayload((c) => ({ ...c, slug: event.target.value }))}
            />
          </label>
          {showDescriptionField ? (
            <label>
              描述
              <input
                value={descriptionValue}
                disabled={!editable || busy}
                onChange={(event) => setPayload((c) => ({ ...c, description: event.target.value }))}
              />
            </label>
          ) : null}
        </div>
        {preview.requirement_key ? (
          <p className="chat-card-meta">
            关联需求：{refStepNo ? `步骤 ${refStepNo} · ` : ""}
            <strong>{String(preview.requirement_key)}</strong>{" "}
            {String(preview.requirement_title || "")}
          </p>
        ) : null}
        {showPreviewLocalPath ? (
          <p className="chat-card-meta">
            {inTaskPlan ? "本机目录（创建后自动挂载仓库）：" : "本机目录："}
            <code>{localPathText}</code>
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
                <li
                  key={`${entry.repository_id || entry.alias}-${idx}`}
                  className={
                    [inTaskPlan ? "is-task-ws-repo" : "", !editable ? "is-readonly" : ""]
                      .filter(Boolean)
                      .join(" ") || undefined
                  }
                >
                  <strong
                    title={
                      entry.alias ||
                      allRepos.find((r) => r.id === entry.repository_id)?.alias ||
                      entry.repository_id
                    }
                  >
                    {entry.alias ||
                      allRepos.find((r) => r.id === entry.repository_id)?.alias ||
                      entry.repository_id}
                  </strong>
                  <input
                    className="is-mono"
                    aria-label="目标分支"
                    placeholder={inTaskPlan ? "分支名" : "分支名，例如 feat/demo"}
                    value={entry.branch}
                    disabled={!editable || busy}
                    onChange={(event) => updateRepoEntry(idx, { branch: event.target.value })}
                  />
                  {inTaskPlan ? (
                    <input
                      className="is-mono"
                      aria-label="来源基线分支"
                      placeholder="基线（如 production）"
                      value={entry.from_ref || ""}
                      disabled={!editable || busy}
                      onChange={(event) => updateRepoEntry(idx, { from_ref: event.target.value })}
                    />
                  ) : null}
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
    );
  }

  if (intent === "schedule_requirement") {
    const changes: ScheduleChange[] = Array.isArray(preview.changes)
      ? (preview.changes as ScheduleChange[])
      : [];
    const batchRequirements = Array.isArray(payload.requirements)
      ? (payload.requirements as Array<{
          requirement_id?: string;
          requirement_key?: string;
          requirement_title?: string;
        }>)
      : [];
    const doneIdSet = new Set(completedRequirementIds ?? []);
    return (
      <div className="chat-card-form">
        <div className="chat-card-grid">
          {batchRequirements.length <= 1 ? (
            <label>
              目标需求
              <input
                value={`${String(payload.requirement_key || preview.requirement_key || "")} ${String(payload.requirement_title || preview.requirement_title || "")}`.trim()}
                disabled
              />
            </label>
          ) : (
            <label>
              关联需求（{batchRequirements.length} 条）
              <input
                value={batchRequirements
                  .map((item) => String(item.requirement_key || item.requirement_id || "").trim())
                  .filter(Boolean)
                  .join("、")}
                disabled
              />
            </label>
          )}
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
        {batchRequirements.length > 1 ? (
          <ul className="chat-card-list">
            {batchRequirements.map((item, idx) => {
              const reqId = String(item.requirement_id || "");
              const isDone = Boolean(reqId && doneIdSet.has(reqId));
              return (
                <li key={reqId || `${item.requirement_key || idx}`}>
                  <code>{String(item.requirement_key || reqId)}</code>{" "}
                  {String(item.requirement_title || "")}
                  {isDone ? "（已关联）" : ""}
                </li>
              );
            })}
          </ul>
        ) : null}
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
    );
  }

  if (intent === "create_repository") {
    return (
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
            基线分支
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
    );
  }

  if (intent === "delete_requirement") {
    const mode = payload.mode === "permanent" ? "permanent" : "cancel";
    const alreadyCancelled = Boolean(preview.already_cancelled);
    const linkedReleases: LinkedReleasePreview[] = Array.isArray(preview.linked_releases)
      ? (preview.linked_releases as LinkedReleasePreview[])
      : [];
    const linkedWorkspaces: LinkedWorkspacePreview[] = Array.isArray(preview.linked_workspaces)
      ? (preview.linked_workspaces as LinkedWorkspacePreview[])
      : [];
    return (
      <div className="chat-card-form">
        {!inTaskPlan ? (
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
        ) : null}
        {alreadyCancelled && !inTaskPlan ? (
          <p className="chat-card-meta">
            该需求已处于「已取消」状态，确认后将彻底删除记录（不可恢复）。
          </p>
        ) : (
          <div className="chat-card-mode-row">
            <span>处理方式</span>
            <div className="chat-card-segment">
              <button
                type="button"
                disabled={!editable || busy || alreadyCancelled}
                aria-pressed={mode === "cancel"}
                onClick={() => setPayload((c) => ({ ...c, mode: "cancel" }))}
              >
                {inTaskPlan ? "取消需求（进归档）" : "取消需求（进归档，可恢复）"}
              </button>
              <button
                type="button"
                disabled={!editable || busy}
                aria-pressed={mode === "permanent"}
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
              .map((rel) => (rel.release_date ? `${rel.name}（${rel.release_date}）` : rel.name))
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
        {mode === "permanent" ? (
          <div className="chat-card-danger-box" role="note">
            <AlertTriangle size={14} />
            <span>
              {inTaskPlan
                ? "彻底删除将永久移除该需求、验收项与仓库映射，执行前将自动暂停二次确认。"
                : "彻底删除将永久移除该需求、验收项与仓库映射，并解除关联版本及 Workspace 绑定，操作不可恢复。"}
            </span>
          </div>
        ) : !inTaskPlan ? (
          <p className="chat-card-meta">
            取消需求后将移入归档中心，保留正文、验收项与关联记录，可随时恢复。
          </p>
        ) : null}
      </div>
    );
  }

  if (intent === "delete_workspace") {
    const warnings: string[] = Array.isArray(preview.warnings)
      ? (preview.warnings as string[])
      : [];
    const repoAliases: string[] = Array.isArray(preview.repository_aliases)
      ? (preview.repository_aliases as string[])
      : [];
    const mountedHere = Boolean(preview.mounted_here);
    const requiresConfirmation = Boolean(preview.requires_confirmation) && warnings.length > 0;
    return (
      <div className="chat-card-form">
        {!inTaskPlan ? (
          <>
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
            {repoAliases.length > 0 ? (
              <p className="chat-card-meta">包含仓库：{repoAliases.join("、")}</p>
            ) : null}
          </>
        ) : null}
        {mountedHere ? (
          <>
            <p className="chat-card-meta">
              本机目录：<code>{String(preview.local_path || "")}</code>
            </p>
            {!inTaskPlan ? (
              <p className="chat-card-meta">
                默认仅移除当前电脑的本机副本（保留共享定义与其他电脑副本）。
              </p>
            ) : null}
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
              当前电脑无该 Workspace 的本机副本，确认后将直接删除 Workspace 定义记录（不可恢复）。
            </span>
          </div>
        )}
        {requiresConfirmation ? (
          <div className="chat-card-warning-box" role="alert">
            <div className="chat-card-warning-head">
              <AlertTriangle size={14} />
              <strong>发现本地变更风险，需要二次确认</strong>
            </div>
            <ul>
              {warnings.map((warning, idx) => (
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
    );
  }

  if (intent === "save_repo_summary") {
    const terms = Array.isArray(payload.match_terms) ? (payload.match_terms as string[]) : [];
    return (
      <div className="chat-card-form">
        <p className="chat-card-meta">
          仓库：<code>{String(payload.alias || preview.alias || "")}</code>
          {preview.head_sha ? (
            <>
              {" "}
              · HEAD <code>{String(preview.head_sha)}</code>
            </>
          ) : null}
          {typeof preview.entity_count === "number" ? ` · 扫描实体 ${preview.entity_count} 个` : ""}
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
          <MatchTermsInput
            terms={terms}
            disabled={!editable || busy}
            onChange={(nextTerms) => setPayload((c) => ({ ...c, match_terms: nextTerms }))}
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
    );
  }

  if (intent === "save_push_plan") {
    return (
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
              onChange={(event) => setPayload((c) => ({ ...c, project_name: event.target.value }))}
            />
          </label>
          <label>
            版本类型
            <input
              value={String(payload.version_type || "小版本")}
              disabled={!editable || busy}
              onChange={(event) => setPayload((c) => ({ ...c, version_type: event.target.value }))}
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
    );
  }

  return null;
}
