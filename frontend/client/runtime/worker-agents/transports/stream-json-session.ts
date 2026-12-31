/**
 * 轻量 Stream-JSON / 非交互 CLI 过渡会话传输层。
 * 供暂未原生支持 ACP（或本机未装 ACP 适配器）的 CLI（如 Grok CLI、降级 Claude/Codex/Antigravity CLI）复用，
 * 统一输出 `CanonicalAgentEvent`，使上层调度器与 UI 对传输协议零感知。
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type {
  CanonicalAgentEvent,
  WorkerAgentId,
  WorkerPermissionMode,
  WorkerSession,
  WorkerSessionInitOptions,
  WorkerTurnResult,
  WorkerUsageTelemetry,
} from "../types.ts";
import {
  resolveToolInvocation,
  terminateProcessTree,
  trackProcessClose,
} from "../../tools/process.ts";

export type StreamJsonCommandBuilder = (input: {
  executable: string;
  prompt: string;
  permissionMode: WorkerPermissionMode;
  resumeSessionId?: string;
  additionalDirectories?: string[];
}) => { command: string; args: string[] };

const TURN_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_SUMMARY_CHARS = 48_000;

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object") {
          const rec = item as Record<string, unknown>;
          if (typeof rec.text === "string") return rec.text;
          if (typeof rec.content === "string") return rec.content;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

export class StreamJsonSession implements WorkerSession {
  readonly agentId: WorkerAgentId;
  readonly transport = "stream_json" as const;
  readonly isPersistent = false;

  private readonly executable: string;
  private readonly buildCommand: StreamJsonCommandBuilder;
  private readonly options: WorkerSessionInitOptions;
  private seq = 0;
  private _externalSessionId = "";
  private model = "";
  private permissionMode: WorkerPermissionMode;
  private waitForClose?: () => Promise<void>;
  private activeChild: ChildProcessWithoutNullStreams | null = null;
  private cancelled = false;

  constructor(
    executable: string,
    buildCommand: StreamJsonCommandBuilder,
    options: WorkerSessionInitOptions,
  ) {
    this.executable = executable;
    this.buildCommand = buildCommand;
    this.options = options;
    this.agentId = options.agentId;
    this.permissionMode = options.permissionMode;
    this._externalSessionId = options.resumeSessionId || "";
  }

  get externalSessionId(): string | undefined {
    return this._externalSessionId || undefined;
  }

  async setPermissionMode(mode: WorkerPermissionMode): Promise<void> {
    this.permissionMode = mode;
  }

  private emit(event: Record<string, unknown>): void {
    this.seq += 1;
    this.options.onEvent({
      ...event,
      seq: this.seq,
      timestamp: new Date().toISOString(),
    } as CanonicalAgentEvent);
  }

  async sendTurn(prompt: string): Promise<WorkerTurnResult> {
    this.cancelled = false;
    const inv = this.buildCommand({
      executable: this.executable,
      prompt,
      permissionMode: this.permissionMode,
      ...(this._externalSessionId ? { resumeSessionId: this._externalSessionId } : {}),
      additionalDirectories: this.options.additionalDirectories,
    });

    const launch = resolveToolInvocation(inv.command, inv.args);
    const needsShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(inv.command.trim());

    return await new Promise<WorkerTurnResult>((resolve) => {
      const child = spawn(launch.command, launch.args, {
        cwd: this.options.cwd,
        env: {
          ...process.env,
          ...(this.options.extraEnv ?? {}),
        },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        ...(needsShell ? { shell: true } : {}),
      });
      this.activeChild = child;
      this.waitForClose = trackProcessClose(child);
      try {
        child.stdin.end();
      } catch {
        // ignore
      }

      let stdoutBuf = "";
      let stderrBuf = "";
      let summaryText = "";
      let plainFallback = "";
      let usage: WorkerUsageTelemetry | undefined;
      let sessionAnnounced = false;
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          terminateProcessTree(child);
        }
      }, TURN_TIMEOUT_MS);
      timer.unref();

      const processLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        if (!trimmed.startsWith("{")) {
          if (plainFallback.length < MAX_SUMMARY_CHARS) {
            plainFallback += (plainFallback ? "\n" : "") + trimmed;
          }
          this.emit({ kind: "message_delta", text: `${trimmed}\n` });
          return;
        }
        let rec: Record<string, unknown>;
        try {
          const parsed = JSON.parse(trimmed);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
          rec = parsed as Record<string, unknown>;
        } catch {
          plainFallback += (plainFallback ? "\n" : "") + trimmed;
          return;
        }

        const sid = rec.session_id ?? rec.conversation_id ?? rec.sessionId;
        if (typeof sid === "string" && sid.trim()) {
          this._externalSessionId = sid.trim();
        }
        if (typeof rec.model === "string" && rec.model.trim()) {
          this.model = rec.model.trim();
        }
        const type = String(rec.type || "");
        if (
          (type === "system" && rec.subtype === "init") ||
          (!sessionAnnounced && this._externalSessionId)
        ) {
          sessionAnnounced = true;
          this.emit({
            kind: "session_ready",
            transport: "stream_json",
            ...(this._externalSessionId ? { externalSessionId: this._externalSessionId } : {}),
            ...(this.model ? { model: this.model } : {}),
          });
        }

        if (type === "assistant") {
          const msg =
            rec.message && typeof rec.message === "object"
              ? (rec.message as Record<string, unknown>)
              : rec;
          if (Array.isArray(msg.content)) {
            for (const block of msg.content) {
              if (!block || typeof block !== "object") continue;
              const b = block as Record<string, unknown>;
              if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) {
                this.emit({ kind: "thought_delta", text: b.thinking });
              } else if (b.type === "tool_use") {
                const name = String(b.name || "Tool");
                const inp =
                  b.input && typeof b.input === "object"
                    ? (b.input as Record<string, unknown>)
                    : {};
                const fp = String(inp.file_path ?? inp.path ?? "");
                this.emit({
                  kind: "tool_call",
                  toolCallId: String(b.id || `tc-${this.seq + 1}`),
                  title: fp ? `${name} · ${fp}` : name,
                  toolKind: name.toLowerCase(),
                  status: "in_progress",
                  ...(fp ? { filePaths: [fp] } : {}),
                });
              } else if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
                summaryText = b.text.trim().slice(0, MAX_SUMMARY_CHARS);
                this.emit({ kind: "message_delta", text: b.text });
              }
            }
          } else {
            const text = extractText(msg.content ?? msg.text);
            if (text) {
              summaryText = text.slice(0, MAX_SUMMARY_CHARS);
              this.emit({ kind: "message_delta", text });
            }
          }
          return;
        }

        if (type === "agent_thought_chunk" && typeof rec.text === "string") {
          this.emit({ kind: "thought_delta", text: rec.text });
          return;
        }
        if (type === "agent_message_chunk" && typeof rec.text === "string") {
          summaryText = (summaryText + rec.text).slice(0, MAX_SUMMARY_CHARS);
          this.emit({ kind: "message_delta", text: rec.text });
          return;
        }
        if (type === "result") {
          const rText = typeof rec.result === "string" ? rec.result.trim() : "";
          if (rText) summaryText = rText.slice(0, MAX_SUMMARY_CHARS);
          const uObj =
            rec.usage && typeof rec.usage === "object"
              ? (rec.usage as Record<string, unknown>)
              : undefined;
          if (uObj || typeof rec.total_cost_usd === "number") {
            usage = {
              ...(typeof uObj?.input_tokens === "number" ? { inputTokens: uObj.input_tokens } : {}),
              ...(typeof uObj?.output_tokens === "number"
                ? { outputTokens: uObj.output_tokens }
                : {}),
              ...(typeof rec.total_cost_usd === "number" ? { costUsd: rec.total_cost_usd } : {}),
            };
            this.emit({ kind: "usage_update", usage });
          }
        }
      };

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdoutBuf += chunk;
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? "";
        for (const line of lines) processLine(line);
      });

      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderrBuf = (stderrBuf + chunk).slice(-8000);
      });

      const finalize = (status: "succeeded" | "failed" | "cancelled", error?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.activeChild = null;
        if (stdoutBuf.trim()) {
          processLine(stdoutBuf);
          stdoutBuf = "";
        }
        const finalText = (summaryText || plainFallback).trim();
        if (status === "failed" && error) {
          this.emit({ kind: "error", message: error });
        } else {
          this.emit({
            kind: "turn_completed",
            stopReason: status === "cancelled" ? "cancelled" : "end_turn",
            summary: finalText,
          });
        }
        resolve({
          status,
          stopReason:
            status === "cancelled" ? "cancelled" : status === "failed" ? "error" : "end_turn",
          summary: finalText,
          ...(this._externalSessionId ? { externalSessionId: this._externalSessionId } : {}),
          ...(this.model ? { model: this.model } : {}),
          ...(usage ? { usage } : {}),
          ...(error ? { error } : {}),
        });
      };

      child.on("error", (err) => {
        finalize("failed", `启动 CLI 失败（${inv.command}）：${err.message}`);
      });

      child.on("close", (code) => {
        if (this.cancelled) {
          finalize("cancelled");
          return;
        }
        if (code === 0) {
          finalize("succeeded");
          return;
        }
        const tail = stderrBuf.trim().slice(-300);
        finalize("failed", `CLI 退出异常（code=${code ?? "null"}${tail ? ` · ${tail}` : ""}）`);
      });
    });
  }

  async cancelTurn(): Promise<void> {
    this.cancelled = true;
    if (this.activeChild) {
      terminateProcessTree(this.activeChild);
    }
  }

  async close(): Promise<void> {
    await this.cancelTurn();
    await this.waitForClose?.();
  }
}
