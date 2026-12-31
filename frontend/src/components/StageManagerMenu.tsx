import {
  Archive,
  ArchiveRestore,
  ArrowUpCircle,
  ChevronDown,
  ChevronRight,
  CornerDownLeft,
  FileText,
  GitBranch,
  Inbox,
  Layers,
  LayoutGrid,
  Moon,
  Pencil,
  Plus,
  Search,
  Settings,
  Sparkles,
  Sun,
  Tag,
  Trash2,
  User,
} from "lucide-react";
import { useEffect, useLayoutEffect, useState, type MouseEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Link, NavLink, useLocation, useNavigate } from "react-router-dom";
import {
  useArchiveChatSession,
  useBackfillChatLinks,
  useChatSessions,
  useChatTopics,
  useDeleteChatSession,
  useRenameChatSession,
  type ChatLifecycleScope,
  type ChatSettledReason,
  type ChatTopicSummary,
  type TopicEntityType,
} from "../api/chat.ts";
import { EntitySessionsDrawer } from "./EntitySessionsPanel.tsx";
import { useHandoffSummary } from "../api/collaboration.ts";
import { useReleases, useRepositories, useRequirements, useWorkspaces } from "../api/hooks.ts";
import {
  isUpdateJobActive,
  useLocalSettings,
  useSystemUpdateStatus,
  useTeamMode,
} from "../api/local.ts";
import type { Release, WorkspaceDefinition } from "../api/types.ts";
import { buildChatHandoffState } from "../lib/agent-handoff.ts";
import {
  clearQuickDockMentions,
  hasDraftContent,
  NEW_CHAT_DRAFT_KEY,
  removeChatTab,
  useChatWorkspaceState,
} from "../lib/chat-draft-store.ts";
import { useThemePreference } from "../lib/theme-store.ts";
import { matchesOwnerFilter } from "./OwnerFilter.tsx";
import {
  SessionRunningBadge,
  SessionRunningSpinner,
  useRunningChatSessions,
} from "./SessionRunningIndicator.tsx";
import { useShellActions } from "./ShellContext.tsx";

function archivedRequirementIds(releases: Release[] | undefined) {
  return new Set(
    (releases ?? [])
      .filter((release) => release.archived_at)
      .flatMap((release) => release.requirement_ids ?? []),
  );
}

function isOpenWorkspace(item: WorkspaceDefinition, archivedRequirements: Set<string>) {
  return (
    !item.archived_at && !(item.requirement_id && archivedRequirements.has(item.requirement_id))
  );
}

const HISTORY_MODE_KEY = "cwm.chat.historyMode";
const TOPIC_TYPE_ORDER: TopicEntityType[] = ["workspace", "requirement", "release", "repository"];
const TOPIC_TYPE_LABEL: Record<TopicEntityType, string> = {
  workspace: "工作台",
  requirement: "需求",
  release: "版本",
  repository: "仓库",
};

const SETTLED_REASON_TEXT: Record<ChatSettledReason, string> = {
  "": "",
  manual_archived: "已归档",
  entity_completed: "关联结束",
  inactive_decay: "超7天未动",
};

function readInitialHistoryMode(): "time" | "topic" {
  if (typeof window === "undefined") return "time";
  try {
    return window.localStorage.getItem(HISTORY_MODE_KEY) === "topic" ? "topic" : "time";
  } catch {
    return "time";
  }
}

export function useStageMenuStatus() {
  const teamMode = useTeamMode();
  const teamEnabled = teamMode.enabled;
  const currentMember = teamMode.currentMember;
  const handoffSummary = useHandoffSummary(teamEnabled && Boolean(currentMember));
  const updateStatus = useSystemUpdateStatus();
  const chatWorkspace = useChatWorkspaceState();
  const { runningIds } = useRunningChatSessions();

  const inboxPendingCount = teamEnabled ? (handoffSummary.data?.inbox_pending ?? 0) : 0;
  const updateData = updateStatus.data;
  const updateJobRunning = isUpdateJobActive(updateData?.job);
  const showUpdateTrigger = Boolean(updateData && (updateData.hasUpdate || updateJobRunning));
  const hasNewChatDraft = hasDraftContent(chatWorkspace.drafts[NEW_CHAT_DRAFT_KEY]);
  const hasAnyRunningSession = runningIds.size > 0;

  return {
    inboxPendingCount,
    showUpdateTrigger,
    updateJobRunning,
    hasNewChatDraft,
    hasAnyRunningSession,
  };
}

export function StageOrbTrigger({
  open,
  variant = "external",
  hiddenFromA11y = false,
  onToggle,
}: {
  open: boolean;
  variant?: "external" | "embedded";
  hiddenFromA11y?: boolean;
  onToggle: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const status = useStageMenuStatus();
  const badgeNumber = status.inboxPendingCount > 0 ? status.inboxPendingCount : 0;
  const showDot =
    badgeNumber === 0 &&
    (status.hasAnyRunningSession || status.showUpdateTrigger || status.hasNewChatDraft);

  if (variant === "embedded") {
    return (
      <button
        type="button"
        className="glass-embedded-orb-btn"
        aria-expanded={open}
        aria-label={open ? "收起叠层菜单" : "打开叠层菜单"}
        title="点击展开叠层菜单 (⌘B)"
        onMouseDown={(event) => event.preventDefault()}
        onClick={onToggle}
      >
        <Layers size={15} />
        {badgeNumber > 0 || showDot ? (
          <span
            className={
              "glass-embedded-orb-dot" + (status.hasAnyRunningSession ? " is-pulsing" : "")
            }
            aria-hidden="true"
          />
        ) : null}
      </button>
    );
  }

  return (
    <button
      type="button"
      className="glass-orb-btn"
      aria-hidden={hiddenFromA11y || undefined}
      tabIndex={hiddenFromA11y ? -1 : undefined}
      aria-expanded={open}
      aria-label={open ? "收起叠层菜单" : "打开叠层菜单"}
      title="点击展开叠层菜单 (⌘B)"
      onClick={onToggle}
    >
      <Layers size={20} />
      {badgeNumber > 0 ? (
        <span className="glass-orb-badge" aria-label={`${badgeNumber} 条待签收`}>
          {badgeNumber > 99 ? "99+" : badgeNumber}
        </span>
      ) : showDot ? (
        <span
          className={"glass-orb-dot" + (status.hasAnyRunningSession ? " is-pulsing" : "")}
          aria-hidden="true"
        />
      ) : null}
    </button>
  );
}

export function StageManagerPopover({
  open,
  placement = "floating",
  anchorRef,
  popoverRef,
  onClose,
}: {
  open: boolean;
  placement?: "centered" | "floating";
  anchorRef?: RefObject<HTMLElement | null>;
  popoverRef?: RefObject<HTMLDivElement | null>;
  onClose: () => void;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const { openUpdateDialog } = useShellActions();
  const theme = useThemePreference();

  const workspaces = useWorkspaces(100);
  const requirements = useRequirements(100);
  const repositories = useRepositories(100);
  const releases = useReleases(100);
  const localSettings = useLocalSettings();
  const teamMode = useTeamMode();
  const teamEnabled = teamMode.enabled;
  const updateStatus = useSystemUpdateStatus();
  const currentMember = teamMode.currentMember;
  const handoffSummary = useHandoffSummary(teamEnabled && Boolean(currentMember));
  const inboxPendingCount = teamEnabled ? (handoffSummary.data?.inbox_pending ?? 0) : 0;
  const defaultOwnerScope = teamEnabled && currentMember ? "mine" : "all";

  const [historyExpanded, setHistoryExpanded] = useState(false);
  const [historyMode, setHistoryMode] = useState<"time" | "topic">(readInitialHistoryMode);
  const [historyScope, setHistoryScope] = useState<"active" | "settled">("active");
  const [activeTopicDrawer, setActiveTopicDrawer] = useState<{
    entityType: TopicEntityType;
    entityId: string;
    entityLabel: string;
  } | null>(null);
  const [chatSearch, setChatSearch] = useState("");
  const [editingId, setEditingId] = useState("");
  const [editingTitle, setEditingTitle] = useState("");
  const [positionStyle, setPositionStyle] = useState<{
    direction: "up" | "side" | "down";
    left: number;
    top?: number;
    bottom?: number;
    maxHeight: number;
  } | null>(null);

  // 搜索时自动穿透活跃与已沉降会话，避免历史记录“找不到”；平时严格按生命周期过滤保证 O(active)。
  const effectiveScope: ChatLifecycleScope = chatSearch.trim() ? "all" : historyScope;
  const chatSessions = useChatSessions(chatSearch, { scope: effectiveScope });
  const chatTopics = useChatTopics(
    undefined,
    open && historyExpanded && historyMode === "topic",
    effectiveScope,
  );
  const unlinkedSessions = useChatSessions(
    chatSearch,
    open && historyExpanded && historyMode === "topic"
      ? { unlinked: true, scope: effectiveScope }
      : undefined,
  );
  const archiveSession = useArchiveChatSession();
  const backfillLinks = useBackfillChatLinks();
  const activeSessionCount = chatSessions.data?.active_count ?? 0;
  const settledSessionCount = chatSessions.data?.settled_count ?? 0;
  const renameSession = useRenameChatSession();
  const deleteSession = useDeleteChatSession();
  const chatWorkspace = useChatWorkspaceState();
  const { runningIds } = useRunningChatSessions();

  const switchHistoryMode = (mode: "time" | "topic") => {
    setHistoryMode(mode);
    try {
      window.localStorage.setItem(HISTORY_MODE_KEY, mode);
    } catch {
      // ignore storage errors
    }
  };

  useEffect(() => {
    if (!open) {
      setEditingId("");
    }
  }, [open]);

  useLayoutEffect(() => {
    if (!open || typeof window === "undefined") {
      setPositionStyle(null);
      return;
    }
    const updatePosition = () => {
      const rect = anchorRef?.current?.getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) {
        setPositionStyle(null);
        return;
      }
      const viewportW = window.innerWidth || 1280;
      const viewportH = window.innerHeight || 800;
      const menuWidth = Math.min(288, viewportW - 24);
      const spaceAbove = rect.top - 20;
      const spaceBelow = viewportH - rect.bottom - 20;
      const neededHeight = 472;

      if (spaceAbove >= neededHeight || (placement === "floating" && spaceAbove >= spaceBelow)) {
        const left = Math.max(12, Math.min(rect.left - 6, viewportW - menuWidth - 12));
        setPositionStyle({
          direction: "up",
          left,
          bottom: Math.max(12, viewportH - rect.top + 8),
          maxHeight: Math.max(260, Math.min(spaceAbove, viewportH - 32)),
        });
      } else if (placement === "centered" && viewportH >= 520) {
        // True macOS Stage Manager left rail beside the centered command dock — zero clipping & zero overlap!
        const sideLeft = rect.left >= menuWidth + 24 ? rect.left - menuWidth - 10 : 16;
        const centeredTop = Math.round(rect.top + rect.height / 2 - neededHeight / 2);
        const top = Math.max(20, Math.min(centeredTop, viewportH - neededHeight - 20));
        setPositionStyle({
          direction: "side",
          left: Math.max(12, Math.min(sideLeft, viewportW - menuWidth - 12)),
          top,
          maxHeight: Math.max(320, viewportH - 40),
        });
      } else {
        const left = Math.max(12, Math.min(rect.left - 6, viewportW - menuWidth - 12));
        setPositionStyle({
          direction: "down",
          left,
          top: Math.max(12, rect.bottom + 8),
          maxHeight: Math.max(260, Math.min(spaceBelow, viewportH - 32)),
        });
      }
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [open, placement, anchorRef]);

  if (!open) return null;

  const hasNewChatDraft = hasDraftContent(chatWorkspace.drafts[NEW_CHAT_DRAFT_KEY]);
  const hasAnyRunningSession = runningIds.size > 0;
  const archivedRequirements = archivedRequirementIds(releases.data?.items);
  const openWorkspaceCount = (workspaces.data?.items ?? []).filter(
    (item) =>
      isOpenWorkspace(item, archivedRequirements) &&
      matchesOwnerFilter(item.owner, defaultOwnerScope, currentMember),
  ).length;
  const openRequirements = (requirements.data?.items ?? []).filter(
    (item) => !archivedRequirements.has(item.id) && !item.cancelled_at,
  );
  const myRequirementIds = new Set(
    openRequirements
      .filter((item) => matchesOwnerFilter(item.owner, defaultOwnerScope, currentMember))
      .map((item) => item.id),
  );
  const openRequirementCount = myRequirementIds.size;
  const openReleaseCount = (releases.data?.items ?? []).filter((item) => {
    if (item.archived_at) return false;
    if (defaultOwnerScope === "all") return true;
    return (item.requirement_ids ?? []).some((reqId) => myRequirementIds.has(reqId));
  }).length;

  const onWorkbench = location.pathname.startsWith("/workspaces");
  const onChat = location.pathname === "/" || location.pathname.startsWith("/chat");
  const activeChatId = location.pathname.startsWith("/chat/")
    ? location.pathname.slice("/chat/".length).split("/")[0]
    : "";

  const aiReady = Boolean(localSettings.data?.ai?.model && localSettings.data?.ai?.apiKeySet);
  const currentDisplayName = teamMode.displayName;
  const effectiveTeamOrigin = teamMode.data?.effectiveApiOrigin || "";
  const isRemoteTeamBackend = Boolean(
    effectiveTeamOrigin &&
    !/\/\/(localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/i.test(effectiveTeamOrigin),
  );
  const sessions = chatSessions.data?.items ?? [];
  const lastActiveSession = chatWorkspace.lastActiveSession;
  const resolvedLastActiveTitle = lastActiveSession
    ? sessions.find((item) => item.id === lastActiveSession.id)?.title || lastActiveSession.title
    : "";
  const canReturnToActiveSession = Boolean(!onChat && lastActiveSession);
  const lastActiveRunning = Boolean(lastActiveSession && runningIds.has(lastActiveSession.id));
  const updateData = updateStatus.data;
  const updateJobRunning = isUpdateJobActive(updateData?.job);
  const showUpdateTrigger = Boolean(updateData && (updateData.hasUpdate || updateJobRunning));
  const updateTargetLabel =
    updateData?.job && updateJobRunning
      ? `正在更新 ${updateData.job.targetTag}`
      : updateData?.latestRelease?.tagName || "";

  function commitRename(id: string) {
    const title = editingTitle.trim();
    setEditingId("");
    if (!title) return;
    renameSession.mutate({ id, title });
  }

  const popoverNode = (
    <div
      ref={popoverRef}
      className={
        "stage-stack-popover" +
        (positionStyle ? " is-portaled" : "") +
        (positionStyle?.direction === "down"
          ? " opens-down"
          : positionStyle?.direction === "side"
            ? " opens-side"
            : " opens-up")
      }
      style={
        positionStyle
          ? {
              left: `${positionStyle.left}px`,
              top: positionStyle.top !== undefined ? `${positionStyle.top}px` : undefined,
              bottom: positionStyle.bottom !== undefined ? `${positionStyle.bottom}px` : undefined,
              maxHeight: `${positionStyle.maxHeight}px`,
            }
          : undefined
      }
      role="dialog"
      aria-label="叠层导航菜单"
      onMouseDown={(event) => event.stopPropagation()}
    >
      <div className="stage-stack">
        {canReturnToActiveSession && lastActiveSession ? (
          <div className="stage-card stage-card-resume-split">
            <button
              type="button"
              className="stage-card-resume-main"
              title={`返回当前对话：${resolvedLastActiveTitle}`}
              onClick={() => {
                const pendingMentions = chatWorkspace.quickDockMentions;
                if (pendingMentions.length > 0) clearQuickDockMentions();
                onClose();
                navigate(
                  `/chat/${lastActiveSession.id}`,
                  pendingMentions.length > 0
                    ? { state: buildChatHandoffState({ prefillMentions: pendingMentions }) }
                    : undefined,
                );
              }}
            >
              <span className="stage-card-left">
                <span className="stage-card-glyph is-accent" aria-hidden="true">
                  {lastActiveRunning ? (
                    <SessionRunningSpinner size={14} />
                  ) : (
                    <CornerDownLeft size={14} />
                  )}
                </span>
                <span className="stage-card-copy">
                  <strong>继续对话 · {resolvedLastActiveTitle}</strong>
                  <small>{lastActiveRunning ? "会话正在后台生成中" : "返回上次活跃会话"}</small>
                </span>
              </span>
            </button>
            <button
              type="button"
              className="stage-card-new-mini"
              aria-label="新建对话"
              title="新建空白对话 (⌘N)"
              onClick={() => {
                onClose();
                navigate("/chat");
              }}
            >
              <Plus size={14} />
            </button>
          </div>
        ) : (
          <button
            type="button"
            className={
              "stage-card stage-card-action stage-card-new-chat" +
              (onChat && !activeChatId ? " is-active" : "")
            }
            title={hasNewChatDraft ? "新对话（有未发送草稿）" : "新建对话"}
            onClick={() => {
              onClose();
              navigate("/chat");
            }}
          >
            <span className="stage-card-left">
              <span className="stage-card-glyph is-accent" aria-hidden="true">
                <Sparkles size={14} />
              </span>
              <span className="stage-card-copy">
                <strong>新建对话</strong>
                <small>开启全新 Agent 上下文</small>
              </span>
            </span>
            <span className="stage-card-right">
              {hasNewChatDraft ? (
                <i className="sidebar-draft-dot" aria-label="有未发送草稿" />
              ) : null}
              <kbd className="stage-kbd">⌘N</kbd>
            </span>
          </button>
        )}

        <nav className="stage-nav-group" aria-label="工作台">
          {teamEnabled ? (
            <NavLink
              to="/inbox"
              className={({ isActive }) =>
                "stage-card stage-card-action" + (isActive ? " is-active" : "")
              }
              title={
                inboxPendingCount > 0 ? `协作收件箱（${inboxPendingCount} 条待签收）` : "协作收件箱"
              }
              onClick={onClose}
            >
              <span className="stage-card-left">
                <span className="stage-card-glyph" aria-hidden="true">
                  <Inbox size={15} />
                </span>
                <span className="stage-card-copy">
                  <strong>协作收件箱</strong>
                  <small>
                    {inboxPendingCount > 0 ? `${inboxPendingCount} 条待签收交付` : "交付与部署追踪"}
                  </small>
                </span>
              </span>
              {inboxPendingCount > 0 ? (
                <span className="stage-badge is-accent">{inboxPendingCount}</span>
              ) : null}
            </NavLink>
          ) : null}

          <div
            className={"stage-card stage-card-history" + (historyExpanded ? " is-expanded" : "")}
          >
            <div className="stage-history-head">
              <button
                type="button"
                className="stage-history-toggle"
                aria-expanded={historyExpanded}
                onClick={() => setHistoryExpanded((value) => !value)}
              >
                <span className="stage-card-copy">
                  <strong className="stage-history-title">
                    <span>历史对话</span>
                    {hasAnyRunningSession ? (
                      <i className="stage-pulse-dot" aria-label="有会话进行中" />
                    ) : null}
                  </strong>
                  <small>
                    {activeSessionCount} 活跃
                    {settledSessionCount > 0 ? ` · ${settledSessionCount} 已沉降` : ""}
                    {runningIds.size > 0 ? ` · ${runningIds.size} 进行中` : ""}
                  </small>
                </span>
                <span className="stage-chevron" aria-hidden="true">
                  {historyExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                </span>
              </button>
              <button
                type="button"
                className="stage-mini-icon-btn"
                aria-label="搜索对话"
                title="搜索历史对话"
                onClick={() => setHistoryExpanded(true)}
              >
                <Search size={13} />
              </button>
            </div>

            {historyExpanded ? (
              <div className="stage-history-body">
                <div className="stage-history-toolbar">
                  <div className="stage-history-mode-tabs" role="tablist" aria-label="会话组织方式">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={historyMode === "time"}
                      className={
                        "stage-history-mode-btn" + (historyMode === "time" ? " is-active" : "")
                      }
                      onClick={() => switchHistoryMode("time")}
                    >
                      时间
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={historyMode === "topic"}
                      className={
                        "stage-history-mode-btn" + (historyMode === "topic" ? " is-active" : "")
                      }
                      onClick={() => switchHistoryMode("topic")}
                    >
                      主题
                    </button>
                  </div>
                  <div
                    className="stage-history-scope-tabs"
                    role="tablist"
                    aria-label="会话生命周期"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={historyScope === "active"}
                      className={
                        "stage-history-scope-btn" + (historyScope === "active" ? " is-active" : "")
                      }
                      onClick={() => setHistoryScope("active")}
                    >
                      活跃{" "}
                      {historyMode === "topic"
                        ? (chatTopics.data?.active_topic_count ?? activeSessionCount)
                        : activeSessionCount}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={historyScope === "settled"}
                      className={
                        "stage-history-scope-btn" + (historyScope === "settled" ? " is-active" : "")
                      }
                      onClick={() => setHistoryScope("settled")}
                    >
                      沉降{" "}
                      {historyMode === "topic"
                        ? (chatTopics.data?.settled_topic_count ?? settledSessionCount)
                        : settledSessionCount}
                    </button>
                  </div>
                </div>
                <div className="stage-history-search">
                  <input
                    aria-label="搜索历史对话"
                    placeholder={
                      chatSearch.trim() ? "正在搜索全部会话…" : "搜索全部会话（含已沉降）…"
                    }
                    value={chatSearch}
                    onChange={(event) => setChatSearch(event.target.value)}
                  />
                  {historyMode === "topic" ? (
                    <button
                      type="button"
                      className="stage-topic-backfill-btn"
                      disabled={backfillLinks.isPending}
                      title="扫描历史会话的 @提及 与动作卡片，自动补齐主题关联"
                      onClick={() => backfillLinks.mutate()}
                    >
                      {backfillLinks.isPending ? "…" : "扫描"}
                    </button>
                  ) : null}
                </div>
                {historyMode === "topic" ? (
                  <div className="sidebar-chat-list stage-history-list">
                    <div className="stage-topic-groups">
                      {(() => {
                        const kw = chatSearch.trim().toLowerCase();
                        const allTopics: ChatTopicSummary[] = (chatTopics.data?.items ?? []).filter(
                          (topic) =>
                            !kw ||
                            topic.entity_label.toLowerCase().includes(kw) ||
                            topic.sessions.some((s) => s.title.toLowerCase().includes(kw)),
                        );
                        const unlinked = unlinkedSessions.data?.items ?? [];
                        if (allTopics.length === 0 && unlinked.length === 0) {
                          return (
                            <p className="sidebar-chat-empty">
                              {chatTopics.isLoading
                                ? "正在聚合主题…"
                                : "暂无主题关联，可点击上方「扫描关联」"}
                            </p>
                          );
                        }
                        return (
                          <>
                            {TOPIC_TYPE_ORDER.map((type) => {
                              const groupItems = allTopics.filter((t) => t.entity_type === type);
                              if (groupItems.length === 0) return null;
                              return (
                                <div key={type}>
                                  <div className="stage-topic-group-head">
                                    <span>{TOPIC_TYPE_LABEL[type]}</span>
                                    <span>{groupItems.length}</span>
                                  </div>
                                  {groupItems.map((topic) => {
                                    const key = `${topic.entity_type}:${topic.entity_id}`;
                                    return (
                                      <div key={key} className="stage-topic-row">
                                        <button
                                          type="button"
                                          className="stage-topic-row-trigger"
                                          onClick={() => {
                                            onClose();
                                            const encodedTopic = encodeURIComponent(key);
                                            navigate(`/chat?topic=${encodedTopic}`, {
                                              state: buildChatHandoffState({
                                                prefillMentions: [
                                                  {
                                                    type: topic.entity_type,
                                                    id: topic.entity_id,
                                                    label: topic.entity_label,
                                                  },
                                                ],
                                              }),
                                            });
                                          }}
                                          title={`围绕「${topic.entity_label}」进入主题对话与 Sessions 概览（${topic.session_count} 条会话）`}
                                        >
                                          <span
                                            className={`stage-topic-status-dot is-${topic.digest_status}`}
                                            aria-hidden="true"
                                          />
                                          <span className="stage-topic-row-label">
                                            {topic.entity_label}
                                          </span>
                                          <span className="stage-topic-row-count">
                                            {topic.session_count}
                                          </span>
                                          <ChevronRight size={12} aria-hidden="true" />
                                        </button>
                                      </div>
                                    );
                                  })}
                                </div>
                              );
                            })}
                            {unlinked.length > 0 ? (
                              <div>
                                <div className="stage-topic-group-head">
                                  <span>未关联</span>
                                  <span>{unlinked.length}</span>
                                </div>
                                {unlinked.map((s) => (
                                  <div
                                    key={s.id}
                                    className={
                                      "sidebar-chat-row" + (activeChatId === s.id ? " active" : "")
                                    }
                                  >
                                    <Link
                                      className="sidebar-chat-link"
                                      to={`/chat/${s.id}`}
                                      title={s.title}
                                      onClick={onClose}
                                    >
                                      <span>{s.title}</span>
                                    </Link>
                                  </div>
                                ))}
                              </div>
                            ) : null}
                          </>
                        );
                      })()}
                    </div>
                  </div>
                ) : (
                  <div className="sidebar-chat-list stage-history-list">
                    {sessions.length ? (
                      sessions.map((session) => {
                        const isActive = activeChatId === session.id;
                        const isRunning = runningIds.has(session.id);
                        if (editingId === session.id) {
                          return (
                            <form
                              key={session.id}
                              className="sidebar-chat-rename"
                              onSubmit={(event) => {
                                event.preventDefault();
                                commitRename(session.id);
                              }}
                            >
                              <input
                                aria-label="重命名对话"
                                value={editingTitle}
                                autoFocus
                                onChange={(event) => setEditingTitle(event.target.value)}
                                onBlur={() => commitRename(session.id)}
                                onKeyDown={(event) => {
                                  if (event.key === "Escape") setEditingId("");
                                }}
                              />
                            </form>
                          );
                        }
                        return (
                          <div
                            key={session.id}
                            className={
                              "sidebar-chat-row" +
                              (isActive ? " active" : "") +
                              (isRunning ? " is-running" : "")
                            }
                            data-running={isRunning ? "true" : undefined}
                          >
                            <Link
                              className="sidebar-chat-link"
                              to={`/chat/${session.id}`}
                              title={isRunning ? `${session.title}（进行中）` : session.title}
                              onClick={onClose}
                            >
                              {isRunning ? <SessionRunningSpinner size={12} /> : null}
                              <span>{session.title}</span>
                            </Link>
                            {session.lifecycle_state === "settled" && session.settled_reason ? (
                              <span className="stage-settled-pill">
                                {SETTLED_REASON_TEXT[session.settled_reason]}
                              </span>
                            ) : null}
                            {isRunning ? <SessionRunningBadge /> : null}
                            <div className="sidebar-chat-actions">
                              <button
                                type="button"
                                aria-label={
                                  session.archived_at
                                    ? "恢复 " + session.title
                                    : "归档 " + session.title
                                }
                                title={session.archived_at ? "恢复到活跃区" : "手动归档沉降"}
                                onClick={() =>
                                  archiveSession.mutate({
                                    id: session.id,
                                    archived: !session.archived_at,
                                  })
                                }
                              >
                                {session.archived_at ? (
                                  <ArchiveRestore size={12} />
                                ) : (
                                  <Archive size={12} />
                                )}
                              </button>
                              <button
                                type="button"
                                aria-label={"重命名 " + session.title}
                                title="重命名"
                                onClick={() => {
                                  setEditingId(session.id);
                                  setEditingTitle(session.title);
                                }}
                              >
                                <Pencil size={12} />
                              </button>
                              <button
                                type="button"
                                aria-label={"删除 " + session.title}
                                title="删除"
                                onClick={() => {
                                  deleteSession.mutate(session.id, {
                                    onSuccess: () => {
                                      removeChatTab(session.id);
                                      if (isActive) navigate("/chat", { replace: true });
                                    },
                                  });
                                }}
                              >
                                <Trash2 size={12} />
                              </button>
                            </div>
                          </div>
                        );
                      })
                    ) : (
                      <p className="sidebar-chat-empty">
                        {chatSearch.trim() ? "没有匹配的对话" : "还没有对话记录"}
                      </p>
                    )}
                  </div>
                )}
              </div>
            ) : null}
          </div>

          <NavLink
            to="/workspaces"
            className={"stage-card stage-card-action" + (onWorkbench ? " is-active" : "")}
            title="工作台"
            onClick={onClose}
          >
            <span className="stage-card-left">
              <span className="stage-card-glyph" aria-hidden="true">
                <LayoutGrid size={15} />
              </span>
              <span className="stage-card-copy">
                <strong>工作台</strong>
                <small>本机挂载与多仓开发空间</small>
              </span>
            </span>
            {workspaces.data ? <span className="stage-count">{openWorkspaceCount}</span> : null}
          </NavLink>

          <NavLink
            to="/requirements"
            className={({ isActive }) =>
              "stage-card stage-card-action" + (isActive ? " is-active" : "")
            }
            title="需求"
            onClick={onClose}
          >
            <span className="stage-card-left">
              <span className="stage-card-glyph" aria-hidden="true">
                <FileText size={15} />
              </span>
              <span className="stage-card-copy">
                <strong>需求</strong>
                <small>排期、验收项与前置分析</small>
              </span>
            </span>
            {requirements.data ? <span className="stage-count">{openRequirementCount}</span> : null}
          </NavLink>

          <div className="stage-card stage-card-split">
            <NavLink
              to="/versions"
              className={({ isActive }) => "stage-split-link" + (isActive ? " is-active" : "")}
              title="版本"
              onClick={onClose}
            >
              <span className="stage-split-label">
                <Tag size={13} />
                <span>版本</span>
              </span>
              {releases.data ? <small>{openReleaseCount}</small> : null}
            </NavLink>
            <NavLink
              to="/repositories"
              className={({ isActive }) => "stage-split-link" + (isActive ? " is-active" : "")}
              title="仓库"
              onClick={onClose}
            >
              <span className="stage-split-label">
                <GitBranch size={13} />
                <span>仓库</span>
              </span>
              {repositories.data ? <small>{repositories.data.total}</small> : null}
            </NavLink>
          </div>
        </nav>

        <div className="stage-card stage-card-footer">
          <div className="stage-footer-top">
            {teamEnabled ? (
              <button
                type="button"
                className="stage-identity-chip"
                aria-label={
                  currentMember
                    ? `当前成员 ${currentDisplayName}，点击在对话中运行 /config-user`
                    : "尚未配置本机成员身份，点击在对话中运行 /config-user"
                }
                title={
                  currentMember
                    ? `${currentDisplayName} (${currentMember}) · ${effectiveTeamOrigin || "本机服务端"} · 点击执行 /config-user`
                    : "未配置成员身份 · 点击在对话中运行 /config-user"
                }
                onClick={() => {
                  onClose();
                  navigate("/chat", {
                    state: buildChatHandoffState({
                      prefillSkillId: "config-user",
                      autoRunSkill: true,
                    }),
                  });
                }}
              >
                <span className={"stage-avatar" + (currentMember ? " ready" : "")}>
                  {currentMember ? (
                    currentDisplayName.slice(0, 1).toUpperCase()
                  ) : (
                    <User size={12} />
                  )}
                </span>
                <span className="stage-identity-text">
                  {currentMember ? currentDisplayName : "配置身份"}
                </span>
                <span className={"stage-mode-pill" + (currentMember ? " ready" : "")}>
                  {currentMember ? (isRemoteTeamBackend ? "团队" : "本机") : "未接入"}
                </span>
              </button>
            ) : (
              <span className="stage-standalone-tag">
                <span>单机模式</span>
                {aiReady ? (
                  <small className="stage-model-tag">{localSettings.data?.ai?.model}</small>
                ) : (
                  <small className="stage-model-tag is-warn">未配模型</small>
                )}
              </span>
            )}

            <div className="stage-footer-tools">
              <button
                type="button"
                className="stage-tool-btn"
                aria-label={theme.resolved === "dark" ? "切换浅色主题" : "切换深色主题"}
                title={theme.resolved === "dark" ? "切换为浅色" : "切换为深色"}
                onClick={() => theme.toggle()}
              >
                {theme.resolved === "dark" ? <Sun size={14} /> : <Moon size={14} />}
              </button>
              <NavLink
                to="/settings"
                className={({ isActive }) => "stage-settings-btn" + (isActive ? " is-active" : "")}
                title={
                  aiReady ? `设置 · ${localSettings.data?.ai?.model}` : "设置 · 未配置 AI 模型"
                }
                onClick={onClose}
              >
                <Settings size={13} />
                <span>设置</span>
              </NavLink>
            </div>
          </div>

          {teamEnabled && aiReady ? (
            <div className="stage-footer-meta">
              <span className="stage-model-dot ready" aria-hidden="true" />
              <span>{localSettings.data?.ai?.model}</span>
            </div>
          ) : null}

          {showUpdateTrigger ? (
            <button
              type="button"
              className="stage-update-row"
              aria-label={
                updateJobRunning
                  ? updateTargetLabel
                  : `发现新版本 ${updateTargetLabel}，点击自动安装并重启`
              }
              title={
                updateJobRunning
                  ? updateTargetLabel
                  : `发现新版本 ${updateTargetLabel} · 点击自动安装并重启`
              }
              onClick={() => {
                onClose();
                openUpdateDialog();
              }}
            >
              <ArrowUpCircle size={14} />
              <span>{updateJobRunning ? "正在更新" : "发现新版本"}</span>
              <span className="stage-update-tag">
                {updateJobRunning ? updateData?.job?.targetTag || "进行中" : updateTargetLabel}
              </span>
            </button>
          ) : null}
        </div>
      </div>
      {activeTopicDrawer ? (
        <EntitySessionsDrawer
          open
          entityType={activeTopicDrawer.entityType}
          entityId={activeTopicDrawer.entityId}
          entityLabel={activeTopicDrawer.entityLabel}
          onClose={() => setActiveTopicDrawer(null)}
        />
      ) : null}
    </div>
  );

  if (typeof document !== "undefined") {
    return createPortal(popoverNode, document.body);
  }
  return popoverNode;
}
