import {
  Activity,
  ArrowRight,
  BookOpen,
  CheckCircle2,
  Clock,
  ExternalLink,
  FileCode2,
  GitBranch,
  MessageSquare,
  Send,
  Sparkles,
  XCircle,
} from "lucide-react";
import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { ApiClientError } from "../../api/client.ts";
import {
  useAcceptAndPrepareHandoff,
  useHandoffAction,
  type AcceptAndPrepareHandoffResult,
  type AgentHandoff,
  type HandoffStatus,
} from "../../api/collaboration.ts";
import type { WorkspaceDefinition } from "../../api/types.ts";
import { formatStamp, notify } from "../../components/Ui.tsx";
import { buildChatHandoffState } from "../../lib/agent-handoff.ts";
import { stageIntoQuickDock } from "../../lib/chat-draft-store.ts";

const STATUS_META: Record<HandoffStatus, { label: string; cls: string }> = {
  waiting_deploy: { label: "等待部署解锁", cls: "is-waiting" },
  pending: { label: "待签收", cls: "is-pending" },
  accepted: { label: "已签收联调", cls: "is-accepted" },
  changes_requested: { label: "待上游补充", cls: "is-changes" },
  completed: { label: "已闭环", cls: "is-completed" },
  cancelled: { label: "已取消", cls: "is-cancelled" },
};

export function HandoffCard({
  handoff,
  currentMember,
  workspaces,
  mountedWorkspaceIds,
}: {
  handoff: AgentHandoff;
  currentMember: string;
  workspaces: WorkspaceDefinition[];
  mountedWorkspaceIds: Set<string>;
}) {
  const acceptAndPrepare = useAcceptAndPrepareHandoff();
  const runAction = useHandoffAction();

  const normalizedMe = currentMember.trim().toLowerCase();
  const isRecipient = Boolean(normalizedMe && handoff.to_member.toLowerCase() === normalizedMe);
  const isSender = Boolean(normalizedMe && handoff.from_member.toLowerCase() === normalizedMe);

  const candidateWorkspaces = useMemo(() => {
    const active = workspaces.filter((ws) => !ws.archived_at);
    return [...active].sort((a, b) => {
      const aMounted = mountedWorkspaceIds.has(a.id) ? 1 : 0;
      const bMounted = mountedWorkspaceIds.has(b.id) ? 1 : 0;
      const aMine = normalizedMe && (a.owner || "").toLowerCase() === normalizedMe ? 1 : 0;
      const bMine = normalizedMe && (b.owner || "").toLowerCase() === normalizedMe ? 1 : 0;
      return bMounted * 2 + bMine - (aMounted * 2 + aMine);
    });
  }, [workspaces, mountedWorkspaceIds, normalizedMe]);

  const defaultTargetWsId = useMemo(() => {
    if (handoff.target_workspace_id) return handoff.target_workspace_id;
    if (handoff.requirement_id) {
      const matched = candidateWorkspaces.find(
        (ws) => ws.requirement_id === handoff.requirement_id && mountedWorkspaceIds.has(ws.id),
      );
      if (matched) return matched.id;
    }
    const firstMountedMine = candidateWorkspaces.find(
      (ws) =>
        mountedWorkspaceIds.has(ws.id) &&
        (!normalizedMe || (ws.owner || "").toLowerCase() === normalizedMe),
    );
    return firstMountedMine?.id || "";
  }, [
    handoff.target_workspace_id,
    handoff.requirement_id,
    candidateWorkspaces,
    mountedWorkspaceIds,
    normalizedMe,
  ]);

  const [selectedWsId, setSelectedWsId] = useState(defaultTargetWsId);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [feedbackNote, setFeedbackNote] = useState("");
  const [prepared, setPrepared] = useState<AcceptAndPrepareHandoffResult | null>(null);

  const statusMeta = STATUS_META[handoff.status] ?? {
    label: handoff.status,
    cls: "is-cancelled",
  };
  const repos = handoff.payload?.repositories ?? [];
  const wikiLinks = handoff.payload?.wiki_links ?? [];
  const checklist = handoff.payload?.checklist ?? [];
  const busy = acceptAndPrepare.isPending || runAction.isPending;

  function handleAcceptAndPrepare() {
    acceptAndPrepare.mutate(
      {
        handoffId: handoff.id,
        targetWorkspaceId: selectedWsId || undefined,
      },
      {
        onSuccess: (res) => {
          setPrepared(res);
          notify(
            res.brief
              ? `已签收交付并写入 ${res.brief.filename}，可直接进入 /chat 或外部工具接力`
              : "已签收交付单，可直接进入 /chat 开始下游联调",
            "success",
          );
        },
        onError: (err) => {
          notify(err instanceof ApiClientError ? err.message : "签收交付单失败", "error");
        },
      },
    );
  }

  function handleSimpleAction(
    action: "request_changes" | "complete" | "deliver_now" | "cancel",
    note = "",
  ) {
    runAction.mutate(
      { handoffId: handoff.id, action, note },
      {
        onSuccess: () => {
          setFeedbackOpen(false);
          setFeedbackNote("");
          const msgMap = {
            request_changes: "已通知上游成员补充信息",
            complete: "已将交付单标记为闭环",
            deliver_now: "已提前放行交付并通知接收方",
            cancel: "已撤销该交付单",
          };
          notify(msgMap[action], "success");
        },
        onError: (err) => {
          notify(err instanceof ApiClientError ? err.message : "操作失败", "error");
        },
      },
    );
  }

  function openInChat(prefillText?: string) {
    const targetWs = candidateWorkspaces.find(
      (ws) => ws.id === (selectedWsId || handoff.target_workspace_id),
    );
    const prefillMentions: Array<{
      type: "workspace" | "requirement";
      id: string;
      label: string;
    }> = [];
    if (targetWs) {
      prefillMentions.push({ type: "workspace", id: targetWs.id, label: targetWs.slug });
    }
    if (handoff.requirement_id && handoff.requirement_key) {
      prefillMentions.push({
        type: "requirement",
        id: handoff.requirement_id,
        label: `${handoff.requirement_key} ${handoff.requirement_title}`.trim(),
      });
    }
    const prompt =
      prefillText ||
      handoff.payload?.downstream_prompt ||
      `我已签收来自 ${handoff.from_display_name || handoff.from_member} 的交付单「${handoff.title}」，请结合上游交付摘要与本机代码帮我推进联调与下游开发。`;
    stageIntoQuickDock(
      buildChatHandoffState({
        prefillInput: prompt,
        prefillMentions,
      }),
    );
  }

  return (
    <article
      className={`collab-handoff-card ${statusMeta.cls}`}
      aria-label={`交付单：${handoff.title}`}
    >
      <header className="collab-handoff-head">
        <div className="collab-handoff-title-block">
          <div className="collab-handoff-route">
            <span className="collab-member-chip">
              {handoff.from_display_name || handoff.from_member}
            </span>
            <ArrowRight size={13} />
            <span className="collab-member-chip is-target">
              {handoff.to_display_name || handoff.to_member}
            </span>
            {handoff.requirement_id && handoff.requirement_key ? (
              <Link className="collab-req-chip" to={`/requirements/${handoff.requirement_id}`}>
                <code>{handoff.requirement_key}</code>
                <span>{handoff.requirement_title}</span>
              </Link>
            ) : null}
          </div>
          <h3>{handoff.title}</h3>
        </div>
        <div className="collab-handoff-head-right">
          <span className={`collab-status-pill ${statusMeta.cls}`}>
            {handoff.status === "waiting_deploy" ? <Clock size={12} /> : null}
            {handoff.status === "completed" || handoff.status === "accepted" ? (
              <CheckCircle2 size={12} />
            ) : null}
            {handoff.status === "cancelled" ? <XCircle size={12} /> : null}
            <span>{statusMeta.label}</span>
          </span>
          <time className="collab-time">{formatStamp(handoff.created_at)}</time>
        </div>
      </header>

      {handoff.deploy_watch ? (
        <div className={`collab-bound-watch is-${handoff.deploy_watch.overall_status}`}>
          <Activity size={13} />
          <span>
            绑定环境部署：<code>{handoff.deploy_watch.repo_alias}</code> (
            {handoff.deploy_watch.environment}) · CI={handoff.deploy_watch.ci_status} · ArgoCD=
            {handoff.deploy_watch.deploy_status}
          </span>
          {handoff.deploy_watch.ci_url ? (
            <a href={handoff.deploy_watch.ci_url} target="_blank" rel="noreferrer">
              构建日志 <ExternalLink size={11} />
            </a>
          ) : null}
          {handoff.deploy_watch.deploy_url ? (
            <a href={handoff.deploy_watch.deploy_url} target="_blank" rel="noreferrer">
              ArgoCD <ExternalLink size={11} />
            </a>
          ) : null}
        </div>
      ) : null}

      {handoff.summary_md ? <p className="collab-handoff-summary">{handoff.summary_md}</p> : null}

      {repos.length > 0 ? (
        <div className="collab-section-block">
          <span className="collab-section-label">
            <GitBranch size={12} /> 涉及仓库与接口契约
          </span>
          <div className="collab-repo-list">
            {repos.map((repo, idx) => (
              <div className="collab-repo-item" key={`${repo.alias}-${idx}`}>
                <div className="collab-repo-item-head">
                  <strong>{repo.alias}</strong>
                  {repo.branch ? (
                    <code className="collab-mono-chip">
                      {repo.branch}
                      {repo.target_branch ? ` → ${repo.target_branch}` : ""}
                    </code>
                  ) : null}
                  {repo.commit_sha ? (
                    <code className="collab-mono-chip">{repo.commit_sha.slice(0, 8)}</code>
                  ) : null}
                </div>
                {repo.api_contracts.length > 0 ? (
                  <ul className="collab-inline-list">
                    {repo.api_contracts.map((item, i) => (
                      <li key={i}>
                        <code>{item}</code>
                      </li>
                    ))}
                  </ul>
                ) : null}
                {repo.changed_files.length > 0 ? (
                  <p className="collab-files-hint">
                    <FileCode2 size={11} />
                    <span>
                      改动文件：{repo.changed_files.slice(0, 4).join("、")}
                      {repo.changed_files.length > 4
                        ? ` 等 ${repo.changed_files.length} 个文件`
                        : ""}
                    </span>
                  </p>
                ) : null}
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {wikiLinks.length > 0 ? (
        <div className="collab-section-block">
          <span className="collab-section-label">
            <BookOpen size={12} /> 文档与 Wiki
          </span>
          <div className="collab-wiki-row">
            {wikiLinks.map((link, idx) => (
              <a
                key={`${link.url}-${idx}`}
                className="collab-wiki-pill"
                href={link.url}
                target="_blank"
                rel="noreferrer"
              >
                <span>{link.title || link.url}</span>
                <ExternalLink size={11} />
              </a>
            ))}
          </div>
        </div>
      ) : null}

      {checklist.length > 0 ? (
        <div className="collab-section-block">
          <span className="collab-section-label">下游联调核对清单</span>
          <ul className="collab-checklist">
            {checklist.map((item, idx) => (
              <li key={idx} className={item.done ? "is-done" : ""}>
                <span>{item.done ? "✓" : "○"}</span>
                <span>{item.text}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {handoff.response_note ? (
        <div className="collab-response-note">
          <strong>最新反馈：</strong>
          <span>{handoff.response_note}</span>
        </div>
      ) : null}

      {prepared ? (
        <div className="collab-prepared-banner" role="status">
          <div className="collab-prepared-copy">
            <CheckCircle2 size={14} />
            <div>
              <strong>已签收并注入本机交接上下文</strong>
              <p>
                {prepared.brief ? (
                  <>
                    已写入 <code>{prepared.brief.path}</code>，本机 Coding Agent 打开即可直接读取。
                  </>
                ) : (
                  "未选择本机已挂载 Workspace，你可以直接进入 /chat 带入上游交付上下文开展联调。"
                )}
              </p>
            </div>
          </div>
          <div className="collab-prepared-actions">
            <button
              type="button"
              className="primary"
              onClick={() => openInChat(prepared.chatPrefillPrompt)}
            >
              <Sparkles size={13} />
              <span>进入 /chat 接力联调</span>
            </button>
            {selectedWsId ? (
              <Link className="button-link" to={`/workspaces/${selectedWsId}`}>
                打开 Workspace 详情 →
              </Link>
            ) : null}
          </div>
        </div>
      ) : null}

      {feedbackOpen ? (
        <div className="collab-feedback-form">
          <label>
            需要上游补充什么（如缺失字段、测试账号或联调报错）
            <textarea
              rows={2}
              value={feedbackNote}
              disabled={busy}
              placeholder="例如：请补充 /api/v2/export 的错误码定义与测试环境账号"
              onChange={(event) => setFeedbackNote(event.target.value)}
            />
          </label>
          <div className="collab-feedback-actions">
            <button type="button" disabled={busy} onClick={() => setFeedbackOpen(false)}>
              取消
            </button>
            <button
              type="button"
              className="primary"
              disabled={busy || !feedbackNote.trim()}
              onClick={() => handleSimpleAction("request_changes", feedbackNote.trim())}
            >
              发送补充请求并 @上游
            </button>
          </div>
        </div>
      ) : null}

      <footer className="collab-handoff-foot">
        {isRecipient &&
        (handoff.status === "pending" ||
          handoff.status === "changes_requested" ||
          handoff.status === "accepted") ? (
          <div className="collab-recipient-bar">
            {candidateWorkspaces.length > 0 ? (
              <label className="collab-ws-select">
                <span>接力 Workspace</span>
                <select
                  aria-label="选择接力 Workspace"
                  value={selectedWsId}
                  disabled={busy}
                  onChange={(event) => setSelectedWsId(event.target.value)}
                >
                  <option value="">仅签收并在 /chat 中接力</option>
                  {candidateWorkspaces.map((ws) => (
                    <option key={ws.id} value={ws.id}>
                      {ws.slug}
                      {mountedWorkspaceIds.has(ws.id) ? "（已挂载本机）" : "（虚拟）"}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            <div className="collab-action-group">
              {handoff.status !== "accepted" ? (
                <button
                  type="button"
                  className="primary"
                  disabled={busy}
                  onClick={handleAcceptAndPrepare}
                >
                  <Sparkles size={13} />
                  <span>
                    {acceptAndPrepare.isPending ? "签收注入中…" : "交给我的 Agent 签收并接力"}
                  </span>
                </button>
              ) : (
                <button
                  type="button"
                  className="primary"
                  disabled={busy}
                  onClick={() => openInChat()}
                >
                  <MessageSquare size={13} />
                  <span>进入 /chat 继续联调</span>
                </button>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={() => setFeedbackOpen((prev) => !prev)}
              >
                要求补充
              </button>
              <button type="button" disabled={busy} onClick={() => handleSimpleAction("complete")}>
                标记闭环
              </button>
            </div>
          </div>
        ) : null}

        {isSender && handoff.status === "waiting_deploy" ? (
          <div className="collab-action-group">
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={() => handleSimpleAction("deliver_now")}
            >
              <Send size={13} />
              <span>不等部署，立即放行交付</span>
            </button>
            <button type="button" disabled={busy} onClick={() => handleSimpleAction("cancel")}>
              撤销交付
            </button>
          </div>
        ) : isSender && (handoff.status === "pending" || handoff.status === "changes_requested") ? (
          <div className="collab-action-group">
            <button type="button" disabled={busy} onClick={() => handleSimpleAction("cancel")}>
              撤销交付
            </button>
          </div>
        ) : null}

        {handoff.missing_im_handles.length > 0 ? (
          <span className="collab-im-warn">
            提示：{handoff.missing_im_handles.join("、")}{" "}
            尚未配置企业微信/飞书账号，群消息已降级为纯文本提示
          </span>
        ) : null}
      </footer>
    </article>
  );
}
