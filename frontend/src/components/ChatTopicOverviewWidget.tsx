import {
  ChevronDown,
  ChevronUp,
  Layers,
  Maximize2,
  MessageSquare,
  Plus,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import {
  useChatTopicDetail,
  useGenerateChatTopicDigest,
  type ChatSessionLink,
  type TopicEntityType,
} from "../api/chat.ts";
import { buildChatHandoffState } from "../lib/agent-handoff.ts";
import { ChatMarkdown } from "../pages/chat/ChatMarkdown.tsx";
import { EntitySessionsDrawer } from "./EntitySessionsPanel.tsx";

const VALID_TYPES = new Set<TopicEntityType>([
  "workspace",
  "requirement",
  "release",
  "repository",
]);

const TYPE_LABEL: Record<TopicEntityType, string> = {
  workspace: "工作台",
  requirement: "需求",
  release: "版本",
  repository: "仓库",
};

function parseTopicParam(raw: string | null): {
  entityType: TopicEntityType;
  entityId: string;
} | null {
  if (!raw) return null;
  const idx = raw.indexOf(":");
  if (idx <= 0) return null;
  const entityType = raw.slice(0, idx) as TopicEntityType;
  const entityId = raw.slice(idx + 1).trim();
  if (!VALID_TYPES.has(entityType) || !entityId) return null;
  return { entityType, entityId };
}

function formatShortTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/**
 * 对话页右上角的 Sessions Overview 浮窗（类 Agent Overview 体验）：
 * - 通过主题入口（`?topic=type:id`）进入时自动展开，否则收起为轻量胶囊不打扰单对话；
 * - 聚合展示该主题的 L2 概览摘要（自动增量刷新）与关联会话快速切换列表。
 */
export function ChatTopicOverviewWidget({
  activeSessionId,
  sessionLinks,
}: {
  activeSessionId?: string;
  sessionLinks?: ChatSessionLink[];
}) {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const topicFromUrl = useMemo(
    () => parseTopicParam(searchParams.get("topic")),
    [searchParams],
  );

  const availableLinks = sessionLinks ?? [];
  const selectedTopic = useMemo(() => {
    if (topicFromUrl) return topicFromUrl;
    const first = availableLinks[0];
    if (first) {
      return { entityType: first.entity_type, entityId: first.entity_id };
    }
    return null;
  }, [topicFromUrl, availableLinks]);

  const [expanded, setExpanded] = useState(Boolean(topicFromUrl));
  const [drawerOpen, setDrawerOpen] = useState(false);
  const autoTriggeredKeyRef = useRef("");

  // 当通过主题菜单带着 ?topic=... 跳转进入时，自动展开浮窗
  useEffect(() => {
    if (topicFromUrl) {
      setExpanded(true);
    }
  }, [topicFromUrl?.entityType, topicFromUrl?.entityId]);

  const detailQuery = useChatTopicDetail(
    selectedTopic?.entityType || "",
    selectedTopic?.entityId || "",
    Boolean(selectedTopic),
  );
  const generateDigest = useGenerateChatTopicDigest();

  const detail = detailQuery.data;
  const sessionCount = detail?.session_count ?? 0;

  // 展开且发现汇总 missing / stale 时自动触发客户端 compact 汇总
  useEffect(() => {
    if (!expanded || !selectedTopic || !detail || sessionCount === 0) return;
    if (detail.digest_status === "fresh" || generateDigest.isPending) return;
    const triggerKey = `${selectedTopic.entityType}:${selectedTopic.entityId}:${detail.source_fingerprint}`;
    if (autoTriggeredKeyRef.current === triggerKey) return;
    autoTriggeredKeyRef.current = triggerKey;
    generateDigest.mutate({
      entityType: selectedTopic.entityType,
      entityId: selectedTopic.entityId,
    });
  }, [expanded, selectedTopic, detail, sessionCount, generateDigest]);

  if (!selectedTopic) return null;

  const topicKey = `${selectedTopic.entityType}:${selectedTopic.entityId}`;
  const matchedLink = availableLinks.find(
    (l) => l.entity_type === selectedTopic.entityType && l.entity_id === selectedTopic.entityId,
  );
  const displayLabel = detail?.entity_label || matchedLink?.entity_label || selectedTopic.entityId;
  const isGenerating = generateDigest.isPending;
  const digestStatus = detail?.digest_status || "missing";

  if (!expanded) {
    return (
      <div className="chat-overview-anchor">
        <button
          type="button"
          className="chat-overview-pill"
          title={`展开「${displayLabel}」的 Sessions 概览`}
          onClick={() => setExpanded(true)}
        >
          <Layers size={13} aria-hidden="true" />
          <span className="chat-overview-pill-label">Sessions</span>
          <span className="chat-overview-pill-count">{sessionCount || "…"}</span>
          <ChevronDown size={13} aria-hidden="true" />
        </button>
      </div>
    );
  }

  return (
    <div className="chat-overview-anchor">
      <aside
        className="chat-overview-panel"
        aria-label={`Sessions Overview · ${displayLabel}`}
      >
        <header className="chat-overview-head">
          <div className="chat-overview-head-left">
            <Layers size={13} aria-hidden="true" />
            <span className="chat-overview-brand">Sessions</span>
            <span className="chat-overview-count">{sessionCount}</span>
          </div>
          <div className="chat-overview-head-actions">
            <button
              type="button"
              className="chat-overview-icon-btn"
              title="打开完整主题面板"
              aria-label="打开完整主题面板"
              onClick={() => setDrawerOpen(true)}
            >
              <Maximize2 size={12} />
            </button>
            <button
              type="button"
              className="chat-overview-icon-btn"
              title="收起 Sessions 概览"
              aria-label="收起 Sessions 概览"
              onClick={() => setExpanded(false)}
            >
              <ChevronUp size={14} />
            </button>
          </div>
        </header>

        <div className="chat-overview-topic-meta">
          <span className="topic-type-badge">{TYPE_LABEL[selectedTopic.entityType]}</span>
          <strong className="chat-overview-topic-title" title={displayLabel}>
            {displayLabel}
          </strong>
        </div>

        {availableLinks.length > 1 ? (
          <div className="chat-overview-topic-switcher" aria-label="切换关联主题">
            {availableLinks.slice(0, 5).map((lnk) => {
              const key = `${lnk.entity_type}:${lnk.entity_id}`;
              const isSelected = key === topicKey;
              return (
                <button
                  key={key}
                  type="button"
                  className={"chat-overview-switch-chip" + (isSelected ? " is-active" : "")}
                  title={`${TYPE_LABEL[lnk.entity_type]} · ${lnk.entity_label}`}
                  onClick={() => {
                    const next = new URLSearchParams(searchParams);
                    next.set("topic", key);
                    setSearchParams(next, { replace: true });
                  }}
                >
                  {lnk.entity_label}
                </button>
              );
            })}
          </div>
        ) : null}

        <section className="chat-overview-digest" aria-label="主题概览">
          <div className="chat-overview-digest-bar">
            <span className="chat-overview-digest-title">
              <Sparkles size={11} aria-hidden="true" />
              <span>Overview</span>
              <span className={`topic-status-pill is-${digestStatus}`}>
                {isGenerating
                  ? "汇总中…"
                  : digestStatus === "fresh"
                    ? "最新"
                    : digestStatus === "stale"
                      ? "待更新"
                      : "未生成"}
              </span>
            </span>
            <button
              type="button"
              className="chat-overview-icon-btn"
              title="刷新主题概览"
              aria-label="刷新主题概览"
              disabled={isGenerating || sessionCount === 0}
              onClick={() => {
                autoTriggeredKeyRef.current = `${topicKey}:manual:${Date.now()}`;
                generateDigest.mutate({
                  entityType: selectedTopic.entityType,
                  entityId: selectedTopic.entityId,
                });
              }}
            >
              <RefreshCw size={11} className={isGenerating ? "is-spinning" : ""} />
            </button>
          </div>
          {detail?.digest_md ? (
            <div className="chat-overview-digest-body">
              <ChatMarkdown content={detail.digest_md} />
            </div>
          ) : (
            <p className="chat-overview-empty">
              {isGenerating
                ? `正在收敛 ${sessionCount} 条会话的关键结论…`
                : "暂无概览内容，点击刷新自动生成。"}
            </p>
          )}
        </section>

        <section className="chat-overview-sessions" aria-label="主题相关会话">
          <div className="chat-overview-sessions-list">
            {detail?.sessions.map((session) => {
              const isCurrent = session.id === activeSessionId;
              return (
                <Link
                  key={session.id}
                  to={`/chat/${session.id}?topic=${encodeURIComponent(topicKey)}`}
                  className={
                    "chat-overview-session-item" + (isCurrent ? " is-current" : "")
                  }
                  title={session.title}
                >
                  <MessageSquare size={12} aria-hidden="true" />
                  <span className="chat-overview-session-title">{session.title}</span>
                  <small className="chat-overview-session-time">
                    {formatShortTime(session.last_message_at || session.updated_at)}
                  </small>
                </Link>
              );
            })}
          </div>
        </section>

        {activeSessionId ? (
          <footer className="chat-overview-foot">
            <button
              type="button"
              className="chat-overview-new-btn"
              onClick={() =>
                navigate("/chat?topic=" + encodeURIComponent(topicKey), {
                  state: buildChatHandoffState({
                    prefillMentions: [
                      {
                        type: selectedTopic.entityType,
                        id: selectedTopic.entityId,
                        label: displayLabel,
                      },
                    ],
                  }),
                })
              }
            >
              <Plus size={12} />
              <span>围绕此主题新建对话</span>
            </button>
          </footer>
        ) : null}
      </aside>

      <EntitySessionsDrawer
        open={drawerOpen}
        entityType={selectedTopic.entityType}
        entityId={selectedTopic.entityId}
        entityLabel={displayLabel}
        onClose={() => setDrawerOpen(false)}
      />
    </div>
  );
}
