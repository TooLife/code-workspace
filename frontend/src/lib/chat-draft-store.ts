import { useSyncExternalStore } from "react";
import type { ChatAttachment, ChatMention } from "../api/chat.ts";
import type { ManagedCliPermissionMode } from "../api/local.ts";
import type { WorkerAgentId } from "../api/workspace-artifacts.ts";
import type { ChatHandoffState } from "./agent-handoff.ts";
import {
  ensureMentionsInText,
  insertMentionAtCursor,
  reconcileMentionsWithText,
} from "./inline-mentions.ts";

export const NEW_CHAT_DRAFT_KEY = "__new__";
const STORAGE_KEY = "cwm.chat.workspace.v1";
const VALID_WORKER_AGENTS = new Set<WorkerAgentId>(["claude", "grok", "codex", "antigravity"]);

export type ChatComposerDraft = {
  input: string;
  mentions: ChatMention[];
  attachments: ChatAttachment[];
  skillId: string;
  workerAgents?: WorkerAgentId[];
  permissionMode?: ManagedCliPermissionMode;
  autoDispatch?: boolean;
};

export type LastActiveChatSession = {
  id: string;
  title: string;
};

export type DockRecentSession = {
  id: string;
  title: string;
  updatedAt: string;
};

export type QuickDockTarget = "active" | "new";

export type ChatWorkspaceStoreState = {
  openTabs: string[];
  drafts: Record<string, ChatComposerDraft>;
  runningSessions: string[];
  lastActiveSession: LastActiveChatSession | null;
  quickDockInput: string;
  quickDockSkillId: string;
  quickDockMentions: ChatMention[];
  quickDockWorkerAgents: WorkerAgentId[];
  quickDockPermissionMode: ManagedCliPermissionMode;
  quickDockAutoDispatch: boolean;
  quickDockTarget: QuickDockTarget;
  quickDockFocusNonce: number;
  dockRecentSessions: DockRecentSession[];
  unreadCompletedSessions: string[];
};

export const EMPTY_CHAT_DRAFT: ChatComposerDraft = {
  input: "",
  mentions: [],
  attachments: [],
  skillId: "",
  workerAgents: [],
  permissionMode: "edit",
  autoDispatch: false,
};

export function hasDraftContent(draft?: ChatComposerDraft | null): boolean {
  if (!draft) return false;
  return Boolean(
    draft.input.trim() ||
    draft.mentions.length > 0 ||
    (draft.attachments?.length ?? 0) > 0 ||
    draft.skillId.trim(),
  );
}

function sanitizeWorkerAgentsList(raw: unknown): WorkerAgentId[] {
  if (!Array.isArray(raw)) return [];
  const out: WorkerAgentId[] = [];
  for (const item of raw) {
    if (typeof item === "string" && VALID_WORKER_AGENTS.has(item as WorkerAgentId)) {
      const id = item as WorkerAgentId;
      if (!out.includes(id)) out.push(id);
    }
  }
  return out;
}

function sanitizePermissionMode(raw: unknown): ManagedCliPermissionMode {
  if (raw === "plan" || raw === "auto") return raw;
  return "edit";
}

function sanitizeDraft(raw: unknown): ChatComposerDraft {
  if (!raw || typeof raw !== "object") return { ...EMPTY_CHAT_DRAFT };
  const record = raw as Record<string, unknown>;
  const input = typeof record.input === "string" ? record.input : "";
  const skillId = typeof record.skillId === "string" ? record.skillId : "";
  const mentions = Array.isArray(record.mentions)
    ? record.mentions.filter(
        (item): item is ChatMention =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof (item as ChatMention).id === "string" &&
          typeof (item as ChatMention).label === "string" &&
          typeof (item as ChatMention).type === "string",
      )
    : [];
  const attachments = Array.isArray(record.attachments)
    ? record.attachments.filter(
        (item): item is ChatAttachment =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof (item as ChatAttachment).id === "string" &&
          typeof (item as ChatAttachment).url === "string" &&
          typeof (item as ChatAttachment).filename === "string",
      )
    : [];
  const workerAgents = sanitizeWorkerAgentsList(record.workerAgents);
  const permissionMode = sanitizePermissionMode(record.permissionMode);
  const autoDispatch = Boolean(record.autoDispatch);
  return { input, mentions, attachments, skillId, workerAgents, permissionMode, autoDispatch };
}

function sanitizeMentionsList(raw: unknown): ChatMention[] {
  if (!Array.isArray(raw)) return [];
  const list = raw.filter(
    (item): item is ChatMention =>
      Boolean(item) &&
      typeof item === "object" &&
      typeof (item as ChatMention).id === "string" &&
      Boolean((item as ChatMention).id.trim()) &&
      typeof (item as ChatMention).label === "string" &&
      Boolean((item as ChatMention).label.trim()) &&
      typeof (item as ChatMention).type === "string",
  );
  const seen = new Set<string>();
  return list.filter((item) => {
    const key = `${item.type}:${item.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function sanitizeLastActiveSession(raw: unknown): LastActiveChatSession | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const id = typeof rec.id === "string" ? rec.id.trim() : "";
  if (!id || id === NEW_CHAT_DRAFT_KEY) return null;
  const title = typeof rec.title === "string" && rec.title.trim() ? rec.title.trim() : "对话";
  return { id, title };
}

function sanitizeDockRecentSessions(raw: unknown): DockRecentSession[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: DockRecentSession[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    if (!id || id === NEW_CHAT_DRAFT_KEY || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      title: typeof rec.title === "string" && rec.title.trim() ? rec.title.trim() : "对话",
      updatedAt:
        typeof rec.updatedAt === "string" && rec.updatedAt
          ? rec.updatedAt
          : new Date().toISOString(),
    });
  }
  return out.slice(0, 20);
}

function createEmptyStoreState(): ChatWorkspaceStoreState {
  return {
    openTabs: [],
    drafts: {},
    runningSessions: [],
    lastActiveSession: null,
    quickDockInput: "",
    quickDockSkillId: "",
    quickDockMentions: [],
    quickDockWorkerAgents: [],
    quickDockPermissionMode: "edit",
    quickDockAutoDispatch: false,
    quickDockTarget: "active",
    quickDockFocusNonce: 0,
    dockRecentSessions: [],
    unreadCompletedSessions: [],
  };
}

function readInitialState(): ChatWorkspaceStoreState {
  try {
    const raw = window.sessionStorage?.getItem(STORAGE_KEY);
    if (!raw) return createEmptyStoreState();
    const parsed = JSON.parse(raw) as Partial<ChatWorkspaceStoreState>;
    const openTabs = Array.isArray(parsed.openTabs)
      ? parsed.openTabs.filter(
          (id, idx, arr): id is string =>
            typeof id === "string" && id.length > 0 && arr.indexOf(id) === idx,
        )
      : [];
    const drafts: Record<string, ChatComposerDraft> = {};
    if (parsed.drafts && typeof parsed.drafts === "object") {
      for (const [key, value] of Object.entries(parsed.drafts)) {
        const clean = sanitizeDraft(value);
        if (
          hasDraftContent(clean) ||
          clean.input.length > 0 ||
          (clean.workerAgents?.length ?? 0) > 0
        ) {
          drafts[key] = clean;
        }
      }
    }
    if (hasDraftContent(drafts[NEW_CHAT_DRAFT_KEY]) && !openTabs.includes(NEW_CHAT_DRAFT_KEY)) {
      openTabs.push(NEW_CHAT_DRAFT_KEY);
    }
    const lastActiveSession = sanitizeLastActiveSession(parsed.lastActiveSession);
    const quickDockMentions = sanitizeMentionsList(parsed.quickDockMentions);
    const quickDockTarget: QuickDockTarget = parsed.quickDockTarget === "new" ? "new" : "active";
    const dockRecentSessions = sanitizeDockRecentSessions(parsed.dockRecentSessions);
    const unreadCompletedSessions = Array.isArray(parsed.unreadCompletedSessions)
      ? [
          ...new Set(
            parsed.unreadCompletedSessions.filter(
              (s): s is string => typeof s === "string" && Boolean(s),
            ),
          ),
        ]
      : [];
    return {
      openTabs,
      drafts,
      runningSessions: [],
      lastActiveSession,
      quickDockInput: typeof parsed.quickDockInput === "string" ? parsed.quickDockInput : "",
      quickDockSkillId: typeof parsed.quickDockSkillId === "string" ? parsed.quickDockSkillId : "",
      quickDockMentions,
      quickDockWorkerAgents: sanitizeWorkerAgentsList(parsed.quickDockWorkerAgents),
      quickDockPermissionMode: sanitizePermissionMode(parsed.quickDockPermissionMode),
      quickDockAutoDispatch: Boolean(parsed.quickDockAutoDispatch),
      quickDockTarget,
      quickDockFocusNonce: 0,
      dockRecentSessions,
      unreadCompletedSessions,
    };
  } catch {
    return createEmptyStoreState();
  }
}

let state: ChatWorkspaceStoreState = readInitialState();
const listeners = new Set<() => void>();

function persist(next: ChatWorkspaceStoreState) {
  state = next;
  try {
    window.sessionStorage?.setItem(
      STORAGE_KEY,
      JSON.stringify({
        openTabs: next.openTabs,
        drafts: next.drafts,
        lastActiveSession: next.lastActiveSession,
        quickDockInput: next.quickDockInput,
        quickDockSkillId: next.quickDockSkillId,
        quickDockMentions: next.quickDockMentions,
        quickDockWorkerAgents: next.quickDockWorkerAgents,
        quickDockPermissionMode: next.quickDockPermissionMode,
        quickDockAutoDispatch: next.quickDockAutoDispatch,
        quickDockTarget: next.quickDockTarget,
        dockRecentSessions: next.dockRecentSessions,
        unreadCompletedSessions: next.unreadCompletedSessions,
      }),
    );
  } catch {
    // ignore storage quota or restricted environments
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): ChatWorkspaceStoreState {
  return state;
}

export function useChatWorkspaceState(): ChatWorkspaceStoreState {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function setChatDraft(
  key: string,
  updater: ChatComposerDraft | ((prev: ChatComposerDraft) => ChatComposerDraft),
): void {
  const prev = state.drafts[key] ?? EMPTY_CHAT_DRAFT;
  const nextDraft = typeof updater === "function" ? updater(prev) : updater;
  const keep =
    hasDraftContent(nextDraft) ||
    nextDraft.input.length > 0 ||
    (nextDraft.workerAgents?.length ?? 0) > 0;
  const nextDrafts = { ...state.drafts };
  if (keep) nextDrafts[key] = nextDraft;
  else delete nextDrafts[key];

  let nextTabs = state.openTabs;
  if (key === NEW_CHAT_DRAFT_KEY) {
    if (hasDraftContent(nextDraft) && !nextTabs.includes(NEW_CHAT_DRAFT_KEY)) {
      nextTabs = [...nextTabs, NEW_CHAT_DRAFT_KEY];
    } else if (!hasDraftContent(nextDraft) && nextTabs.includes(NEW_CHAT_DRAFT_KEY)) {
      nextTabs = nextTabs.filter((id) => id !== NEW_CHAT_DRAFT_KEY);
    }
  }
  persist({ ...state, openTabs: nextTabs, drafts: nextDrafts });
}

export function clearChatDraft(key: string): void {
  const prev = state.drafts[key];
  const nextDrafts = { ...state.drafts };
  // Keep selected worker routing engine preference in same session draft? Clear content/mentions/attachments/skill only if workerAgents set?
  // Better: clear full draft cleanly as expected by existing tests; worker routing persists if user re-selects or we keep workerAgents only on non-empty.
  if (prev?.workerAgents?.length) {
    nextDrafts[key] = {
      ...EMPTY_CHAT_DRAFT,
      workerAgents: prev.workerAgents,
      permissionMode: prev.permissionMode ?? "edit",
      autoDispatch: Boolean(prev.autoDispatch),
    };
  } else {
    delete nextDrafts[key];
  }
  const nextTabs =
    key === NEW_CHAT_DRAFT_KEY
      ? state.openTabs.filter((id) => id !== NEW_CHAT_DRAFT_KEY)
      : state.openTabs;
  persist({ ...state, openTabs: nextTabs, drafts: nextDrafts });
}

export function ensureChatTab(tabId: string): void {
  if (!tabId || state.openTabs.includes(tabId)) return;
  persist({ ...state, openTabs: [...state.openTabs, tabId] });
}

export function replaceChatTab(oldId: string, newId: string): void {
  if (!newId) return;
  const filtered = state.openTabs.filter((id) => id !== newId);
  const index = filtered.indexOf(oldId);
  const nextTabs =
    index >= 0
      ? [...filtered.slice(0, index), newId, ...filtered.slice(index + 1)]
      : [...filtered, newId];
  const nextDrafts = { ...state.drafts };
  if (oldId === NEW_CHAT_DRAFT_KEY) delete nextDrafts[NEW_CHAT_DRAFT_KEY];
  persist({ ...state, openTabs: nextTabs, drafts: nextDrafts });
}

export function removeChatTab(tabId: string): void {
  const nextTabs = state.openTabs.filter((id) => id !== tabId);
  const nextDrafts = { ...state.drafts };
  delete nextDrafts[tabId];
  let nextLastActive = state.lastActiveSession;
  if (nextLastActive?.id === tabId) {
    const remainingPersisted = nextTabs.filter((id) => id !== NEW_CHAT_DRAFT_KEY);
    const fallbackId = remainingPersisted[remainingPersisted.length - 1];
    nextLastActive = fallbackId ? { id: fallbackId, title: "对话" } : null;
  }
  persist({
    ...state,
    openTabs: nextTabs,
    drafts: nextDrafts,
    lastActiveSession: nextLastActive,
  });
}

export function setLastActiveSession(session: LastActiveChatSession | null): void {
  const clean = sanitizeLastActiveSession(session);
  const nextRecent = clean
    ? [
        { id: clean.id, title: clean.title, updatedAt: new Date().toISOString() },
        ...state.dockRecentSessions.filter((item) => item.id !== clean.id),
      ].slice(0, 20)
    : state.dockRecentSessions;
  if (
    state.lastActiveSession?.id === clean?.id &&
    state.lastActiveSession?.title === clean?.title &&
    nextRecent.length === state.dockRecentSessions.length &&
    nextRecent[0]?.id === state.dockRecentSessions[0]?.id &&
    nextRecent[0]?.title === state.dockRecentSessions[0]?.title
  ) {
    return;
  }
  persist({ ...state, lastActiveSession: clean, dockRecentSessions: nextRecent });
}

export function recordDockSession(session: LastActiveChatSession): void {
  const clean = sanitizeLastActiveSession(session);
  if (!clean) return;
  const nextRecent = [
    { id: clean.id, title: clean.title, updatedAt: new Date().toISOString() },
    ...state.dockRecentSessions.filter((item) => item.id !== clean.id),
  ].slice(0, 20);
  const nextLastActive =
    state.lastActiveSession?.id === clean.id ? clean : (state.lastActiveSession ?? clean);
  persist({
    ...state,
    lastActiveSession: nextLastActive,
    dockRecentSessions: nextRecent,
  });
}

export function updateLastActiveSessionTitle(id: string, title: string): void {
  const cleanTitle = title.trim();
  if (!id || !cleanTitle) return;
  const nextLastActive =
    state.lastActiveSession?.id === id ? { id, title: cleanTitle } : state.lastActiveSession;
  const hasInRecent = state.dockRecentSessions.some((item) => item.id === id);
  const nextRecent = hasInRecent
    ? state.dockRecentSessions.map((item) =>
        item.id === id ? { ...item, title: cleanTitle, updatedAt: new Date().toISOString() } : item,
      )
    : state.dockRecentSessions;
  if (nextLastActive?.title === state.lastActiveSession?.title && !hasInRecent) {
    return;
  }
  persist({ ...state, lastActiveSession: nextLastActive, dockRecentSessions: nextRecent });
}

export function clearLastActiveSession(id?: string): void {
  const nextLastActive = !id || state.lastActiveSession?.id === id ? null : state.lastActiveSession;
  const nextRecent = id
    ? state.dockRecentSessions.filter((item) => item.id !== id)
    : state.dockRecentSessions;
  const nextUnread = id
    ? state.unreadCompletedSessions.filter((item) => item !== id)
    : state.unreadCompletedSessions;
  if (
    nextLastActive === state.lastActiveSession &&
    nextRecent.length === state.dockRecentSessions.length &&
    nextUnread.length === state.unreadCompletedSessions.length
  ) {
    return;
  }
  persist({
    ...state,
    lastActiveSession: nextLastActive,
    dockRecentSessions: nextRecent,
    unreadCompletedSessions: nextUnread,
  });
}

export function markSessionUnreadCompleted(sessionId: string): void {
  if (!sessionId || state.unreadCompletedSessions.includes(sessionId)) return;
  persist({
    ...state,
    unreadCompletedSessions: [...state.unreadCompletedSessions, sessionId],
  });
}

export function clearSessionUnreadCompleted(sessionId: string): void {
  if (!sessionId || !state.unreadCompletedSessions.includes(sessionId)) return;
  persist({
    ...state,
    unreadCompletedSessions: state.unreadCompletedSessions.filter((id) => id !== sessionId),
  });
}

/** 将页面中的实体、Skill 或预填指令原地注入底部浮窗，不触发路由跳转（@引用直接进入输入框行内）。 */
export function stageIntoQuickDock(handoff: ChatHandoffState): void {
  const incomingMentions = sanitizeMentionsList(handoff.prefillMentions ?? []);
  const mergedMentions = sanitizeMentionsList([...state.quickDockMentions, ...incomingMentions]);
  const baseInput =
    handoff.prefillInput !== undefined && handoff.prefillInput !== ""
      ? handoff.prefillInput
      : state.quickDockInput;
  const nextInput = ensureMentionsInText(baseInput, incomingMentions);
  const reconciledMentions = reconcileMentionsWithText(nextInput, mergedMentions);
  const nextSkillId =
    handoff.prefillSkillId !== undefined && handoff.prefillSkillId !== ""
      ? handoff.prefillSkillId
      : state.quickDockSkillId;
  const nextWorkers = handoff.prefillWorkerAgents?.length
    ? sanitizeWorkerAgentsList(handoff.prefillWorkerAgents)
    : state.quickDockWorkerAgents;
  const nextPerm = handoff.prefillPermissionMode ?? state.quickDockPermissionMode;
  const nextAutoDispatch =
    handoff.prefillAutoDispatch !== undefined
      ? Boolean(handoff.prefillAutoDispatch)
      : state.quickDockAutoDispatch;

  persist({
    ...state,
    quickDockInput: nextInput,
    quickDockSkillId: nextSkillId,
    quickDockMentions: reconciledMentions,
    quickDockWorkerAgents: nextWorkers,
    quickDockPermissionMode: nextPerm,
    quickDockAutoDispatch: nextAutoDispatch,
    quickDockFocusNonce: state.quickDockFocusNonce + 1,
  });
}

export function setQuickDockInput(value: string): void {
  const nextMentions = reconcileMentionsWithText(value, state.quickDockMentions);
  if (state.quickDockInput === value && nextMentions === state.quickDockMentions) return;
  persist({ ...state, quickDockInput: value, quickDockMentions: nextMentions });
}

export function setQuickDockInputAndMentions(value: string, mentions: ChatMention[]): void {
  const cleanMentions = reconcileMentionsWithText(value, sanitizeMentionsList(mentions));
  persist({ ...state, quickDockInput: value, quickDockMentions: cleanMentions });
}

export function setQuickDockSkillId(skillId: string): void {
  const clean = skillId.trim();
  if (state.quickDockSkillId === clean) return;
  persist({ ...state, quickDockSkillId: clean });
}

export function setQuickDockWorkerRouting(patch: {
  agents?: WorkerAgentId[];
  permissionMode?: ManagedCliPermissionMode;
  autoDispatch?: boolean;
}): void {
  const nextAgents =
    patch.agents !== undefined
      ? sanitizeWorkerAgentsList(patch.agents)
      : state.quickDockWorkerAgents;
  const nextPerm =
    patch.permissionMode !== undefined
      ? sanitizePermissionMode(patch.permissionMode)
      : state.quickDockPermissionMode;
  const nextAuto =
    patch.autoDispatch !== undefined ? Boolean(patch.autoDispatch) : state.quickDockAutoDispatch;
  persist({
    ...state,
    quickDockWorkerAgents: nextAgents,
    quickDockPermissionMode: nextPerm,
    quickDockAutoDispatch: nextAuto,
  });
}

export function clearQuickDockDraft(): void {
  persist({
    ...state,
    quickDockInput: "",
    quickDockSkillId: "",
    quickDockMentions: [],
  });
}

export function addQuickDockMention(
  mention: ChatMention,
  options?: { cursorStart?: number | null; cursorEnd?: number | null },
): number | null {
  const cleanId = mention.id.trim();
  const cleanLabel = mention.label.trim();
  if (!cleanId || !cleanLabel) return null;
  const normalized: ChatMention = { type: mention.type, id: cleanId, label: cleanLabel };
  const key = `${mention.type}:${cleanId}`;
  const exists = state.quickDockMentions.some((item) => `${item.type}:${item.id}` === key);
  const nextMentions = exists ? state.quickDockMentions : [...state.quickDockMentions, normalized];
  const { nextText, nextCursor } = insertMentionAtCursor(state.quickDockInput, normalized, {
    cursorStart: options?.cursorStart,
    cursorEnd: options?.cursorEnd,
    existingMentions: state.quickDockMentions,
  });
  if (exists && nextText === state.quickDockInput) return nextCursor;
  persist({
    ...state,
    quickDockInput: nextText,
    quickDockMentions: nextMentions,
  });
  return nextCursor;
}

export function removeQuickDockMention(type: ChatMention["type"], id: string): void {
  const next = state.quickDockMentions.filter((item) => !(item.type === type && item.id === id));
  if (next.length === state.quickDockMentions.length) return;
  persist({ ...state, quickDockMentions: next });
}

export function clearQuickDockMentions(): void {
  if (state.quickDockMentions.length === 0) return;
  persist({ ...state, quickDockMentions: [] });
}

export function setQuickDockTarget(target: QuickDockTarget): void {
  if (state.quickDockTarget === target) return;
  persist({ ...state, quickDockTarget: target });
}

export function markSessionRunning(sessionId: string): void {
  if (!sessionId || state.runningSessions.includes(sessionId)) return;
  persist({ ...state, runningSessions: [...state.runningSessions, sessionId] });
}

export function transferRunningSession(fromId: string, toId: string): void {
  if (!toId) return;
  const filtered = state.runningSessions.filter((id) => id !== fromId && id !== toId);
  persist({ ...state, runningSessions: [...filtered, toId] });
}

export function clearSessionRunning(sessionId: string): void {
  if (!sessionId || !state.runningSessions.includes(sessionId)) return;
  persist({
    ...state,
    runningSessions: state.runningSessions.filter((id) => id !== sessionId),
  });
}

export function resetChatDraftStore(): void {
  state = createEmptyStoreState();
  try {
    window.sessionStorage?.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
  for (const listener of listeners) listener();
}
