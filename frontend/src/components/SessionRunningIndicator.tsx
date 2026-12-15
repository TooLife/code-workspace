import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import { useActiveChatSessions, type ActiveChatSession } from "../api/chat.ts";
import { useChatWorkspaceState } from "../lib/chat-draft-store.ts";

/**
 * Merges instant frontend streaming session state with authoritative local client
 * `/local/agent/active-sessions` (which survives tab switching, page navigation,
 * and reloads for detached long-running Skills). Also invalidates session caches
 * whenever a background session finishes.
 */
export function useRunningChatSessions(): {
  runningIds: Set<string>;
  remoteRunningIds: Set<string>;
  remoteById: Map<string, ActiveChatSession>;
} {
  const queryClient = useQueryClient();
  const { runningSessions } = useChatWorkspaceState();
  const activeQuery = useActiveChatSessions(runningSessions.length > 0);
  const remoteItems = activeQuery.data?.items ?? [];

  const prevRemoteIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const nextRemoteIds = new Set(remoteItems.map((item) => item.sessionId));
    const finished: string[] = [];
    for (const prevId of prevRemoteIdsRef.current) {
      if (!nextRemoteIds.has(prevId)) finished.push(prevId);
    }
    prevRemoteIdsRef.current = nextRemoteIds;
    if (finished.length > 0) {
      void queryClient.invalidateQueries({ queryKey: ["chat-sessions"] });
      for (const sessionId of finished) {
        void queryClient.invalidateQueries({ queryKey: ["chat-session", sessionId] });
      }
    }
  }, [queryClient, remoteItems]);

  return useMemo(() => {
    const remoteById = new Map<string, ActiveChatSession>();
    const remoteRunningIds = new Set<string>();
    const runningIds = new Set<string>(runningSessions);
    for (const item of remoteItems) {
      remoteById.set(item.sessionId, item);
      remoteRunningIds.add(item.sessionId);
      runningIds.add(item.sessionId);
    }
    return { runningIds, remoteRunningIds, remoteById };
  }, [runningSessions, remoteItems]);
}

/**
 * Beautiful UI-inspired thin-stroke arc spinner for in-progress conversations.
 */
export function SessionRunningSpinner({
  size = 13,
  className = "",
}: {
  size?: number;
  className?: string;
}) {
  return (
    <svg
      className={"session-running-spinner" + (className ? " " + className : "")}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <circle
        className="session-running-track"
        cx="8"
        cy="8"
        r="5.75"
        stroke="currentColor"
        strokeWidth="1.75"
      />
      <path
        className="session-running-arc"
        d="M8 2.25A5.75 5.75 0 0 1 13.75 8"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
      />
    </svg>
  );
}

/**
 * Compact Beautiful UI status pill for sidebar conversation rows.
 */
export function SessionRunningBadge({ label = "进行中" }: { label?: string }) {
  return (
    <span className="session-running-pill" role="status" aria-label="会话进行中">
      <span>{label}</span>
    </span>
  );
}
