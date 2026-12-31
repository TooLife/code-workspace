import { ChevronDown, Layers, MessageSquare, Plus, Sparkles } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useChatSessions, type ChatSessionSummary, type TopicEntityType } from "../api/chat.ts";
import { buildChatHandoffState } from "../lib/agent-handoff.ts";
import {
  clearQuickDockDraft,
  clearSessionUnreadCompleted,
  setLastActiveSession,
  useChatWorkspaceState,
} from "../lib/chat-draft-store.ts";
import {
  getSceneQuickActions,
  resolveDockScene,
  type SceneQuickAction,
} from "../lib/dock-scene.ts";
import { EntitySessionsDrawer } from "./EntitySessionsPanel.tsx";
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
  settled: boolean;
  preempted?: boolean;
};

type PillSlot =
  | { kind: "session"; key: string; session: PillSessionItem }
  | { kind: "action"; key: string; action: SceneQuickAction };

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

function toPillItem(
  row: ChatSessionSummary,
  activeId: string,
  runningIds: Set<string>,
  unreadSet: Set<string>,
  preempted = false,
): PillSessionItem {
  const running = runningIds.has(row.id);
  return {
    id: row.id,
    title: row.title.trim() || "对话",
    running,
    unread: unreadSet.has(row.id) && !running,
    isActive: row.id === activeId,
    settled: row.lifecycle_state === "settled",
    preempted,
  };
}

/**
 * 底部浮窗正上方的场景感知单行玻璃胶囊栏：
 * - 严格单行水平对齐于输入框宽度内（永不折出孤立第二行，上限 4 槽）；
 * - 详情页（workspace/requirement/release/repository）优先展示当前对象的关联会话，无关联时给出快捷冷启动；
 * - 列表页按实体类型过滤活跃会话，告别无关历史噪音；
 * - 后台运行中（running）会话允许在跨页面时抢占最多 1 个提醒槽。
 */
export function DockSessionPillsBar() {
  const location = useLocation();
  const navigate = useNavigate();
  const chatWorkspace = useChatWorkspaceState();
  const { runningIds } = useRunningChatSessions();
  const [moreOpen, setMoreOpen] = useState(false);
  const [topicDrawerOpen, setTopicDrawerOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement | null>(null);

  const scene = useMemo(() => resolveDockScene(location.pathname), [location.pathname]);
  const isEntityDetail = scene.kind === "entity_detail";
  const isEntityList = scene.kind === "entity_list";

  // 场景主查询：严格下推过滤条件，零多余全量拉取。
  const sceneSessionsQuery = useChatSessions(
    "",
    isEntityDetail
      ? { entityType: scene.entityType, entityId: scene.entityId, scope: "all" }
      : isEntityList
        ? { entityType: scene.entityType, scope: "active" }
        : scene.kind === "archives"
          ? { scope: "settled" }
          : { scope: "active" },
  );

  // 跨页面 running 抢占与全局最近标题解析（仅在存在运行中任务时按活跃 scope 补充查询）。
  const runningGlobalQuery = useChatSessions(
    "",
    runningIds.size > 0 && (isEntityDetail || isEntityList || scene.kind === "archives")
      ? { scope: "active" }
      : undefined,
  );

  useEffect(() => {
    setMoreOpen(false);
    setTopicDrawerOpen(false);
  }, [location.pathname]);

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

  const entityLabel = useMemo(() => {
    if (!isEntityDetail) return "";
    const rows = sceneSessionsQuery.data?.items ?? [];
    for (const row of rows) {
      const matched = row.links?.find(
        (lnk) => lnk.entity_type === scene.entityType && lnk.entity_id === scene.entityId,
      );
      if (matched?.entity_label) return matched.entity_label;
    }
    return scene.label;
  }, [isEntityDetail, scene, sceneSessionsQuery.data?.items]);

  const { visibleSlots, overflowActive, overflowSettled, totalOverflowCount } = useMemo(() => {
    const unreadSet = new Set(chatWorkspace.unreadCompletedSessions);
    const activeId = chatWorkspace.lastActiveSession?.id || "";
    const sceneRows = sceneSessionsQuery.data?.items ?? [];
    const seenIds = new Set<string>();

    const primaryActive: PillSessionItem[] = [];
    const primarySettled: PillSessionItem[] = [];

    for (const row of sceneRows) {
      seenIds.add(row.id);
      const item = toPillItem(row, activeId, runningIds, unreadSet);
      if (item.settled) primarySettled.push(item);
      else primaryActive.push(item);
    }

    // 活跃排序：running > current active > unread > 原始最近时间顺序
    const rank = (item: PillSessionItem) =>
      (item.running ? 400 : 0) + (item.isActive ? 200 : 0) + (item.unread ? 100 : 0);
    primaryActive.sort((a, b) => rank(b) - rank(a));

    // 跨场景 running 抢占槽（最多 1 个），避免切走看详情页时遗漏后台长任务。
    const preemptSlots: PillSessionItem[] = [];
    if (runningIds.size > 0 && (isEntityDetail || isEntityList || scene.kind === "archives")) {
      const titleById = new Map<string, string>();
      if (chatWorkspace.lastActiveSession) {
        titleById.set(chatWorkspace.lastActiveSession.id, chatWorkspace.lastActiveSession.title);
      }
      for (const recent of chatWorkspace.dockRecentSessions) {
        titleById.set(recent.id, recent.title);
      }
      for (const row of runningGlobalQuery.data?.items ?? []) {
        titleById.set(row.id, row.title);
      }
      for (const runId of runningIds) {
        if (seenIds.has(runId)) continue;
        preemptSlots.push({
          id: runId,
          title: titleById.get(runId) || "后台对话",
          running: true,
          unread: false,
          isActive: runId === activeId,
          settled: false,
          preempted: true,
        });
        seenIds.add(runId);
        if (preemptSlots.length >= 1) break;
      }
    }

    const combinedSessions = [...preemptSlots, ...primaryActive];
    const quickActions = primaryActive.length === 0 ? getSceneQuickActions(scene) : [];

    const allSlots: PillSlot[] = [];
    if (combinedSessions.length === 0 && quickActions.length > 0) {
      for (const act of quickActions) {
        allSlots.push({ kind: "action", key: `act:${act.key}`, action: act });
      }
    } else {
      for (const sess of combinedSessions) {
        allSlots.push({ kind: "session", key: `sess:${sess.id}`, session: sess });
      }
      // 仅当有抢占槽但没有本对象活跃会话时，紧跟补上冷启动快捷动作
      if (primaryActive.length === 0 && quickActions.length > 0) {
        allSlots.push({
          kind: "action",
          key: `act:${quickActions[0].key}`,
          action: quickActions[0],
        });
      }
    }

    const extraSettled = isEntityDetail ? primarySettled : [];
    const hasMenuExtras = isEntityDetail && (extraSettled.length > 0 || sceneRows.length > 0);
    const hasOverflow = allSlots.length > MAX_VISIBLE_NO_OVERFLOW || hasMenuExtras;
    const visibleCount = hasOverflow ? MAX_VISIBLE_WITH_OVERFLOW : MAX_VISIBLE_NO_OVERFLOW;

    const vis = allSlots.slice(0, visibleCount);
    const ovActive = allSlots
      .slice(visibleCount)
      .filter((slot): slot is Extract<PillSlot, { kind: "session" }> => slot.kind === "session")
      .map((slot) => slot.session);

    return {
      visibleSlots: vis,
      overflowActive: ovActive,
      overflowSettled: extraSettled,
      totalOverflowCount: ovActive.length + extraSettled.length,
    };
  }, [
    chatWorkspace.dockRecentSessions,
    chatWorkspace.lastActiveSession,
    chatWorkspace.unreadCompletedSessions,
    isEntityDetail,
    isEntityList,
    runningGlobalQuery.data?.items,
    runningIds,
    scene,
    sceneSessionsQuery.data?.items,
  ]);

  if (visibleSlots.length === 0 && overflowActive.length === 0 && overflowSettled.length === 0) {
    return null;
  }

  function openSession(item: PillSessionItem) {
    setMoreOpen(false);
    clearSessionUnreadCompleted(item.id);
    setLastActiveSession({ id: item.id, title: item.title });

    const topicSuffix =
      isEntityDetail && !item.preempted
        ? `?topic=${encodeURIComponent(`${scene.entityType}:${scene.entityId}`)}`
        : "";
    const targetUrl = `/chat/${item.id}${topicSuffix}`;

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
      navigate(targetUrl, { state: handoff });
      return;
    }
    navigate(targetUrl);
  }

  function runQuickAction(action: SceneQuickAction) {
    setMoreOpen(false);
    const topicQuery = isEntityDetail
      ? `?topic=${encodeURIComponent(`${scene.entityType}:${scene.entityId}`)}`
      : "";
    const mention =
      isEntityDetail && action.includeEntityMention
        ? [{ type: scene.entityType as TopicEntityType, id: scene.entityId, label: entityLabel }]
        : [];
    const handoff = buildChatHandoffState({
      ...(action.prefillInput ? { prefillInput: action.prefillInput } : {}),
      ...(action.skillId ? { prefillSkillId: action.skillId } : {}),
      ...(mention.length > 0 ? { prefillMentions: mention } : {}),
    });
    navigate(`/chat${topicQuery}`, { state: handoff });
  }

  const showMoreButton =
    totalOverflowCount > 0 || (isEntityDetail && (sceneSessionsQuery.data?.items?.length ?? 0) > 0);

  return (
    <div className="glass-session-pills-bar" role="navigation" aria-label="场景上下文与对话快捷栏">
      <div className="glass-session-pills-row">
        {visibleSlots.map((slot) => {
          if (slot.kind === "action") {
            return (
              <button
                key={slot.key}
                type="button"
                className="glass-session-pill is-scene-action"
                title={slot.action.label}
                onClick={() => runQuickAction(slot.action)}
              >
                <Sparkles size={12} className="glass-session-pill-icon is-accent" />
                <span className="glass-session-pill-title">{slot.action.label}</span>
              </button>
            );
          }
          const item = slot.session;
          return (
            <button
              key={slot.key}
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
          );
        })}

        {showMoreButton ? (
          <div className="glass-session-more-anchor" ref={moreRef}>
            <button
              type="button"
              className={"glass-session-pill is-more" + (moreOpen ? " is-open" : "")}
              aria-expanded={moreOpen}
              aria-haspopup="menu"
              onClick={() => setMoreOpen((v) => !v)}
            >
              <span>{totalOverflowCount > 0 ? `更多 +${totalOverflowCount}` : "更多"}</span>
              <ChevronDown size={12} />
            </button>

            {moreOpen ? (
              <div className="glass-session-more-popover" role="menu" aria-label="更多相关对话">
                {overflowActive.map((item) => (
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

                {overflowSettled.length > 0 ? (
                  <>
                    {overflowActive.length > 0 ? (
                      <div className="glass-session-more-divider" />
                    ) : null}
                    <div className="glass-session-more-section-label">已沉降历史</div>
                    {overflowSettled.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        role="menuitem"
                        className="glass-session-more-item is-settled"
                        onClick={() => openSession(item)}
                      >
                        <MessageSquare size={12} />
                        <span className="glass-session-more-title">{item.title}</span>
                      </button>
                    ))}
                  </>
                ) : null}

                {isEntityDetail ? (
                  <>
                    <div className="glass-session-more-divider" />
                    <button
                      type="button"
                      role="menuitem"
                      className="glass-session-more-item is-new"
                      onClick={() => {
                        setMoreOpen(false);
                        setTopicDrawerOpen(true);
                      }}
                    >
                      <Layers size={12} />
                      <span>查看主题汇总</span>
                    </button>
                  </>
                ) : null}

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

      {isEntityDetail && topicDrawerOpen ? (
        <EntitySessionsDrawer
          open
          entityType={scene.entityType}
          entityId={scene.entityId}
          entityLabel={entityLabel}
          onClose={() => setTopicDrawerOpen(false)}
        />
      ) : null}
    </div>
  );
}
