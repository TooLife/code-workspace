import { AlertTriangle, Archive, ExternalLink, FolderKanban, Send } from "lucide-react";
import type { Dispatch, SetStateAction } from "react";
import type { ChatActionCard } from "../../api/chat.ts";

type DiffChange = {
  field: string;
  label: string;
  before: string;
  after: string;
};

type GroupMemberItem = {
  repository_id: string;
  alias: string;
  is_primary: boolean;
};

type ArchiveReqItem = {
  key: string;
  title: string;
  workspace_slug?: string;
};

const IDE_CHOICES = [
  { id: "cursor-agent", label: "Cursor Agent" },
  { id: "grok-build", label: "Grok Build" },
  { id: "grok-cli", label: "Grok Build 终端" },
  { id: "vscode", label: "VS Code" },
  { id: "idea", label: "IntelliJ IDEA" },
  { id: "codex", label: "Codex" },
  { id: "claude", label: "Claude Code App" },
  { id: "opencode", label: "OpenCode App" },
  { id: "antigravity", label: "Antigravity Agent" },
];

export type ChatWorkflowActionFormsProps = {
  intent: ChatActionCard["intent"];
  payload: Record<string, unknown>;
  preview: Record<string, unknown>;
  editable: boolean;
  busy: boolean;
  setPayload: Dispatch<SetStateAction<Record<string, unknown>>>;
};

export function ChatWorkflowActionForms({
  intent,
  payload,
  preview,
  editable,
  busy,
  setPayload,
}: ChatWorkflowActionFormsProps) {
  if (intent === "open_workspace_tool") {
    const ide = String(payload.ide || "cursor-agent");
    const directory = String(preview.directory || "");
    const repoAlias = String(payload.repository_alias || preview.repository_alias || "");
    return (
      <div className="chat-card-form">
        <div className="chat-card-grid">
          <label>
            目标 Workspace
            <input
              value={String(payload.workspace_slug || preview.workspace_slug || "")}
              disabled
            />
          </label>
          <label>
            打开工具
            <select
              aria-label="打开工具"
              value={ide}
              disabled={!editable || busy}
              onChange={(event) => setPayload((c) => ({ ...c, ide: event.target.value }))}
            >
              {IDE_CHOICES.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>
        </div>
        {repoAlias ? (
          <p className="chat-card-meta">
            目标仓库子目录：<code>{repoAlias}</code>
          </p>
        ) : null}
        {directory ? (
          <p className="chat-card-meta">
            本机路径：<code>{directory}</code>
          </p>
        ) : null}
      </div>
    );
  }

  if (intent === "archive_release") {
    const reqs: ArchiveReqItem[] = Array.isArray(preview.requirements)
      ? (preview.requirements as ArchiveReqItem[])
      : [];
    const reqCount = typeof preview.requirement_count === "number" ? preview.requirement_count : 0;
    const wsCount = typeof preview.workspace_count === "number" ? preview.workspace_count : 0;
    return (
      <div className="chat-card-form">
        <div className="chat-card-danger-box" role="alert">
          <Archive size={14} />
          <span>
            <strong>归档确认：</strong>
            {String(preview.plan_summary || "归档后版本将进入归档中心，版本号永久冻结。")}
          </span>
        </div>
        <p className="chat-card-meta">
          版本：<code>{String(payload.release_name || preview.release_name || "")}</code>
          {preview.release_date ? ` · 发布日期 ${String(preview.release_date)}` : ""}
          {` · 将随同归档 ${reqCount} 条需求、${wsCount} 个 Workspace`}
        </p>
        {reqs.length > 0 ? (
          <ul className="chat-card-list">
            {reqs.map((req) => (
              <li key={req.key}>
                <code>{req.key}</code> {req.title}
                {req.workspace_slug ? `（${req.workspace_slug}）` : ""}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    );
  }

  if (intent === "send_notification") {
    const kind = payload.kind === "push_plan" ? "push_plan" : "review";
    const isStale = Boolean(preview.stale);
    const alreadySent = Boolean(preview.already_sent);
    const platform = String(preview.platform || "");
    const platformLabel =
      platform === "wecom"
        ? "企业微信"
        : platform === "feishu"
          ? "飞书"
          : platform || "已配置群机器人";
    return (
      <div className="chat-card-form">
        <p className="chat-card-meta">
          <Send size={12} /> 渠道：<strong>{platformLabel}</strong> · 版本：
          <code>{String(payload.release_name || preview.release_name || "")}</code>
          {preview.release_date ? `（${String(preview.release_date)}）` : ""}
        </p>
        {isStale ? (
          <div className="chat-card-danger-box" role="alert">
            <AlertTriangle size={14} />
            <span>审查报告已过期（版本范围或提交已变更），建议重新执行 /staging-review。</span>
          </div>
        ) : null}
        {alreadySent ? (
          <div className="chat-card-danger-box" role="alert">
            <AlertTriangle size={14} />
            <span>该版本已发送过同类通知，请确认是否重复推送到群。</span>
          </div>
        ) : null}
        {kind === "push_plan" ? (
          <label>
            通知内容（可编辑后发送）
            <textarea
              aria-label="通知内容"
              rows={6}
              value={String(payload.content || "")}
              disabled={!editable || busy}
              onChange={(event) => setPayload((c) => ({ ...c, content: event.target.value }))}
            />
          </label>
        ) : (
          <pre className="chat-notify-preview">
            {String(payload.content || preview.content || "")}
          </pre>
        )}
        {isStale && editable ? (
          <label className="chat-card-checkbox">
            <input
              type="checkbox"
              checked={Boolean(payload.confirm_stale)}
              disabled={busy}
              onChange={(event) =>
                setPayload((c) => ({ ...c, confirm_stale: event.target.checked }))
              }
            />
            <span>我已知晓审查报告已过期，仍确认发送</span>
          </label>
        ) : null}
        {alreadySent && editable ? (
          <label className="chat-card-checkbox">
            <input
              type="checkbox"
              checked={Boolean(payload.confirm_repeat)}
              disabled={busy}
              onChange={(event) =>
                setPayload((c) => ({ ...c, confirm_repeat: event.target.checked }))
              }
            />
            <span>确认重复发送该通知</span>
          </label>
        ) : null}
      </div>
    );
  }

  if (intent === "manage_repository_group") {
    const action =
      payload.action === "delete" ? "delete" : payload.action === "update" ? "update" : "create";
    const members: GroupMemberItem[] = Array.isArray(payload.members)
      ? (payload.members as GroupMemberItem[])
      : [];
    const changes: DiffChange[] = Array.isArray(preview.changes)
      ? (preview.changes as DiffChange[])
      : [];
    const memberAliases: string[] = Array.isArray(preview.member_aliases)
      ? (preview.member_aliases as string[])
      : [];

    if (action === "delete") {
      return (
        <div className="chat-card-form">
          <div className="chat-card-danger-box" role="alert">
            <FolderKanban size={14} />
            <span>
              <strong>删除分组：</strong>将删除业务模块分组「
              {String(payload.name || preview.group_name || "")}」，不会删除或影响已登记仓库本身。
            </span>
          </div>
          {memberAliases.length > 0 ? (
            <p className="chat-card-meta">包含仓库：{memberAliases.join("、")}</p>
          ) : null}
        </div>
      );
    }

    return (
      <div className="chat-card-form">
        {changes.length > 0 ? (
          <div className="chat-card-diff">
            {changes.map((c) => (
              <div className="chat-card-diff-row" key={c.field}>
                <span className="chat-card-diff-label">{c.label}</span>
                <span className="chat-card-diff-before">{c.before}</span>
                <span className="chat-card-diff-arrow">→</span>
                <span className="chat-card-diff-after">{c.after}</span>
              </div>
            ))}
          </div>
        ) : null}
        <div className="chat-card-grid">
          <label>
            分组名称
            <input
              aria-label="分组名称"
              value={String(payload.name || "")}
              disabled={!editable || busy}
              onChange={(event) => setPayload((c) => ({ ...c, name: event.target.value }))}
            />
          </label>
          <label>
            说明
            <input
              aria-label="分组说明"
              value={String(payload.description || "")}
              disabled={!editable || busy}
              onChange={(event) => setPayload((c) => ({ ...c, description: event.target.value }))}
            />
          </label>
        </div>
        {members.length > 0 ? (
          <div className="chat-group-members">
            <span className="chat-card-meta">成员仓库（点击切换主/辅角色）：</span>
            <div className="chat-group-member-pills">
              {members.map((member, idx) => (
                <button
                  key={member.repository_id}
                  type="button"
                  className={"chat-group-member-pill" + (member.is_primary ? " is-primary" : "")}
                  disabled={!editable || busy}
                  onClick={() => {
                    const next = members.map((m, i) =>
                      i === idx ? { ...m, is_primary: !m.is_primary } : m,
                    );
                    setPayload((c) => ({ ...c, members: next }));
                  }}
                >
                  <code>{member.alias}</code>
                  <small>{member.is_primary ? "主要" : "辅助"}</small>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <p className="chat-card-meta">暂未指定成员仓库（创建后可在仓库页继续维护）。</p>
        )}
      </div>
    );
  }

  return null;
}

export function WorkflowIntentIcon({ intent }: { intent: ChatActionCard["intent"] }) {
  if (intent === "open_workspace_tool") return <ExternalLink size={15} />;
  if (intent === "archive_release") return <Archive size={15} />;
  if (intent === "send_notification") return <Send size={15} />;
  if (intent === "manage_repository_group") return <FolderKanban size={15} />;
  return null;
}
