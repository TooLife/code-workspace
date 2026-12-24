import { useSyncExternalStore } from "react";
import type { ChatAttachment, ChatMention } from "../api/chat.ts";

export const NEW_CHAT_DRAFT_KEY = "__new__";
const STORAGE_KEY = "cwm.chat.workspace.v1";

export type ChatComposerDraft = {
  input: string;
  mentions: ChatMention[];
  attachments: ChatAttachment[];
  skillId: string;
};

export type LastActiveChatSession = {
  id: string;
  title: string;
};

export type QuickDockTarget = "active" | "new";

export type ChatWorkspaceStoreState = {
  openTabs: string[];
  drafts: Record<string, ChatComposerDraft>;
  runningSessions: string[];
  lastActiveSession: LastActiveChatSession | null;
  quickDockMentions: ChatMention[];
  quickDockTarget: QuickDockTarget;
};

export const EMPTY_CHAT_DRAFT: ChatComposerDraft = {
  input: "",
  mentions: [],
  attachments: [],
  skillId: "",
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
  return { input, mentions, attachments, skillId };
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

function readInitialState(): ChatWorkspaceStoreState {
  try {
    const raw = window.sessionStorage?.getItem(STORAGE_KEY);
    if (!raw) {
      return {
        openTabs: [],
        drafts: {},
        runningSessions: [],
        lastActiveSession: null,
        quickDockMentions: [],
        quickDockTarget: "active",
      };
    }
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
        if (hasDraftContent(clean) || clean.input.length > 0) {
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
    return {
      openTabs,
      drafts,
      runningSessions: [],
      lastActiveSession,
      quickDockMentions,
      quickDockTarget,
    };
  } catch {
    return {
      openTabs: [],
      drafts: {},
      runningSessions: [],
      lastActiveSession: null,
      quickDockMentions: [],
      quickDockTarget: "active",
    };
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
        quickDockMentions: next.quickDockMentions,
        quickDockTarget: next.quickDockTarget,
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
  const keep = hasDraftContent(nextDraft) || nextDraft.input.length > 0;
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
  const nextDrafts = { ...state.drafts };
  delete nextDrafts[key];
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
  if (
    state.lastActiveSession?.id === clean?.id &&
    state.lastActiveSession?.title === clean?.title
  ) {
    return;
  }
  persist({ ...state, lastActiveSession: clean });
}

export function updateLastActiveSessionTitle(id: string, title: string): void {
  const cleanTitle = title.trim();
  if (!id || !cleanTitle || state.lastActiveSession?.id !== id) return;
  if (state.lastActiveSession.title === cleanTitle) return;
  persist({ ...state, lastActiveSession: { id, title: cleanTitle } });
}

export function clearLastActiveSession(id?: string): void {
  if (!state.lastActiveSession) return;
  if (id && state.lastActiveSession.id !== id) return;
  persist({ ...state, lastActiveSession: null });
}

export function addQuickDockMention(mention: ChatMention): void {
  const cleanId = mention.id.trim();
  const cleanLabel = mention.label.trim();
  if (!cleanId || !cleanLabel) return;
  const key = `${mention.type}:${cleanId}`;
  if (state.quickDockMentions.some((item) => `${item.type}:${item.id}` === key)) {
    return;
  }
  persist({
    ...state,
    quickDockMentions: [
      ...state.quickDockMentions,
      { type: mention.type, id: cleanId, label: cleanLabel },
    ],
  });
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
  state = {
    openTabs: [],
    drafts: {},
    runningSessions: [],
    lastActiveSession: null,
    quickDockMentions: [],
    quickDockTarget: "active",
  };
  try {
    window.sessionStorage?.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
  for (const listener of listeners) listener();
}
