export type AgentTool = "cursor" | "claude" | "codex" | "opencode";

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

export type SessionScope = { containerDir: string; workspaceFile: string; mountPaths: string[] };
