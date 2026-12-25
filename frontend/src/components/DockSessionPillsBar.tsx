import { ChevronDown, MessageSquare, Plus, Sparkles } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useChatSessions } from "../api/chat.ts";
import { buildChatHandoffState } from "../lib/agent-handoff.ts";
import {
  clearQuickDockDraft,
  clearSessionUnreadCompleted,
  setLastActiveSession,
  useChatWorkspaceState,
} from "../lib/chat-draft-store.ts";
import { SessionRunningSpinner, useRunningChatSessions } from "./SessionRunningIndicator.tsx";

/** 单行最多展示的胶囊数：有溢出时让位给右侧「更多 +N」按钮，保证永远严格单行不折行。 */
const MAX_VISIBLE_NO_OVERFLOW = 4;
const MAX_VISIBLE_WITH_OVERFLOW = 3;

type PillSessionItem = {
  id: string;
  title: string;
  running: boolean;
  unread: boolean;
  isActive: boolean;
};

function truncatePillTitle(title: string, maxUnits = 14): string {
  const clean = title.trim() || "新对话";
  let units = 0;
  for (const ch of clean) {
    units += ch.charCodeAt(0) <= 0x7f ? 0.58 : 1;
  }
  if (units <= maxUnits) return clean;
  let out = "";
  let acc = 0;
  const limit = maxUnits - 1;
  for (const ch of clean) {
    const w = ch.charCodeAt(0) <= 0x7f ? 0.58 : 1;
    if (acc + w > limit) break;
    out += ch;
    acc += w;
  }
  return `${out.trimEnd()}…`;
}

/**
 * 底部浮窗正上方的单行多会话玻璃胶囊栏：
 * - 严格单行水平对齐于输入框宽度内（永不折出孤立第二行）；
 * - 超过 4 个会话时稳定显示前 3 个 + 右侧 `更多 +N ▾` 折叠下拉；
 * - 克制的中性/强调语义配色：当前激活态主色高亮、运行中旋转、已完工未读绿点。
 */
export function DockSessionPillsBar() {
  const navigate = useNavigate();
  const chatWorkspace = useChatWorkspaceState();
  const { runningIds } = useRunningChatSessions();
  const sessionsQuery = useChatSessions();
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!moreOpen) return;
    const handleOutside = (event: MouseEvent) => {
      if (!moreRef.current?.contains(event.target as Node)) {
        setMoreOpen(false);
      }
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMoreOpen(false);
    };
    document.addEventListener("mousedown", handleOutside);
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      document.removeEventListener("keydown", handleKey);
    };
  }, [moreOpen]);

  const sessions = useMemo<PillSessionItem[]>(() => {
    const unreadSet = new Set(chatWorkspace.unreadCompletedSessions);
    const activeId = chatWorkspace.lastActiveSession?.id || "";
    const byId = new Map<string, { id: string; title: string; priority: number; order: number }>();
    let seq = 0;

    const upsert = (id: string, title: string, basePriority: number) => {
      const cleanId = id.trim();
      if (!cleanId || cleanId === "__new__") return;
      const cleanTitle = title.trim() || "对话";
      const isRunning = runningIds.has(cleanId);
      const isActive = cleanId === activeId;
      const isUnread = unreadSet.has(cleanId);
      const priority =
        (isRunning ? 400 : 0) + (isActive ? 200 : 0) + (isUnread ? 100 : 0) + basePriority;
      const prev = byId.get(cleanId);
      if (!prev) {
        byId.set(cleanId, { id: cleanId, title: cleanTitle, priority, order: seq++ });
      } else {
        byId.set(cleanId, {
          id: cleanId,
          title: prev.title === "对话" && cleanTitle !== "对话" ? cleanTitle : prev.title,
          priority: Math.max(prev.priority, priority),
          order: prev.order,
        });
      }
    };

    if (chatWorkspace.lastActiveSession) {
      upsert(chatWorkspace.lastActiveSession.id, chatWorkspace.lastActiveSession.title, 50);
    }
    for (const recent of chatWorkspace.dockRecentSessions) {
      upsert(recent.id, recent.title, 30);
    }
    for (const remote of sessionsQuery.data?.items ?? []) {
      upsert(remote.id, remote.title, 10);
    }
    for (const runningId of runningIds) {
      upsert(runningId, "对话中", 60);
    }

    return [...byId.values()]
      .sort((a, b) => b.priority - a.priority || a.order - b.order)
      .slice(0, 16)
      .map((item) => ({
        id: item.id,
        title: item.title,
        running: runningIds.has(item.id),
        unread: unreadSet.has(item.id) && !runningIds.has(item.id),
        isActive: item.id === activeId,
      }));
  }, [
    chatWorkspace.lastActiveSession,
    chatWorkspace.dockRecentSessions,
    chatWorkspace.unreadCompletedSessions,
    runningIds,
    sessionsQuery.data?.items,
  ]);

  if (sessions.length === 0) return null;

  const hasOverflow = sessions.length > MAX_VISIBLE_NO_OVERFLOW;
  const visibleCount = hasOverflow ? MAX_VISIBLE_WITH_OVERFLOW : MAX_VISIBLE_NO_OVERFLOW;
  const visible = sessions.slice(0, visibleCount);
  const overflow = sessions.slice(visibleCount);

  function openSession(item: PillSessionItem) {
    setMoreOpen(false);
    clearSessionUnreadCompleted(item.id);
    setLastActiveSession({ id: item.id, title: item.title });
    const hasPendingDraft = Boolean(
      chatWorkspace.quickDockMentions.length > 0 ||
      chatWorkspace.quickDockInput.trim() ||
      chatWorkspace.quickDockSkillId,
    );
    if (hasPendingDraft) {
      const handoff = buildChatHandoffState({
        ...(chatWorkspace.quickDockInput.trim()
          ? { prefillInput: chatWorkspace.quickDockInput }
          : {}),
        ...(chatWorkspace.quickDockMentions.length > 0
          ? { prefillMentions: [...chatWorkspace.quickDockMentions] }
          : {}),
        ...(chatWorkspace.quickDockSkillId
          ? { prefillSkillId: chatWorkspace.quickDockSkillId }
          : {}),
        ...(chatWorkspace.quickDockWorkerAgents.length > 0
          ? {
              prefillWorkerAgents: [...chatWorkspace.quickDockWorkerAgents],
              prefillPermissionMode: chatWorkspace.quickDockPermissionMode,
              prefillAutoDispatch: chatWorkspace.quickDockAutoDispatch,
            }
          : {}),
      });
      clearQuickDockDraft();
      navigate(`/chat/${item.id}`, { state: handoff });
      return;
    }
    navigate(`/chat/${item.id}`);
  }

  return (
    <div className="glass-session-pills-bar" role="navigation" aria-label="后台与最近对话标签">
      <div className="glass-session-pills-row">
        {visible.map((item) => (
          <button
            key={item.id}
            type="button"
            className={
              "glass-session-pill" +
              (item.isActive ? " is-active" : "") +
              (item.running ? " is-running" : "") +
              (item.unread ? " is-unread" : "")
            }
            title={
              item.running
                ? `${item.title}（后台进行中，点击查看）`
                : item.unread
                  ? `${item.title}（有新回复，点击查看）`
                  : `打开对话：${item.title}`
            }
            onClick={() => openSession(item)}
          >
            {item.running ? (
              <SessionRunningSpinner size={12} />
            ) : item.isActive ? (
              <Sparkles size={12} className="glass-session-pill-icon is-accent" />
            ) : (
              <MessageSquare size={12} className="glass-session-pill-icon" />
            )}
            <span className="glass-session-pill-title">{truncatePillTitle(item.title)}</span>
            {item.running ? (
              <span className="glass-session-pill-state">进行中</span>
            ) : item.unread ? (
              <span className="glass-session-pill-unread" aria-label="已完成未读" />
            ) : null}
          </button>
        ))}

        {overflow.length > 0 ? (
          <div className="glass-session-more-anchor" ref={moreRef}>
            <button
              type="button"
              className={"glass-session-pill is-more" + (moreOpen ? " is-open" : "")}
              aria-expanded={moreOpen}
              aria-haspopup="menu"
              onClick={() => setMoreOpen((v) => !v)}
            >
              <span>更多 +{overflow.length}</span>
              <ChevronDown size={12} />
            </button>

            {moreOpen ? (
              <div className="glass-session-more-popover" role="menu" aria-label="更多最近对话">
                {overflow.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    role="menuitem"
                    className={
                      "glass-session-more-item" +
                      (item.running ? " is-running" : "") +
                      (item.unread ? " is-unread" : "")
                    }
                    onClick={() => openSession(item)}
                  >
                    {item.running ? (
                      <SessionRunningSpinner size={12} />
                    ) : (
                      <MessageSquare size={12} />
                    )}
                    <span className="glass-session-more-title">{item.title}</span>
                    {item.running ? (
                      <small className="glass-session-pill-state">进行中</small>
                    ) : item.unread ? (
                      <span className="glass-session-pill-unread" aria-label="已完成未读" />
                    ) : null}
                  </button>
                ))}
                <div className="glass-session-more-divider" />
                <button
                  type="button"
                  role="menuitem"
                  className="glass-session-more-item is-new"
                  onClick={() => {
                    setMoreOpen(false);
                    navigate("/chat");
                  }}
                >
                  <Plus size={12} />
                  <span>打开完整对话工作区</span>
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
