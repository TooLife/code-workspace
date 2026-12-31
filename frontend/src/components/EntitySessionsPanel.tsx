import { MessageSquare, Plus, RefreshCw, Sparkles, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link, useNavigate } from "react-router-dom";
import {
  useChatTopicDetail,
  useDeleteChatSessionLink,
  useGenerateChatTopicDigest,
  type TopicEntityType,
  type TopicRelationKind,
} from "../api/chat.ts";
import { buildChatHandoffState } from "../lib/agent-handoff.ts";
import { ChatMarkdown } from "../pages/chat/ChatMarkdown.tsx";
import "../styles/topic-aggregation.css";

const ENTITY_TYPE_TEXT: Record<TopicEntityType, string> = {
  workspace: "工作台",
  requirement: "需求",
  release: "版本",
  repository: "仓库",
};

const RELATION_TEXT: Record<TopicRelationKind, string> = {
  artifact: "产出",
  manual: "手动",
  mentioned: "提及",
};

function formatTimeShort(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getMonth() + 1}/${date.getDate()} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export function EntitySessionsDrawer({
  open,
  entityType,
  entityId,
  entityLabel,
  onClose,
}: {
  open: boolean;
  entityType: TopicEntityType;
  entityId: string;
  entityLabel: string;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const detailQuery = useChatTopicDetail(entityType, entityId, open);
  const generateDigest = useGenerateChatTopicDigest();
  const deleteLink = useDeleteChatSessionLink();
  const autoTriggeredKeyRef = useRef<string>("");

  const detail = detailQuery.data;
  const sessionCount = detail?.session_count ?? 0;

  // 按用户确认的默认行为：打开主题汇总时若发现 missing / stale，自动静默触发客户端 compact 汇总。
  useEffect(() => {
    if (!open || !detail || sessionCount === 0) return;
    if (detail.digest_status === "fresh") return;
    if (generateDigest.isPending) return;
    const triggerKey = `${entityType}:${entityId}:${detail.source_fingerprint}`;
    if (autoTriggeredKeyRef.current === triggerKey) return;
    autoTriggeredKeyRef.current = triggerKey;
    generateDigest.mutate({ entityType, entityId });
  }, [open, detail, sessionCount, entityType, entityId, generateDigest]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open || typeof document === "undefined") return null;

  const displayLabel = detail?.entity_label || entityLabel || entityId;
  const digestStatus = detail?.digest_status || "missing";
  const isGenerating = generateDigest.isPending;

  const relationBySession = new Map<string, TopicRelationKind>();
  for (const item of detail?.source_sessions ?? []) {
    relationBySession.set(item.session_id, item.relation_kind);
  }

  return createPortal(
    <div
      className="topic-drawer-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <aside
        className="topic-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={`${ENTITY_TYPE_TEXT[entityType]}「${displayLabel}」的相关会话`}
      >
        <header className="topic-drawer-header">
          <div className="topic-drawer-title-group">
            <span className="topic-type-badge">{ENTITY_TYPE_TEXT[entityType]}</span>
            <h3>{displayLabel}</h3>
          </div>
          <button
            type="button"
            className="topic-icon-btn"
            aria-label="关闭相关会话面板"
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </header>

        <div className="topic-drawer-body">
          <section className="topic-digest-card" aria-label="跨会话主题汇总">
            <div className="topic-digest-head">
              <div className="topic-digest-title">
                <Sparkles size={14} aria-hidden="true" />
                <span>主题汇总</span>
                <span className={`topic-status-pill is-${digestStatus}`}>
                  {isGenerating
                    ? "汇总中…"
                    : digestStatus === "fresh"
                      ? "最新"
                      : digestStatus === "stale"
                        ? "待更新"
                        : "未生成"}
                </span>
                {detail?.generated_by === "fallback" ? (
                  <span
                    className="topic-fallback-pill"
                    title="客户端未配置模型或超时，已降级为结构化摘录"
                  >
                    结构摘录
                  </span>
                ) : null}
              </div>
              <button
                type="button"
                className="topic-refresh-btn"
                disabled={isGenerating || sessionCount === 0}
                onClick={() => {
                  autoTriggeredKeyRef.current = `${entityType}:${entityId}:manual:${Date.now()}`;
                  generateDigest.mutate({ entityType, entityId });
                }}
              >
                <RefreshCw size={12} className={isGenerating ? "is-spinning" : ""} />
                <span>{detail?.digest_md ? "刷新" : "生成"}</span>
              </button>
            </div>
            {detail?.digest_md ? (
              <div className="topic-digest-content">
                <ChatMarkdown content={detail.digest_md} />
              </div>
            ) : sessionCount === 0 ? (
              <p className="topic-empty-hint">
                暂无关联会话。点击下方按钮发起围绕此{ENTITY_TYPE_TEXT[entityType]}的对话。
              </p>
            ) : isGenerating ? (
              <p className="topic-empty-hint">正在收敛 {sessionCount} 条会话的关键结论…</p>
            ) : (
              <p className="topic-empty-hint">点击「生成」收敛 {sessionCount} 条会话的全貌。</p>
            )}
          </section>

          <section className="topic-sessions-section" aria-label="关联会话列表">
            <div className="topic-section-head">
              <span>关联会话（{sessionCount}）</span>
            </div>
            {detailQuery.isLoading ? (
              <p className="topic-empty-hint">加载中…</p>
            ) : detail && detail.sessions.length > 0 ? (
              <div className="topic-session-list">
                {detail.sessions.map((session) => {
                  const relation = relationBySession.get(session.id) || "mentioned";
                  const otherLinks = (session.links ?? []).filter(
                    (lnk) => !(lnk.entity_type === entityType && lnk.entity_id === entityId),
                  );
                  return (
                    <div key={session.id} className="topic-session-item">
                      <Link
                        className="topic-session-link"
                        to={`/chat/${session.id}`}
                        onClick={onClose}
                      >
                        <div className="topic-session-row-top">
                          <MessageSquare size={13} aria-hidden="true" />
                          <strong className="topic-session-title">{session.title}</strong>
                          <span className={`topic-relation-pill is-${relation}`}>
                            {RELATION_TEXT[relation]}
                          </span>
                        </div>
                        <div className="topic-session-meta">
                          <span>
                            {formatTimeShort(session.last_message_at || session.updated_at)}
                          </span>
                          {otherLinks.length > 0 ? (
                            <span className="topic-cross-links">
                              还涉及{" "}
                              {otherLinks
                                .slice(0, 2)
                                .map((l) => l.entity_label)
                                .join("、")}
                              {otherLinks.length > 2 ? ` 等${otherLinks.length}项` : ""}
                            </span>
                          ) : null}
                        </div>
                      </Link>
                      <button
                        type="button"
                        className="topic-unlink-btn"
                        title="解除此会话与当前对象的关联"
                        aria-label={`解除关联 ${session.title}`}
                        onClick={() =>
                          deleteLink.mutate({
                            sessionId: session.id,
                            entityType,
                            entityId,
                          })
                        }
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="topic-empty-hint">
                还没有关联到此{ENTITY_TYPE_TEXT[entityType]}的会话。
              </p>
            )}
          </section>
        </div>

        <footer className="topic-drawer-footer">
          <button
            type="button"
            className="topic-new-chat-btn"
            onClick={() => {
              onClose();
              navigate("/chat", {
                state: buildChatHandoffState({
                  prefillMentions: [{ type: entityType, id: entityId, label: displayLabel }],
                }),
              });
            }}
          >
            <Plus size={14} />
            <span>围绕此{ENTITY_TYPE_TEXT[entityType]}新建对话</span>
          </button>
        </footer>
      </aside>
    </div>,
    document.body,
  );
}

/**
 * 通用轻量触发按钮：可放在需求、工作台、版本、仓库任意详情页或卡片操作区。
 */
export function EntitySessionsButton({
  entityType,
  entityId,
  entityLabel,
  count,
  compact = false,
}: {
  entityType: TopicEntityType;
  entityId: string;
  entityLabel: string;
  count?: number;
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className={`topic-trigger-btn${compact ? " is-compact" : ""}`}
        title={`查看与「${entityLabel}」相关的会话与自动汇总`}
        onClick={(event) => {
          event.stopPropagation();
          setOpen(true);
        }}
      >
        <MessageSquare size={compact ? 12 : 14} aria-hidden="true" />
        <span>会话{typeof count === "number" && count > 0 ? ` ${count}` : ""}</span>
      </button>
      <EntitySessionsDrawer
        open={open}
        entityType={entityType}
        entityId={entityId}
        entityLabel={entityLabel}
        onClose={() => setOpen(false)}
      />
    </>
  );
}
