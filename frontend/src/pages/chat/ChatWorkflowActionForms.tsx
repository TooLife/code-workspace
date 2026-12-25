import {
  AlertTriangle,
  Archive,
  ArrowUpCircle,
  Database,
  ExternalLink,
  FolderKanban,
  Plug,
  Send,
  UserCog,
  Users,
} from "lucide-react";
import type { Dispatch, SetStateAction } from "react";
import type { ChatActionCard } from "../../api/chat.ts";
import {
  MANAGED_CLI_PERMISSION_OPTIONS,
  sortToolsByAvailability,
  useLocalSettings,
  type ManagedCliPermissionMode,
} from "../../api/local.ts";
import {
  ChatCollaborationActionCards,
  CollaborationIntentIcon,
} from "./ChatCollaborationActionCards.tsx";
import { ChatDispatchWorkersForm } from "./ChatOrchestrationActionCard.tsx";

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

const CLI_TOOL_IDS = new Set([
  "claudecode-cli",
  "codex-cli",
  "cursor-cli",
  "opencode-cli",
  "grok-cli",
]);

const IDE_CHOICES = [
  { id: "cursor-agent", label: "Cursor Agent" },
  { id: "grok-build", label: "Grok Build" },
  { id: "grok-cli", label: "Grok Build 终端" },
  { id: "claudecode-cli", label: "Claude Code 终端" },
  { id: "codex-cli", label: "Codex 终端" },
  { id: "cursor-cli", label: "Cursor CLI" },
  { id: "opencode-cli", label: "OpenCode 终端" },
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
  const localSettings = useLocalSettings();
  if (intent === "open_workspace_tool") {
    const orderedIdeChoices = sortToolsByAvailability(
      IDE_CHOICES,
      localSettings.data?.toolAvailability,
    );
    const defaultIde = orderedIdeChoices.find((opt) => opt.available)?.id || "cursor-agent";
    const ide = String(payload.ide || defaultIde);
    const selectedChoice = orderedIdeChoices.find((opt) => opt.id === ide);
    const isCliTool = CLI_TOOL_IDS.has(ide);
    const runMode = isCliTool && payload.run_mode === "managed" ? "managed" : "interactive";
    const injectPrompt = isCliTool && Boolean(payload.inject_prompt);
    const directory = String(preview.directory || "");
    const repoAlias = String(payload.repository_alias || preview.repository_alias || "");
    const writeHandoff = Boolean(payload.write_handoff_brief);
    const handoffFile = String(preview.handoff_filename || ".cwm-handoff.md");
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
              onChange={(event) => {
                const nextIde = event.target.value;
                const nextCli = CLI_TOOL_IDS.has(nextIde);
                setPayload((c) => ({
                  ...c,
                  ide: nextIde,
                  run_mode: nextCli ? c.run_mode || "interactive" : "interactive",
                  inject_prompt: nextCli ? (c.inject_prompt ?? true) : false,
                }));
              }}
            >
              {orderedIdeChoices.map((opt) => (
                <option key={opt.id} value={opt.id} disabled={!opt.available}>
                  {opt.available ? opt.label : `${opt.label}（本机未安装）`}
                </option>
              ))}
            </select>
          </label>
        </div>
        {selectedChoice && !selectedChoice.available ? (
          <p className="chat-card-meta" role="status">
            当前所选工具在本机未检测到，建议切换为上方已安装工具，或前往设置页配置命令路径。
          </p>
        ) : null}
        {isCliTool ? (
          <div className="chat-card-grid">
            <label>
              CLI 执行方式
              <select
                aria-label="CLI 执行方式"
                value={runMode}
                disabled={!editable || busy}
                onChange={(event) =>
                  setPayload((c) => ({
                    ...c,
                    run_mode: event.target.value === "managed" ? "managed" : "interactive",
                    ...(event.target.value === "managed" && !c.permission_mode
                      ? { permission_mode: "edit" }
                      : {}),
                  }))
                }
              >
                <option value="interactive">交互终端打开（免复制注入开局指令）</option>
                <option value="managed">本机后台托管运行（结构化流式 + Diff 验收）</option>
              </select>
            </label>
            {runMode === "managed" ? (
              <label>
                托管权限档位
                <select
                  aria-label="托管权限档位"
                  value={
                    payload.permission_mode === "plan" ||
                    payload.permission_mode === "edit" ||
                    payload.permission_mode === "auto"
                      ? (payload.permission_mode as ManagedCliPermissionMode)
                      : "edit"
                  }
                  disabled={!editable || busy}
                  onChange={(event) =>
                    setPayload((c) => ({
                      ...c,
                      permission_mode: event.target.value as ManagedCliPermissionMode,
                    }))
                  }
                >
                  {MANAGED_CLI_PERMISSION_OPTIONS.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
          </div>
        ) : null}
        {isCliTool && runMode === "managed" && payload.permission_mode === "auto" ? (
          <p className="cli-auto-warning" role="status">
            高危提示：全自动高权限（auto）将跳过 CLI
            权限审批并直接修改文件与执行命令，请确认在隔离分支中运行。
          </p>
        ) : null}
        <label className="chat-card-checkbox">
          <input
            type="checkbox"
            checked={writeHandoff}
            disabled={!editable || busy}
            onChange={(event) =>
              setPayload((c) => ({ ...c, write_handoff_brief: event.target.checked }))
            }
          />
          <span>
            启动前写入 <code>{handoffFile}</code> 研发上下文交接简报（需求正文、验收项与仓库画像）
          </span>
        </label>
        {isCliTool && runMode === "interactive" ? (
          <label className="chat-card-checkbox">
            <input
              type="checkbox"
              checked={injectPrompt}
              disabled={!editable || busy}
              onChange={(event) =>
                setPayload((c) => ({ ...c, inject_prompt: event.target.checked }))
              }
            />
            <span>免复制自动把开局提示词 / 任务指令直接注入 CLI 启动参数</span>
          </label>
        ) : null}
        {!isCliTool ? (
          <p className="chat-card-meta">
            启动桌面 GUI 时会自动把开局指令写入剪贴板（切到目标窗口 <code>⌘V</code> /{" "}
            <code>Ctrl+V</code> 即可发送）。
          </p>
        ) : null}
        {writeHandoff || !isCliTool || (isCliTool && runMode === "managed") ? (
          <label>
            {runMode === "managed"
              ? "托管运行任务指令"
              : !isCliTool
                ? "GUI 开局对话指令 / 交接说明（选填）"
                : "交接补充说明（选填）"}
            <input
              aria-label="交接补充说明"
              value={String(payload.handoff_note || "")}
              disabled={!editable || busy}
              placeholder="例如：优先核查价格计算入口并补齐回归单测"
              onChange={(event) => setPayload((c) => ({ ...c, handoff_note: event.target.value }))}
            />
          </label>
        ) : null}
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

  if (intent === "call_mcp_tool") {
    const serverName = String(
      payload.server_name || preview.server_name || payload.server_id || "",
    );
    const toolName = String(payload.tool_name || preview.tool_name || "");
    const description = String(preview.description || "");
    const argsJson = JSON.stringify(payload.arguments ?? {}, null, 2);
    return (
      <div className="chat-card-form">
        <p className="chat-card-meta">
          MCP 服务器：<strong>{serverName}</strong> · 工具：<code>{toolName}</code>
        </p>
        {description ? <p className="chat-card-meta">{description}</p> : null}
        <label>
          调用参数（JSON，可核对或编辑）
          <textarea
            aria-label="MCP 工具参数"
            rows={4}
            defaultValue={argsJson}
            disabled={!editable || busy}
            onBlur={(event) => {
              try {
                const parsed = JSON.parse(event.target.value || "{}");
                if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                  setPayload((c) => ({ ...c, arguments: parsed }));
                }
              } catch {
                // keep previous valid JSON
              }
            }}
          />
        </label>
      </div>
    );
  }

  if (intent === "upsert_mcp_server") {
    const id = String(payload.id || preview.id || "");
    const name = String(payload.name || preview.name || id);
    const transport = payload.transport === "http" ? "http" : "stdio";
    const commandPreview =
      transport === "stdio"
        ? [
            String(payload.command || ""),
            ...(Array.isArray(payload.args) ? payload.args.map(String) : []),
          ]
            .filter(Boolean)
            .join(" ")
        : String(payload.url || "");
    const maskedEnv =
      preview.masked_env && typeof preview.masked_env === "object"
        ? (preview.masked_env as Record<string, string>)
        : {};
    const maskedHeaders =
      preview.masked_headers && typeof preview.masked_headers === "object"
        ? (preview.masked_headers as Record<string, string>)
        : {};
    const maskedPairs = Object.entries(transport === "stdio" ? maskedEnv : maskedHeaders);
    return (
      <div className="chat-card-form">
        <p className="chat-card-meta">
          标识：<code>{id}</code> · 协议：<code>{transport}</code> ·{" "}
          {Boolean(preview.is_update) ? "更新已有配置" : "新增本机 MCP Server"}
        </p>
        <div className="chat-card-grid">
          <label>
            展示名称
            <input
              aria-label="MCP 展示名称"
              value={name}
              disabled={!editable || busy}
              onChange={(event) => setPayload((c) => ({ ...c, name: event.target.value }))}
            />
          </label>
          <label>
            写工具审批策略
            <select
              aria-label="MCP 审批策略"
              value={String(payload.approval_policy || "always_confirm_writes")}
              disabled={!editable || busy}
              onChange={(event) =>
                setPayload((c) => ({ ...c, approval_policy: event.target.value }))
              }
            >
              <option value="always_confirm_writes">只读直执，写工具需确认（推荐）</option>
              <option value="confirm_all">全部工具调用前均需确认</option>
              <option value="auto_readonly">所有只读工具自动执行</option>
            </select>
          </label>
        </div>
        {commandPreview ? (
          <p className="chat-card-meta">
            {transport === "stdio" ? "启动命令：" : "服务地址："}
            <code>{commandPreview}</code>
          </p>
        ) : null}
        {maskedPairs.length > 0 ? (
          <p className="chat-card-meta">
            {transport === "stdio" ? "环境变量：" : "请求头："}
            {maskedPairs.map(([k, v]) => `${k}=${v}`).join(" · ")}
          </p>
        ) : null}
      </div>
    );
  }

  if (intent === "archive_release") {
    const deferred = Boolean(preview.deferred_preview);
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
            <strong>{deferred ? "延迟影响预览：" : "归档确认："}</strong>
            {String(preview.plan_summary || "归档后版本将进入归档中心，版本号永久冻结。")}
          </span>
        </div>
        <p className="chat-card-meta">
          版本：<code>{String(payload.release_name || preview.release_name || "")}</code>
          {preview.release_date ? ` · 发布日期 ${String(preview.release_date)}` : ""}
          {deferred
            ? " · 待前置步骤完成后自动计算受影响需求与 Workspace"
            : ` · 将随同归档 ${reqCount} 条需求、${wsCount} 个 Workspace`}
        </p>
        {!deferred && reqs.length > 0 ? (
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

  if (intent === "system_upgrade") {
    const fromVersion = String(preview.from_version || "");
    const targetTag = String(payload.target_tag || preview.target_tag || "");
    const targetCommit = String(preview.target_commit || "");
    const changedFilesCount = Number(preview.changed_files_count || 0);
    const lockfileChanged = Boolean(preview.lockfile_changed);
    const backendChanged = Boolean(preview.backend_changed);
    const backendMode = String(preview.backend_mode || "unknown");
    const backendHint = String(preview.backend_upgrade_hint || "");
    const restartMode = String(preview.restart_mode || "");
    const needsOfflineHandoff = Boolean(preview.needs_offline_handoff);
    const migrations = Array.isArray(preview.migrations)
      ? (preview.migrations as Array<{
          file?: string;
          revision?: string;
          summary?: string;
          destructiveOps?: string[];
          riskLevel?: string;
        }>)
      : [];
    const hasDestructive = Boolean(preview.has_destructive_migration);
    const requiresRemoteSchemaAck = Boolean(preview.requires_remote_schema_ack);
    const activeTasks = (preview.active_tasks || {}) as {
      chatTurns?: number;
      skillJobs?: number;
      managedCliRuns?: number;
      total?: number;
    };
    const activeTotal = Number(activeTasks.total || 0);

    return (
      <div className="chat-card-form">
        <div className="update-impact-chips">
          <span className="settings-chip">
            <code>v{fromVersion}</code> → <code>{targetTag}</code>
            {targetCommit ? ` (${targetCommit})` : ""}
          </span>
          <span className="settings-chip">改动 {changedFilesCount} 个文件</span>
          <span className="settings-chip">依赖锁 {lockfileChanged ? "执行 npm ci" : "无变更"}</span>
          {restartMode ? <span className="settings-chip">托管：{restartMode}</span> : null}
        </div>

        {needsOfflineHandoff ? (
          <p className="chat-card-meta">
            检测到依赖锁文件变更，将自动交由零依赖离线执行器先释放句柄后完成 npm ci
            与构建，再原地重启。
          </p>
        ) : null}

        {migrations.length > 0 ? (
          <div className={"update-migration-box" + (hasDestructive ? " is-danger" : "")}>
            <div className="update-migration-head">
              <Database size={14} />
              <strong>
                包含 {migrations.length} 个数据库表结构迁移（Alembic）
                {hasDestructive ? " · 含高危 DDL" : ""}
              </strong>
            </div>
            <ul className="update-migration-list">
              {migrations.map((item, idx) => (
                <li key={item.file || idx}>
                  <code>{item.revision || item.file}</code>
                  <span>{item.summary || item.file}</span>
                  {Array.isArray(item.destructiveOps) && item.destructiveOps.length > 0 ? (
                    <span className="update-migration-risk">
                      高危：{item.destructiveOps.join("、")}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {backendHint ? <p className="chat-card-meta">{backendHint}</p> : null}

        {backendMode === "local_source" && backendChanged && editable ? (
          <label className="chat-card-checkbox">
            <input
              type="checkbox"
              checked={payload.sync_backend !== false}
              disabled={busy}
              onChange={(event) =>
                setPayload((c) => ({ ...c, sync_backend: event.target.checked }))
              }
            />
            <span>
              同步更新同机源码后端
              {migrations.length > 0
                ? "（先备份并停旧后端 → 单事务执行表结构迁移 → 重启）"
                : "（同步依赖并重启）"}
            </span>
          </label>
        ) : null}

        {requiresRemoteSchemaAck && editable ? (
          <label className="chat-card-checkbox">
            <input
              type="checkbox"
              checked={Boolean(payload.confirm_remote_schema)}
              disabled={busy}
              onChange={(event) =>
                setPayload((c) => ({ ...c, confirm_remote_schema: event.target.checked }))
              }
            />
            <span>
              我已知晓目标版本含表结构迁移，且远程/容器服务端需独立执行 make
              migrate，先升级本机客户端
            </span>
          </label>
        ) : null}

        {activeTotal > 0 && editable ? (
          <label className="chat-card-checkbox">
            <input
              type="checkbox"
              checked={Boolean(payload.force_cancel_active_tasks)}
              disabled={busy}
              onChange={(event) =>
                setPayload((c) => ({ ...c, force_cancel_active_tasks: event.target.checked }))
              }
            />
            <span>当前有 {activeTotal} 个进行中任务，确认中止并立即重启升级</span>
          </label>
        ) : null}
      </div>
    );
  }

  if (intent === "dispatch_workers") {
    return (
      <ChatDispatchWorkersForm
        payload={payload}
        preview={preview}
        editable={editable}
        busy={busy}
        setPayload={setPayload}
      />
    );
  }

  if (
    intent === "create_handoff" ||
    intent === "send_team_reminder" ||
    intent === "start_deploy_watch"
  ) {
    return (
      <ChatCollaborationActionCards
        intent={intent}
        payload={payload}
        preview={preview}
        editable={editable}
        busy={busy}
        setPayload={setPayload}
      />
    );
  }

  return null;
}

export function WorkflowIntentIcon({ intent }: { intent: ChatActionCard["intent"] }) {
  if (intent === "open_workspace_tool") return <ExternalLink size={15} />;
  if (intent === "dispatch_workers") return <Users size={15} />;
  if (intent === "archive_release") return <Archive size={15} />;
  if (intent === "send_notification") return <Send size={15} />;
  if (intent === "manage_repository_group") return <FolderKanban size={15} />;
  if (intent === "call_mcp_tool" || intent === "upsert_mcp_server") return <Plug size={15} />;
  if (intent === "system_upgrade") return <ArrowUpCircle size={15} />;
  if (intent === "configure_user") return <UserCog size={15} />;
  if (
    intent === "create_handoff" ||
    intent === "send_team_reminder" ||
    intent === "start_deploy_watch"
  ) {
    return <CollaborationIntentIcon intent={intent} />;
  }
  return null;
}
