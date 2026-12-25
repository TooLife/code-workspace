/**
 * CWM 统一 Worker Agent 驱动基座（ACP-First + 插件化 SPI）核心契约。
 * 彻底解耦「执行引擎 Provider（Antigravity / Claude / Codex / Grok）」与「通信协议 Transport（ACP / Stream-JSON / Desktop Handoff）」。
 */
import type { ManagedCliAcceptanceReport, WorkspaceGitBaseline } from "../tools/cli-acceptance.ts";
import type { ManagedCliTool } from "../tools/cli-adapters.ts";

export const WORKER_AGENT_IDS = ["claude", "grok", "codex", "antigravity"] as const;
export type WorkerAgentId = (typeof WORKER_AGENT_IDS)[number];

export type WorkerTransportKind = "acp" | "stream_json" | "desktop_handoff";

export type WorkerPermissionMode = "plan" | "edit" | "auto";

export type WorkerPlanEntryStatus = "pending" | "in_progress" | "completed";
export type WorkerPlanEntryPriority = "high" | "medium" | "low";

export type WorkerPlanEntry = {
  content: string;
  priority?: WorkerPlanEntryPriority;
  status: WorkerPlanEntryStatus;
};

export type WorkerPermissionOptionKind =
  "allow_once" | "allow_always" | "reject_once" | "reject_always";

export type WorkerPermissionOption = {
  optionId: string;
  name: string;
  kind: WorkerPermissionOptionKind;
};

export type WorkerPermissionPrompt = {
  requestId: string;
  title: string;
  toolKind?: string;
  filePaths?: string[];
  rawInput?: unknown;
  options: WorkerPermissionOption[];
};

export type WorkerPermissionDecision =
  { outcome: "selected"; optionId: string } | { outcome: "cancelled" };

export type WorkerUsageTelemetry = {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  costUsd?: number;
  durationMs?: number;
};

export type CanonicalAgentEvent =
  | {
      seq: number;
      timestamp: string;
      kind: "session_ready";
      externalSessionId?: string;
      transport: WorkerTransportKind;
      model?: string;
    }
  | {
      seq: number;
      timestamp: string;
      kind: "thought_delta";
      text: string;
    }
  | {
      seq: number;
      timestamp: string;
      kind: "message_delta";
      text: string;
    }
  | {
      seq: number;
      timestamp: string;
      kind: "plan_update";
      entries: WorkerPlanEntry[];
    }
  | {
      seq: number;
      timestamp: string;
      kind: "tool_call";
      toolCallId: string;
      title: string;
      toolKind?: string;
      status: "pending" | "in_progress" | "completed" | "failed";
      filePaths?: string[];
      detail?: string;
    }
  | {
      seq: number;
      timestamp: string;
      kind: "permission_requested";
      requestId: string;
      title: string;
      toolKind?: string;
      options: WorkerPermissionOption[];
    }
  | {
      seq: number;
      timestamp: string;
      kind: "permission_resolved";
      requestId: string;
      decision: WorkerPermissionDecision;
      selectedLabel?: string;
    }
  | {
      seq: number;
      timestamp: string;
      kind: "usage_update";
      usage: WorkerUsageTelemetry;
    }
  | {
      seq: number;
      timestamp: string;
      kind: "turn_completed";
      stopReason: string;
      summary: string;
    }
  | {
      seq: number;
      timestamp: string;
      kind: "error";
      message: string;
    };

export type WorkerAgentCapabilities = {
  streaming: boolean;
  nativePlanStream: boolean;
  interactivePermissions: boolean;
  mcpInjection: boolean;
  multiTurnPersistent: boolean;
};

export type WorkerTransportProbe = {
  kind: WorkerTransportKind;
  available: boolean;
  executable?: string;
  args?: string[];
  note?: string;
};

export type WorkerAgentAvailability = {
  agentId: WorkerAgentId;
  displayName: string;
  shortLabel: string;
  available: boolean;
  activeTransport: WorkerTransportKind | null;
  transports: WorkerTransportProbe[];
  capabilities: WorkerAgentCapabilities;
  installHint?: string;
};

export type WorkerAgentOverrides = Partial<
  Record<
    WorkerAgentId,
    {
      acpCommand?: string;
      cliCommand?: string;
      appCommand?: string;
      preferredTransport?: WorkerTransportKind;
    }
  >
>;

export type WorkerCallbackEndpoint = {
  url: string;
  token: string;
};

export type WorkerSessionInitOptions = {
  agentId: WorkerAgentId;
  cwd: string;
  additionalDirectories?: string[];
  permissionMode: WorkerPermissionMode;
  resumeSessionId?: string;
  callbackEndpoint?: WorkerCallbackEndpoint;
  extraEnv?: Record<string, string>;
  briefPath?: string;
  onEvent: (event: CanonicalAgentEvent) => void;
  onPermissionRequest?: (prompt: WorkerPermissionPrompt) => Promise<WorkerPermissionDecision>;
};

export type WorkerTurnResult = {
  status: "succeeded" | "failed" | "cancelled";
  stopReason: string;
  summary: string;
  externalSessionId?: string;
  model?: string;
  usage?: WorkerUsageTelemetry;
  planEntries?: WorkerPlanEntry[];
  error?: string;
};

/** 面向调度器与会话池的唯一会话操作接口（屏蔽 ACP / Stream-JSON / Desktop Handoff 差异）。 */
export interface WorkerSession {
  readonly agentId: WorkerAgentId;
  readonly transport: WorkerTransportKind;
  readonly externalSessionId?: string;
  readonly isPersistent: boolean;
  sendTurn(prompt: string): Promise<WorkerTurnResult>;
  setPermissionMode?(mode: WorkerPermissionMode): Promise<void>;
  cancelTurn(): Promise<void>;
  close(): Promise<void>;
}

/** 单个执行引擎的声明式 Driver SPI。 */
export interface WorkerAgentDriver {
  readonly id: WorkerAgentId;
  readonly displayName: string;
  readonly shortLabel: string;
  readonly installHint: string;
  detect(overrides?: WorkerAgentOverrides[WorkerAgentId]): WorkerAgentAvailability;
  createSession(
    options: WorkerSessionInitOptions,
    overrides?: WorkerAgentOverrides[WorkerAgentId],
  ): Promise<WorkerSession>;
}

export type ManagedWorkerSessionStatus = "running" | "idle" | "succeeded" | "failed" | "cancelled";

export type ManagedWorkerSessionRecord = {
  sessionId: string;
  workspaceId: string;
  batchId?: string;
  dispatchId?: string;
  parentSessionId?: string;
  repositoryId?: string;
  repositoryAlias?: string;
  agentId: WorkerAgentId;
  transport: WorkerTransportKind;
  permissionMode: WorkerPermissionMode;
  cwd: string;
  externalSessionId?: string;
  model?: string;
  turnCount: number;
  status: ManagedWorkerSessionStatus;
  lastPrompt: string;
  finalSummary?: string;
  planEntries?: WorkerPlanEntry[];
  usage?: WorkerUsageTelemetry;
  events: CanonicalAgentEvent[];
  eventsTruncated?: boolean;
  acceptance?: ManagedCliAcceptanceReport;
  error?: string;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
};

export type StartWorkerTurnInput = {
  home: string;
  workspaceId: string;
  existingSessionId?: string;
  batchId?: string;
  dispatchId?: string;
  parentSessionId?: string;
  repositoryId?: string;
  repositoryAlias?: string;
  agentId: WorkerAgentId;
  cwd: string;
  additionalDirectories?: string[];
  prompt: string;
  displayPrompt?: string;
  permissionMode?: WorkerPermissionMode;
  resumeSessionId?: string;
  callbackEndpoint?: WorkerCallbackEndpoint;
  extraEnv?: Record<string, string>;
  briefPath?: string;
  overrides?: WorkerAgentOverrides;
  gitBaseline?: WorkspaceGitBaseline;
  acceptanceRequirement?: ManagedCliAcceptanceReport["requirement"];
  onEvent?: (event: CanonicalAgentEvent) => void;
  onPermissionRequest?: (prompt: WorkerPermissionPrompt) => Promise<WorkerPermissionDecision>;
  onTurnFinished?: (
    record: ManagedWorkerSessionRecord,
    result: WorkerTurnResult,
  ) => void | Promise<void>;
};

export function isWorkerAgentId(value: unknown): value is WorkerAgentId {
  return typeof value === "string" && (WORKER_AGENT_IDS as readonly string[]).includes(value);
}

export function normalizeWorkerPermissionMode(value: unknown): WorkerPermissionMode {
  if (value === "plan" || value === "edit" || value === "auto") return value;
  return "edit";
}

/** 兼容映射：将旧版 ManagedCliTool / 用户别名归一化为统一 WorkerAgentId。 */
export function resolveWorkerAgentId(raw: unknown): WorkerAgentId | null {
  if (typeof raw !== "string") return null;
  const key = raw.trim().toLowerCase();
  if (!key) return null;
  if (
    key === "claude" ||
    key === "claudecode-cli" ||
    key === "claude-cli" ||
    key === "claude-code"
  ) {
    return "claude";
  }
  if (key === "grok" || key === "grok-cli" || key === "grok-build") {
    return "grok";
  }
  if (key === "codex" || key === "codex-cli") {
    return "codex";
  }
  if (key === "antigravity" || key === "antigravity-cli" || key === "agy") {
    return "antigravity";
  }
  return null;
}

/** 反向映射至历史 ManagedCliTool 枚举（用于兼容既有卡片与面板字段）。 */
export function workerAgentIdToLegacyCliTool(agentId: WorkerAgentId): ManagedCliTool {
  if (agentId === "claude") return "claudecode-cli";
  if (agentId === "grok") return "grok-cli";
  if (agentId === "codex") return "codex-cli";
  return "claudecode-cli";
}
