/**
 * 本机 Agent 会话的统一形状。各工具的日志格式不同，读完后都收成这条记录，
 * 页面只依赖这些字段，不直接解析各工具的文件。
 */
export type AgentTool = "cursor" | "claude" | "codex" | "opencode" | "antigravity" | "grok";

/**
 * 只描述最新一轮，不表示需求已验收。
 * unknown：日志缺失、损坏，或未结束活动已超过 5 分钟。
 * waiting：Cursor 有需要用户处理的阻塞动作。
 */
export type AgentSessionStatus =
  "unknown" | "processing" | "completed" | "waiting" | "interrupted" | "failed";

export type AgentSessionRecord = {
  id: string;
  tool: AgentTool;
  title: string;
  cwd: string;
  updatedAt: string;
  status: AgentSessionStatus;
};

/** 用来判断一条会话是否属于当前 Workspace：副本目录、工作区文件、各仓库挂载路径。 */
export type SessionScope = { containerDir: string; workspaceFile: string; mountPaths: string[] };
