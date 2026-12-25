/**
 * 官方 ACP（Agent Client Protocol v1）标准双向会话实现。
 * 严格对齐 ACP v1 线协议：
 * - `initialize` (protocolVersion: 1)
 * - `session/new` / `session/load`（原生注入 `cwd`、`additionalDirectories`、`mcpServers`）
 * - `session/set_mode`（plan / edit / auto 映射）
 * - `session/prompt` + `session/cancel`
 * - `session/update` 流式事件归一化（agent_thought_chunk / agent_message_chunk / tool_call / tool_call_update / plan / usage_update）
 * - `session/request_permission` 反向 RPC 权限策略 + Decision Gate 桥接
 */
import crypto from "node:crypto";
import path from "node:path";
import type {
  CanonicalAgentEvent,
  WorkerAgentId,
  WorkerPermissionDecision,
  WorkerPermissionMode,
  WorkerPermissionOption,
  WorkerPermissionOptionKind,
  WorkerPlanEntry,
  WorkerSession,
  WorkerSessionInitOptions,
  WorkerTurnResult,
  WorkerUsageTelemetry,
} from "../types.ts";
import { JsonRpcStdioTransport } from "./jsonrpc-stdio.ts";

export const ACP_PROTOCOL_VERSION = 1;

type AcpModeInfo = {
  id: string;
  name?: string;
};

type AcpNewSessionResult = {
  sessionId: string;
  modes?: {
    currentModeId?: string;
    availableModes?: AcpModeInfo[];
  };
  models?: {
    currentModelId?: string;
  };
};

type AcpPromptResult = {
  stopReason?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cachedReadTokens?: number;
    thoughtTokens?: number;
  };
};

const MAX_ACCUMULATED_SUMMARY = 48_000;
const TURN_TIMEOUT_MS = 15 * 60 * 1000;

function extractTextFromContentBlock(block: unknown): string {
  if (!block || typeof block !== "object") return "";
  const rec = block as Record<string, unknown>;
  if (typeof rec.text === "string") return rec.text;
  if (rec.content && typeof rec.content === "object") {
    return extractTextFromContentBlock(rec.content);
  }
  return "";
}

function extractToolFilePaths(raw: Record<string, unknown>, cwd: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (val: unknown) => {
    if (typeof val !== "string" || !val.trim()) return;
    let cleaned = val.trim();
    if (cwd && path.isAbsolute(cleaned)) {
      const rel = path.relative(cwd, cleaned);
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
        cleaned = rel;
      }
    }
    const norm = cleaned.replaceAll("\\", "/");
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  };
  if (Array.isArray(raw.locations)) {
    for (const loc of raw.locations) {
      if (loc && typeof loc === "object") push((loc as { path?: unknown }).path);
    }
  }
  if (raw.rawInput && typeof raw.rawInput === "object") {
    const inp = raw.rawInput as Record<string, unknown>;
    push(inp.file_path ?? inp.path ?? inp.target_file ?? inp.filePath ?? inp.filename);
  }
  return out;
}

function matchAcpModeId(
  availableModes: AcpModeInfo[],
  target: WorkerPermissionMode,
): string | null {
  if (!availableModes.length) return null;
  const patterns: Record<WorkerPermissionMode, RegExp[]> = {
    plan: [/^plan$/i, /plan/i, /read[_-]?only/i],
    edit: [/^accept[-_]?edits$/i, /^code$/i, /^edit$/i, /^default$/i],
    auto: [/^bypass[-_]?permissions$/i, /^auto$/i, /^yolo$/i, /^full[-_]?auto$/i],
  };
  for (const regex of patterns[target]) {
    const found = availableModes.find(
      (mode) => regex.test(mode.id) || (mode.name ? regex.test(mode.name) : false),
    );
    if (found) return found.id;
  }
  return null;
}

function pickPermissionOption(
  options: WorkerPermissionOption[],
  preferredKinds: WorkerPermissionOptionKind[],
): WorkerPermissionOption | undefined {
  for (const kind of preferredKinds) {
    const match = options.find((opt) => opt.kind === kind);
    if (match) return match;
  }
  return undefined;
}

function isReadOnlyToolKind(toolKind: string): boolean {
  const k = toolKind.toLowerCase();
  return k === "read" || k === "search" || k === "think" || k === "fetch";
}

function isWorkspaceEditToolKind(toolKind: string): boolean {
  const k = toolKind.toLowerCase();
  return k === "edit" || k === "write" || k === "create" || k === "move";
}

function normalizePermissionOptions(rawOptions: unknown): WorkerPermissionOption[] {
  if (!Array.isArray(rawOptions)) return [];
  const validKinds = new Set<WorkerPermissionOptionKind>([
    "allow_once",
    "allow_always",
    "reject_once",
    "reject_always",
  ]);
  return rawOptions
    .map((item) => {
      if (!item || typeof item !== "object") return null;
      const rec = item as Record<string, unknown>;
      const optionId = typeof rec.optionId === "string" ? rec.optionId : "";
      const name = typeof rec.name === "string" ? rec.name : optionId;
      const kind = validKinds.has(rec.kind as WorkerPermissionOptionKind)
        ? (rec.kind as WorkerPermissionOptionKind)
        : "allow_once";
      return optionId ? { optionId, name, kind } : null;
    })
    .filter((item): item is WorkerPermissionOption => Boolean(item));
}

function normalizePlanEntries(rawEntries: unknown): WorkerPlanEntry[] {
  if (!Array.isArray(rawEntries)) return [];
  return rawEntries
    .map((item) => {
      if (!item || typeof item !== "object") return null;
      const rec = item as Record<string, unknown>;
      const content = typeof rec.content === "string" ? rec.content.trim() : "";
      if (!content) return null;
      const status =
        rec.status === "completed" || rec.status === "in_progress" ? rec.status : "pending";
      const priority =
        rec.priority === "high" || rec.priority === "medium" || rec.priority === "low"
          ? rec.priority
          : undefined;
      return { content, status, ...(priority ? { priority } : {}) };
    })
    .filter((item): item is WorkerPlanEntry => Boolean(item));
}

export class AcpSession implements WorkerSession {
  readonly agentId: WorkerAgentId;
  readonly transport = "acp" as const;
  readonly isPersistent = true;

  private readonly rpc: JsonRpcStdioTransport;
  private readonly options: WorkerSessionInitOptions;
  private seq = 0;
  private _externalSessionId = "";
  private model = "";
  private permissionMode: WorkerPermissionMode;
  private availableModes: AcpModeInfo[] = [];
  private activeTurnMessage = "";
  private activeTurnPlan: WorkerPlanEntry[] | undefined;
  private activeTurnUsage: WorkerUsageTelemetry | undefined;
  private turnCancelled = false;

  private constructor(rpc: JsonRpcStdioTransport, options: WorkerSessionInitOptions) {
    this.rpc = rpc;
    this.options = options;
    this.agentId = options.agentId;
    this.permissionMode = options.permissionMode;
    this.bindRpcHandlers();
  }

  get externalSessionId(): string | undefined {
    return this._externalSessionId || undefined;
  }

  static async connect(
    command: string,
    args: string[],
    options: WorkerSessionInitOptions,
  ): Promise<AcpSession> {
    const rpc = new JsonRpcStdioTransport({
      command,
      args,
      cwd: options.cwd,
      env: {
        ...process.env,
        ...(options.extraEnv ?? {}),
      },
    });
    const session = new AcpSession(rpc, options);
    try {
      await session.initializeAndOpenSession();
      return session;
    } catch (error) {
      await rpc.close();
      throw error;
    }
  }

  private emit(
    event:
      | Omit<Extract<CanonicalAgentEvent, { kind: "session_ready" }>, "seq" | "timestamp">
      | Omit<Extract<CanonicalAgentEvent, { kind: "thought_delta" }>, "seq" | "timestamp">
      | Omit<Extract<CanonicalAgentEvent, { kind: "message_delta" }>, "seq" | "timestamp">
      | Omit<Extract<CanonicalAgentEvent, { kind: "plan_update" }>, "seq" | "timestamp">
      | Omit<Extract<CanonicalAgentEvent, { kind: "tool_call" }>, "seq" | "timestamp">
      | Omit<Extract<CanonicalAgentEvent, { kind: "permission_requested" }>, "seq" | "timestamp">
      | Omit<Extract<CanonicalAgentEvent, { kind: "permission_resolved" }>, "seq" | "timestamp">
      | Omit<Extract<CanonicalAgentEvent, { kind: "usage_update" }>, "seq" | "timestamp">
      | Omit<Extract<CanonicalAgentEvent, { kind: "turn_completed" }>, "seq" | "timestamp">
      | Omit<Extract<CanonicalAgentEvent, { kind: "error" }>, "seq" | "timestamp">,
  ): void {
    this.seq += 1;
    this.options.onEvent({
      ...event,
      seq: this.seq,
      timestamp: new Date().toISOString(),
    } as CanonicalAgentEvent);
  }

  private bindRpcHandlers(): void {
    this.rpc.onNotification((method, params) => {
      if (method !== "session/update") return;
      this.handleSessionUpdate(params);
    });

    this.rpc.onServerRequest("session/request_permission", async (params) => {
      return await this.handlePermissionRequest(params);
    });
  }

  private async initializeAndOpenSession(): Promise<void> {
    await this.rpc.request(
      "initialize",
      {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientInfo: {
          name: "code-workspace-manager",
          version: "1.0.0",
        },
        clientCapabilities: {},
      },
      30_000,
    );

    const mcpServers = this.options.callbackEndpoint
      ? [
          {
            type: "http",
            name: "cwm_supervisor",
            url: this.options.callbackEndpoint.url,
            headers: [
              {
                name: "Authorization",
                value: `Bearer ${this.options.callbackEndpoint.token}`,
              },
            ],
          },
        ]
      : [];

    const additionalDirectories = (this.options.additionalDirectories ?? []).filter(
      (dir) => Boolean(dir) && path.isAbsolute(dir),
    );

    let opened: AcpNewSessionResult | null = null;
    if (this.options.resumeSessionId) {
      try {
        opened = await this.rpc.request<AcpNewSessionResult>(
          "session/load",
          {
            sessionId: this.options.resumeSessionId,
            cwd: this.options.cwd,
            mcpServers,
            ...(additionalDirectories.length ? { additionalDirectories } : {}),
          },
          30_000,
        );
        if (!opened?.sessionId) {
          opened = { sessionId: this.options.resumeSessionId };
        }
      } catch {
        opened = null;
      }
    }

    if (!opened) {
      opened = await this.rpc.request<AcpNewSessionResult>(
        "session/new",
        {
          cwd: this.options.cwd,
          mcpServers,
          ...(additionalDirectories.length ? { additionalDirectories } : {}),
        },
        30_000,
      );
    }

    this._externalSessionId = opened?.sessionId || `acp-${crypto.randomUUID().slice(0, 8)}`;
    this.availableModes = opened?.modes?.availableModes ?? [];
    this.model = opened?.models?.currentModelId || "";

    await this.setPermissionMode(this.permissionMode).catch(() => undefined);

    this.emit({
      kind: "session_ready",
      externalSessionId: this._externalSessionId,
      transport: "acp",
      ...(this.model ? { model: this.model } : {}),
    });
  }

  async setPermissionMode(mode: WorkerPermissionMode): Promise<void> {
    this.permissionMode = mode;
    if (!this._externalSessionId || !this.availableModes.length) return;
    const matched = matchAcpModeId(this.availableModes, mode);
    if (!matched) return;
    await this.rpc.request(
      "session/set_mode",
      {
        sessionId: this._externalSessionId,
        modeId: matched,
      },
      15_000,
    );
  }

  async sendTurn(prompt: string): Promise<WorkerTurnResult> {
    this.activeTurnMessage = "";
    this.activeTurnPlan = undefined;
    this.activeTurnUsage = undefined;
    this.turnCancelled = false;

    try {
      const res = await this.rpc.request<AcpPromptResult>(
        "session/prompt",
        {
          sessionId: this._externalSessionId,
          prompt: [{ type: "text", text: prompt }],
        },
        TURN_TIMEOUT_MS,
      );

      if (res?.usage) {
        this.activeTurnUsage = {
          ...(res.usage.inputTokens !== undefined ? { inputTokens: res.usage.inputTokens } : {}),
          ...(res.usage.outputTokens !== undefined ? { outputTokens: res.usage.outputTokens } : {}),
          ...(res.usage.cachedReadTokens !== undefined
            ? { cacheReadTokens: res.usage.cachedReadTokens }
            : {}),
        };
        this.emit({ kind: "usage_update", usage: this.activeTurnUsage });
      }

      const stopReason = String(res?.stopReason || (this.turnCancelled ? "cancelled" : "end_turn"));
      const cancelled = this.turnCancelled || stopReason === "cancelled";
      const summary = this.activeTurnMessage.trim();
      this.emit({
        kind: "turn_completed",
        stopReason,
        summary,
      });
      return {
        status: cancelled ? "cancelled" : "succeeded",
        stopReason,
        summary,
        externalSessionId: this._externalSessionId,
        ...(this.model ? { model: this.model } : {}),
        ...(this.activeTurnUsage ? { usage: this.activeTurnUsage } : {}),
        ...(this.activeTurnPlan ? { planEntries: this.activeTurnPlan } : {}),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (this.turnCancelled) {
        return {
          status: "cancelled",
          stopReason: "cancelled",
          summary: this.activeTurnMessage.trim(),
          externalSessionId: this._externalSessionId,
          ...(this.activeTurnPlan ? { planEntries: this.activeTurnPlan } : {}),
        };
      }
      this.emit({ kind: "error", message });
      return {
        status: "failed",
        stopReason: "error",
        summary: this.activeTurnMessage.trim(),
        error: message,
        externalSessionId: this._externalSessionId,
        ...(this.activeTurnPlan ? { planEntries: this.activeTurnPlan } : {}),
      };
    }
  }

  async cancelTurn(): Promise<void> {
    this.turnCancelled = true;
    if (this._externalSessionId && !this.rpc.isClosed) {
      this.rpc.notify("session/cancel", { sessionId: this._externalSessionId });
    }
  }

  async close(): Promise<void> {
    if (this._externalSessionId && !this.rpc.isClosed) {
      try {
        await this.rpc.request("session/close", { sessionId: this._externalSessionId }, 3000);
      } catch {
        // optional ACP method
      }
    }
    await this.rpc.close();
  }

  private handleSessionUpdate(params: unknown): void {
    if (!params || typeof params !== "object") return;
    const envelope = params as { sessionId?: string; update?: Record<string, unknown> };
    const update =
      envelope.update && typeof envelope.update === "object"
        ? envelope.update
        : (params as Record<string, unknown>);
    const kind = String(update.sessionUpdate || "");

    if (kind === "agent_thought_chunk") {
      const text = extractTextFromContentBlock(update.content);
      if (text) this.emit({ kind: "thought_delta", text });
      return;
    }

    if (kind === "agent_message_chunk") {
      const text = extractTextFromContentBlock(update.content);
      if (text) {
        if (this.activeTurnMessage.length < MAX_ACCUMULATED_SUMMARY) {
          this.activeTurnMessage += text;
        }
        this.emit({ kind: "message_delta", text });
      }
      return;
    }

    if (kind === "plan") {
      const entries = normalizePlanEntries(update.entries);
      this.activeTurnPlan = entries;
      this.emit({ kind: "plan_update", entries });
      return;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      const toolCallId = String(update.toolCallId || `tc-${this.seq + 1}`);
      const title = String(update.title || update.kind || "Tool Call");
      const toolKind = typeof update.kind === "string" ? update.kind : undefined;
      const rawStatus = String(
        update.status || (kind === "tool_call" ? "in_progress" : "completed"),
      );
      const status =
        rawStatus === "completed" || rawStatus === "failed" || rawStatus === "pending"
          ? rawStatus
          : "in_progress";
      const filePaths = extractToolFilePaths(update, this.options.cwd);
      let detail = "";
      if (Array.isArray(update.content)) {
        detail = update.content
          .map((c) => extractTextFromContentBlock(c))
          .filter(Boolean)
          .join("\n")
          .slice(0, 1200);
      }
      this.emit({
        kind: "tool_call",
        toolCallId,
        title,
        ...(toolKind ? { toolKind } : {}),
        status,
        ...(filePaths.length ? { filePaths } : {}),
        ...(detail ? { detail } : {}),
      });
      return;
    }

    if (kind === "usage_update") {
      const costObj =
        update.cost && typeof update.cost === "object"
          ? (update.cost as { amount?: number })
          : undefined;
      const usage: WorkerUsageTelemetry = {
        ...(typeof update.used === "number" ? { inputTokens: update.used } : {}),
        ...(typeof costObj?.amount === "number" ? { costUsd: costObj.amount } : {}),
      };
      this.activeTurnUsage = { ...(this.activeTurnUsage ?? {}), ...usage };
      this.emit({ kind: "usage_update", usage: this.activeTurnUsage });
    }
  }

  private async handlePermissionRequest(
    params: unknown,
  ): Promise<{ outcome: WorkerPermissionDecision }> {
    const req = (params && typeof params === "object" ? params : {}) as {
      options?: unknown;
      toolCall?: Record<string, unknown>;
    };
    const options = normalizePermissionOptions(req.options);
    const toolCall = req.toolCall && typeof req.toolCall === "object" ? req.toolCall : {};
    const title = String(toolCall.title || toolCall.kind || "需要权限确认");
    const toolKind = typeof toolCall.kind === "string" ? toolCall.kind : "other";
    const filePaths = extractToolFilePaths(toolCall, this.options.cwd);
    const requestId = `perm-${crypto.randomUUID().slice(0, 8)}`;

    this.emit({
      kind: "permission_requested",
      requestId,
      title,
      toolKind,
      options,
    });

    let decision: WorkerPermissionDecision;
    // 1. Read-only tools are always safe to allow automatically
    if (isReadOnlyToolKind(toolKind)) {
      const opt = pickPermissionOption(options, ["allow_once", "allow_always"]);
      decision = opt ? { outcome: "selected", optionId: opt.optionId } : { outcome: "cancelled" };
    } else if (this.permissionMode === "plan") {
      // 2. Plan mode denies any mutating or shell tool call automatically
      const opt = pickPermissionOption(options, ["reject_once", "reject_always"]);
      decision = opt ? { outcome: "selected", optionId: opt.optionId } : { outcome: "cancelled" };
    } else if (this.permissionMode === "auto") {
      // 3. Auto mode (already explicitly approved by user) auto-allows
      const opt = pickPermissionOption(options, ["allow_always", "allow_once"]);
      decision = opt ? { outcome: "selected", optionId: opt.optionId } : { outcome: "cancelled" };
    } else if (isWorkspaceEditToolKind(toolKind)) {
      // 4. Edit mode allows in-workspace file edits automatically
      const opt = pickPermissionOption(options, ["allow_once", "allow_always"]);
      decision = opt ? { outcome: "selected", optionId: opt.optionId } : { outcome: "cancelled" };
    } else if (this.options.onPermissionRequest) {
      // 5. High-risk commands (execute / delete / external) bridge directly into CWM Decision Gate
      decision = await this.options.onPermissionRequest({
        requestId,
        title,
        toolKind,
        filePaths,
        rawInput: toolCall.rawInput,
        options,
      });
    } else {
      const opt = pickPermissionOption(options, ["reject_once", "reject_always"]);
      decision = opt ? { outcome: "selected", optionId: opt.optionId } : { outcome: "cancelled" };
    }

    const selectedLabel =
      decision.outcome === "selected"
        ? options.find((o) => o.optionId === decision.optionId)?.name
        : "已取消";
    this.emit({
      kind: "permission_resolved",
      requestId,
      decision,
      ...(selectedLabel ? { selectedLabel } : {}),
    });
    return { outcome: decision };
  }
}
