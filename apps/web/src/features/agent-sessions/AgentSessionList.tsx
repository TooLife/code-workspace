/**
 * 展示落在当前 Workspace 上的本机 Agent 会话。列表由助手读取浏览器所在电脑的日志，
 * 页面可见时每 5 秒刷新；点击后按工具协议恢复会话。
 */
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api, formatTime } from "../../shared/api/client";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
export type AgentSessionStatus =
  "unknown" | "processing" | "completed" | "waiting" | "interrupted" | "failed";

export const SESSION_STATUS_LABELS: Record<AgentSessionStatus, string> = {
  unknown: "未知",
  processing: "处理中",
  completed: "已完成",
  waiting: "等待操作",
  interrupted: "已中断",
  failed: "失败",
};

export type AgentSession = {
  status: AgentSessionStatus;
  id: string;
  tool: "cursor" | "claude" | "codex" | "opencode";
  title: string;
  cwd: string;
  updatedAt: string;
};

export const AGENT_LABELS: Record<AgentSession["tool"], string> = {
  cursor: "Cursor",
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
};

/** 虚拟 Workspace 没有本机目录，不能关联会话。嵌入需求页时文案更短。 */
export function agentSessionMessage(
  virtual: boolean,
  embedded: boolean,
  loading: boolean,
  count: number,
): string | undefined {
  if (virtual)
    return embedded
      ? "虚拟 Workspace 暂无本地会话"
      : "虚拟 Workspace 没有本地目录，不能关联 Agent 会话。";
  if (loading) return "正在查找会话…";
  if (!count) return embedded ? "暂无会话" : "还没有落在这个 Workspace 目录上的会话。";
}

export function AgentSessionList({
  workspaceId,
  virtual,
  embedded = false,
}: {
  workspaceId: string;
  virtual: boolean;
  embedded?: boolean;
}) {
  const sessions = useQuery({
    queryKey: ["agent-sessions", workspaceId],
    queryFn: () =>
      api<{ linked: boolean; sessions: AgentSession[] }>(
        "/workspaces/" + workspaceId + "/agent-sessions",
      ),
    enabled: !virtual,
    refetchInterval: 5000,
  });
  const open = useMutation({
    mutationFn: (item: AgentSession) =>
      api("/workspaces/" + workspaceId + "/agent-sessions/open", {
        method: "POST",
        body: JSON.stringify({ tool: item.tool, id: item.id }),
      }),
  });
  const [expanded, setExpanded] = useState(false);
  const items = sessions.data?.sessions ?? [];
  const shown = embedded && !expanded ? items.slice(0, 4) : items;
  const rest = items.length - shown.length;
  const message = sessions.error
    ? undefined
    : agentSessionMessage(virtual, embedded, sessions.isLoading, items.length);
  const body = sessions.error ? (
    <ErrorState error={sessions.error} />
  ) : message ? (
    <p className="workspace-session-empty">{message}</p>
  ) : (
    <div className="workspace-sessions">
      {shown.map((item) => (
        <div className="workspace-session-row" key={item.tool + ":" + item.id}>
          <button
            type="button"
            className="workspace-session"
            disabled={
              open.isPending && open.variables?.tool === item.tool && open.variables?.id === item.id
            }
            title={item.title + " · 在 " + AGENT_LABELS[item.tool] + " 中打开"}
            onClick={() => open.mutate(item)}
          >
            <span className="session-tool">{AGENT_LABELS[item.tool]}</span>
            <span>
              <strong>{item.title}</strong>
              <small>{formatTime(item.updatedAt)}</small>
            </span>
          </button>
          <span
            className={"session-status " + (item.status ?? "unknown")}
            title="自动读取 Agent 最新一轮会话状态；已完成表示本轮回复结束"
          >
            {SESSION_STATUS_LABELS[item.status ?? "unknown"]}
          </span>
        </div>
      ))}
      {rest > 0 && (
        <button
          type="button"
          className="requirement-session-more"
          onClick={() => setExpanded(true)}
        >
          还有 {rest} 个会话
        </button>
      )}
      {open.error && <ErrorState error={open.error} />}
    </div>
  );
  if (!embedded) return body;
  const count = !virtual && !sessions.isLoading && !sessions.error ? String(items.length) : "";
  return (
    <div className="requirement-session-block">
      <div className="requirement-session-label">Agent 会话{count && <span>{count}</span>}</div>
      {body}
    </div>
  );
}
