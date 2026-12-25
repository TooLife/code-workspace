/**
 * 本机 CLI Agent 的免复制 Prompt 构造与后台托管运行引擎。
 * 支持 Tier 1 结构化流式 + 多轮续聊（Claude Code CLI / Cursor Agent CLI）
 * 与 Tier 2 通用托管运行（Codex CLI / OpenCode CLI / Grok CLI），
 * 并在结束时自动产出统一 Git Diff 验收快照。
 * 严格在当前电脑客户端运行，日志与状态仅落本机 `~/.cwm-client/cli-runs/`（0o600）。
 */
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Ide } from "../contracts.ts";
import {
  collectWorkspaceGitAcceptance,
  type ManagedCliAcceptanceReport,
  type WorkspaceGitBaseline,
} from "./cli-acceptance.ts";
import {
  buildManagedCliInvocation,
  cliToolTier,
  isManagedCliTool,
  isTier1CliTool,
  MANAGED_CLI_PERMISSION_MODES,
  MANAGED_CLI_TOOLS,
  NdjsonLineBuffer,
  normalizePermissionMode,
  parseTier1StreamLine,
  TIER1_CLI_TOOLS,
  type ManagedCliEventKind,
  type ManagedCliInvocationOptions,
  type ManagedCliPermissionMode,
  type ManagedCliStructuredEvent,
  type ManagedCliTier,
  type ManagedCliTool,
  type ManagedCliUsage,
  type Tier1CliTool,
} from "./cli-adapters.ts";
import { resolveCursorAgent } from "./cursor-agent.ts";
import { resolveGrokCli } from "./grok-cli.ts";
import { windowsCodexExecutable, windowsCommandAvailable } from "./windows.ts";

export {
  buildManagedCliInvocation,
  cliToolTier,
  isManagedCliTool,
  isTier1CliTool,
  MANAGED_CLI_PERMISSION_MODES,
  MANAGED_CLI_TOOLS,
  normalizePermissionMode,
  parseTier1StreamLine,
  TIER1_CLI_TOOLS,
  type ManagedCliEventKind,
  type ManagedCliInvocationOptions,
  type ManagedCliPermissionMode,
  type ManagedCliStructuredEvent,
  type ManagedCliTier,
  type ManagedCliTool,
  type ManagedCliUsage,
  type Tier1CliTool,
};

export type ManagedCliRunStatus = "running" | "succeeded" | "failed" | "cancelled";
export type ManagedCliResumeMode = "fresh" | "native" | "fallback_handoff";

export type ManagedCliRunRecord = {
  runId: string;
  threadId: string;
  parentRunId?: string;
  turnIndex: number;
  workspaceId: string;
  batchId?: string;
  dispatchId?: string;
  parentSessionId?: string;
  repositoryId?: string;
  repositoryAlias?: string;
  tool: ManagedCliTool;
  tier: ManagedCliTier;
  permissionMode: ManagedCliPermissionMode;
  cwd: string;
  prompt: string;
  commandPreview: string;
  briefPath?: string;
  resumeMode?: ManagedCliResumeMode;
  resumeFallbackReason?: string;
  resumedFromSessionId?: string;
  externalSessionId?: string;
  model?: string;
  status: ManagedCliRunStatus;
  exitCode: number | null;
  signal: string | null;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  output: string;
  outputTruncated?: boolean;
  events: ManagedCliStructuredEvent[];
  eventsTruncated?: boolean;
  finalSummary?: string;
  usage?: ManagedCliUsage;
  acceptance?: ManagedCliAcceptanceReport;
  error?: string;
};

export type ManagedCliStreamMessage =
  | { type: "chunk"; chunk: string; stream: "stdout" | "stderr" }
  | {
      type: "event";
      event: ManagedCliStructuredEvent;
      externalSessionId?: string;
      model?: string;
      usage?: ManagedCliUsage;
      finalSummary?: string;
    }
  | { type: "done"; run: ManagedCliRunRecord };

const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_OUTPUT_CHARS = 120_000;
const MAX_STORED_EVENTS = 160;
const MAX_STORED_RUNS = 100;

const CLI_FALLBACK_BINARIES: Record<ManagedCliTool, string> = {
  "claudecode-cli": "claude",
  "codex-cli": "codex",
  "cursor-cli": "cursor-agent",
  "opencode-cli": "opencode",
  "grok-cli": "grok",
};

export function resolveCliExecutable(
  tool: ManagedCliTool,
  configuredCommand = "",
  platform: NodeJS.Platform = process.platform,
): string {
  const fallback = configuredCommand || CLI_FALLBACK_BINARIES[tool];
  if (tool === "cursor-cli") return resolveCursorAgent(configuredCommand);
  if (tool === "grok-cli") return resolveGrokCli(configuredCommand);
  if (tool === "codex-cli" && !configuredCommand && platform === "win32") {
    return windowsCodexExecutable() || fallback;
  }
  return fallback;
}

/**
 * 构建交互终端启动时的免复制初始 Prompt 参数数组。
 * 所有参数以数组传递，macOS 使用 POSIX 单引号脚本，Windows 使用 PowerShell 安全变量传入，
 * 避免经过 cmd.exe 元字符展开。
 */
export function buildInteractiveCliArgs(tool: ManagedCliTool | Ide, prompt: string): string[] {
  const clean = prompt.trim();
  if (!clean) return [];
  if (tool === "opencode-cli") {
    return ["run", "--interactive", clean];
  }
  return [clean];
}

function sanitizePromptForWindowsCmd(prompt: string): string {
  return prompt
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 1200);
}

function cliRunsDirectory(home: string): string {
  return path.join(home, "cli-runs");
}

function secureMode(target: string, mode: number) {
  if (process.platform === "win32") return;
  try {
    fs.chmodSync(target, mode);
  } catch {
    // best-effort permission hardening
  }
}

function safeRunSegment(runId: string): string {
  return runId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 96);
}

function normalizeLoadedRun(raw: Partial<ManagedCliRunRecord>): ManagedCliRunRecord | null {
  if (!raw || typeof raw.runId !== "string" || !isManagedCliTool(raw.tool)) return null;
  const tool = raw.tool;
  return {
    ...(raw as ManagedCliRunRecord),
    threadId: typeof raw.threadId === "string" && raw.threadId ? raw.threadId : raw.runId,
    turnIndex: typeof raw.turnIndex === "number" && raw.turnIndex >= 1 ? raw.turnIndex : 1,
    tier: raw.tier === "tier1" || raw.tier === "tier2" ? raw.tier : cliToolTier(tool),
    permissionMode: normalizePermissionMode(raw.permissionMode),
    events: Array.isArray(raw.events) ? raw.events : [],
    output: typeof raw.output === "string" ? raw.output : "",
  };
}

function cloneRun(record: ManagedCliRunRecord): ManagedCliRunRecord {
  return {
    ...record,
    events: [...record.events],
    ...(record.usage ? { usage: { ...record.usage } } : {}),
  };
}

function persistRunRecord(home: string, record: ManagedCliRunRecord): void {
  try {
    const dir = cliRunsDirectory(home);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    secureMode(dir, 0o700);
    const target = path.join(dir, `${safeRunSegment(record.runId)}.json`);
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(record, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, target);
    secureMode(target, 0o600);
    const files = fs
      .readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => {
        const full = path.join(dir, name);
        return { full, mtimeMs: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of files.slice(MAX_STORED_RUNS)) {
      try {
        fs.unlinkSync(stale.full);
      } catch {
        // ignore
      }
    }
  } catch {
    // persistence error must not crash running subprocess tracking
  }
}

function loadDiskRuns(home: string): ManagedCliRunRecord[] {
  const dir = cliRunsDirectory(home);
  if (!fs.existsSync(dir)) return [];
  const out: ManagedCliRunRecord[] = [];
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      try {
        const parsed = JSON.parse(
          fs.readFileSync(path.join(dir, name), "utf8"),
        ) as Partial<ManagedCliRunRecord>;
        const normalized = normalizeLoadedRun(parsed);
        if (normalized) out.push(normalized);
      } catch {
        // skip corrupt record
      }
    }
  } catch {
    return [];
  }
  return out.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

function diagnoseCliFailure(
  tool: ManagedCliTool,
  output: string,
  code: number | null,
  sig: string | null,
): string {
  const sample = output.slice(-2500);
  if (/authentication required|agent login|CURSOR_API_KEY/i.test(sample)) {
    return "Cursor CLI 未登录或凭据已过期：请先在终端执行 `agent login`（或配置 CURSOR_API_KEY），也可在下方直接切换其他 CLI 引擎重试。";
  }
  if (
    /402\s+payment required|balance exhausted|insufficient[_ ]?(?:balance|quota|credit)/i.test(
      sample,
    )
  ) {
    const label = tool === "grok-cli" ? "Grok Build" : tool;
    return `${label} 额度不足（HTTP 402）：请检查账户余额或直接在下方切换其他 CLI 引擎重试。`;
  }
  if (/invalid[_ ]?api[_ ]?key|unauthorized|401\b/i.test(sample)) {
    return `CLI 鉴权失败（401）：请检查 ${tool} 本机登录状态或 API 密钥配置。`;
  }
  if (/rate[_ ]?limit|429\b/i.test(sample)) {
    return `CLI 触发上游限流（429）：请稍后重试或切换其他 CLI 引擎。`;
  }
  return `CLI 进程异常退出（exit=${code ?? "null"}${sig ? `, signal=${sig}` : ""}）`;
}

function killProcessTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.once("error", () => {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
      });
    } catch {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
    return;
  }
  try {
    child.kill("SIGTERM");
  } catch {
    // ignore
  }
  const forceTimer = setTimeout(() => {
    try {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    } catch {
      // ignore
    }
  }, 3000);
  forceTimer.unref();
}

type ActiveRunEntry = {
  record: ManagedCliRunRecord;
  child: ChildProcess;
  home: string;
  timer: NodeJS.Timeout;
  cancelled: boolean;
  listeners: Set<(msg: ManagedCliStreamMessage) => void>;
};

export type StartManagedCliOptions = {
  home: string;
  workspaceId: string;
  batchId?: string;
  dispatchId?: string;
  parentSessionId?: string;
  repositoryId?: string;
  repositoryAlias?: string;
  tool: ManagedCliTool;
  cwd: string;
  prompt: string;
  /** 仅用于展示的用户原始任务指令；未传时默认使用 `prompt`。 */
  displayPrompt?: string;
  configuredCommand?: string;
  briefPath?: string;
  permissionMode?: ManagedCliPermissionMode;
  threadId?: string;
  parentRunId?: string;
  turnIndex?: number;
  resumeSessionId?: string;
  resumeMode?: ManagedCliResumeMode;
  resumeFallbackReason?: string;
  addDirs?: string[];
  mcpConfigPath?: string;
  extraEnv?: Record<string, string>;
  gitBaseline?: WorkspaceGitBaseline;
  acceptanceRequirement?: ManagedCliAcceptanceReport["requirement"];
  timeoutMs?: number;
};

export class ManagedCliRunner {
  private readonly active = new Map<string, ActiveRunEntry>();
  private readonly completed = new Map<string, ManagedCliRunRecord>();
  private readonly finishedListeners = new Set<(run: ManagedCliRunRecord) => void>();

  onRunFinished(listener: (run: ManagedCliRunRecord) => void): () => void {
    this.finishedListeners.add(listener);
    return () => {
      this.finishedListeners.delete(listener);
    };
  }

  startRun(options: StartManagedCliOptions): ManagedCliRunRecord {
    const cwd = path.resolve(options.cwd);
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
      throw new Error("Workspace 本机目录不存在，无法启动托管 CLI 运行");
    }
    const prompt = options.prompt.trim();
    if (!prompt) {
      throw new Error("请提供要派发给 CLI Agent 的任务指令");
    }

    const executable = resolveCliExecutable(options.tool, options.configuredCommand || "");
    if (process.platform === "win32" && !windowsCommandAvailable(executable)) {
      throw new Error(
        `未找到 ${options.configuredCommand || CLI_FALLBACK_BINARIES[options.tool]}。请安装，或在设置中填写完整路径`,
      );
    }

    const tier = cliToolTier(options.tool);
    const permissionMode = normalizePermissionMode(options.permissionMode);
    const resumeSessionId = isTier1CliTool(options.tool)
      ? options.resumeSessionId?.trim() || ""
      : "";
    const isWindowsCmd = process.platform === "win32" && /\.(cmd|bat)$/i.test(executable);
    const effectivePrompt = isWindowsCmd ? sanitizePromptForWindowsCmd(prompt) : prompt;
    const invocation = buildManagedCliInvocation(options.tool, executable, effectivePrompt, {
      permissionMode,
      ...(resumeSessionId ? { resumeSessionId } : {}),
      ...(options.addDirs?.length ? { addDirs: options.addDirs } : {}),
      ...(options.mcpConfigPath ? { mcpConfigPath: options.mcpConfigPath } : {}),
    });

    const runId = `cli-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
    const threadId = options.threadId?.trim() || runId;
    const turnIndex =
      typeof options.turnIndex === "number" && options.turnIndex >= 1 ? options.turnIndex : 1;
    const startedMs = Date.now();
    const record: ManagedCliRunRecord = {
      runId,
      threadId,
      ...(options.parentRunId ? { parentRunId: options.parentRunId } : {}),
      turnIndex,
      workspaceId: options.workspaceId,
      ...(options.batchId ? { batchId: options.batchId } : {}),
      ...(options.dispatchId ? { dispatchId: options.dispatchId } : {}),
      ...(options.parentSessionId ? { parentSessionId: options.parentSessionId } : {}),
      ...(options.repositoryId ? { repositoryId: options.repositoryId } : {}),
      ...(options.repositoryAlias ? { repositoryAlias: options.repositoryAlias } : {}),
      tool: options.tool,
      tier,
      permissionMode,
      cwd,
      prompt: (options.displayPrompt || prompt).trim(),
      commandPreview: `${path.basename(invocation.command)} ${invocation.args
        .map((arg) => (arg.length > 72 ? arg.slice(0, 71) + "…" : arg))
        .join(" ")}`,
      ...(options.briefPath ? { briefPath: options.briefPath } : {}),
      resumeMode: options.resumeMode || (resumeSessionId ? "native" : "fresh"),
      ...(options.resumeFallbackReason
        ? { resumeFallbackReason: options.resumeFallbackReason }
        : {}),
      ...(resumeSessionId ? { resumedFromSessionId: resumeSessionId } : {}),
      ...(resumeSessionId ? { externalSessionId: resumeSessionId } : {}),
      status: "running",
      exitCode: null,
      signal: null,
      startedAt: new Date(startedMs).toISOString(),
      output: "",
      events: [],
    };

    const childEnv: NodeJS.ProcessEnv = { ...process.env, ...(options.extraEnv ?? {}) };
    delete childEnv.ELECTRON_RUN_AS_NODE;
    delete childEnv.VSCODE_IPC_HOOK_CLI;

    const child = isWindowsCmd
      ? spawn(
          process.env.ComSpec || "cmd.exe",
          ["/d", "/s", "/c", invocation.command, ...invocation.args],
          {
            cwd,
            env: childEnv,
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
          },
        )
      : spawn(invocation.command, invocation.args, {
          cwd,
          env: childEnv,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });

    const timeoutMs = Math.max(5_000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const listeners = new Set<(msg: ManagedCliStreamMessage) => void>();

    const entry: ActiveRunEntry = {
      record,
      child,
      home: options.home,
      cancelled: false,
      listeners,
      timer: setTimeout(() => {
        entry.record.error = `托管运行超时（>${Math.round(timeoutMs / 1000)}s），已自动中止`;
        killProcessTree(child);
      }, timeoutMs),
    };
    entry.timer.unref();
    this.active.set(runId, entry);
    persistRunRecord(options.home, record);

    let lastPersistMs = Date.now();
    const persistProgress = (force = false) => {
      const now = Date.now();
      if (!force && now - lastPersistMs < 3000) return;
      lastPersistMs = now;
      persistRunRecord(options.home, record);
    };

    const appendOutput = (chunk: string, stream: "stdout" | "stderr") => {
      if (!chunk) return;
      if (record.output.length + chunk.length <= MAX_OUTPUT_CHARS) {
        record.output += chunk;
      } else {
        const keep = MAX_OUTPUT_CHARS - 200;
        const combined = record.output + chunk;
        record.output =
          combined.slice(0, Math.floor(keep * 0.25)) +
          "\n…[早期输出过长已折叠]…\n" +
          combined.slice(-Math.floor(keep * 0.75));
        record.outputTruncated = true;
      }
      persistProgress(false);
      for (const listener of listeners) {
        listener({ type: "chunk", chunk, stream });
      }
    };

    let eventSeq = 0;
    const appendStructuredEvent = (
      partial: Omit<ManagedCliStructuredEvent, "seq" | "timestamp">,
    ) => {
      eventSeq += 1;
      const event: ManagedCliStructuredEvent = {
        seq: eventSeq,
        timestamp: new Date().toISOString(),
        ...partial,
      };
      if (record.events.length < MAX_STORED_EVENTS) {
        record.events.push(event);
      } else {
        // Keep earliest init event + sliding tail window
        const first = record.events[0];
        record.events = first
          ? [first, ...record.events.slice(-(MAX_STORED_EVENTS - 2)), event]
          : [...record.events.slice(-(MAX_STORED_EVENTS - 1)), event];
        record.eventsTruncated = true;
      }
      for (const listener of listeners) {
        listener({
          type: "event",
          event,
          ...(record.externalSessionId ? { externalSessionId: record.externalSessionId } : {}),
          ...(record.model ? { model: record.model } : {}),
          ...(record.usage ? { usage: { ...record.usage } } : {}),
          ...(record.finalSummary ? { finalSummary: record.finalSummary } : {}),
        });
      }
    };

    const lineBuffer = tier === "tier1" ? new NdjsonLineBuffer() : null;
    const processTier1Line = (line: string) => {
      if (!line.trim()) return;
      const parsed = parseTier1StreamLine(options.tool, line, cwd);
      if (!parsed.structured) {
        appendOutput(`${line}\n`, "stdout");
        return;
      }
      const prevSessionId = record.externalSessionId;
      if (parsed.sessionId) record.externalSessionId = parsed.sessionId;
      if (parsed.model) record.model = parsed.model;
      if (parsed.usage) {
        record.usage = { ...(record.usage ?? {}), ...parsed.usage };
      }
      if (parsed.assistantSummary) {
        record.finalSummary = parsed.assistantSummary;
      }
      if (parsed.sessionId && parsed.sessionId !== prevSessionId) {
        persistProgress(true);
      } else {
        persistProgress(false);
      }
      for (const ev of parsed.events) {
        appendStructuredEvent(ev);
      }
      if (parsed.readableLog) {
        appendOutput(`${parsed.readableLog}\n`, "stdout");
      }
    };

    let finalized = false;
    const finalize = async (
      status: ManagedCliRunStatus,
      exitCode: number | null,
      signal: string | null,
      errorMessage?: string,
    ) => {
      if (finalized) return;
      finalized = true;
      clearTimeout(entry.timer);

      if (lineBuffer) {
        for (const trailing of lineBuffer.flush()) {
          processTier1Line(trailing);
        }
      }

      const finishedMs = Date.now();
      record.status = status;
      record.exitCode = exitCode;
      record.signal = signal;
      record.finishedAt = new Date(finishedMs).toISOString();
      record.durationMs = Math.max(1, finishedMs - startedMs);
      if (errorMessage) record.error = errorMessage;

      if (options.gitBaseline) {
        try {
          record.acceptance = await collectWorkspaceGitAcceptance(
            options.gitBaseline,
            options.acceptanceRequirement,
          );
        } catch {
          // git acceptance failure must never crash run finalization
        }
      }

      this.active.delete(runId);
      if (options.mcpConfigPath) {
        try {
          if (fs.existsSync(options.mcpConfigPath)) fs.unlinkSync(options.mcpConfigPath);
        } catch {
          // best-effort temp MCP config cleanup
        }
      }
      const snapshot = cloneRun(record);
      this.completed.set(runId, snapshot);
      if (this.completed.size > MAX_STORED_RUNS) {
        const oldest = this.completed.keys().next().value;
        if (oldest) this.completed.delete(oldest);
      }
      persistRunRecord(options.home, snapshot);
      for (const listener of listeners) {
        listener({ type: "done", run: cloneRun(snapshot) });
      }
      listeners.clear();
      for (const finishedListener of [...this.finishedListeners]) {
        try {
          finishedListener(cloneRun(snapshot));
        } catch {
          // listener errors must not disrupt runner finalization
        }
      }
    };

    child.stdout?.on("data", (buf: Buffer) => {
      const text = buf.toString("utf8");
      if (lineBuffer) {
        for (const line of lineBuffer.push(text)) {
          processTier1Line(line);
        }
      } else {
        appendOutput(text, "stdout");
      }
    });
    child.stderr?.on("data", (buf: Buffer) => appendOutput(buf.toString("utf8"), "stderr"));

    child.once("error", (err: NodeJS.ErrnoException) => {
      const msg =
        err.code === "ENOENT"
          ? `未找到命令 ${invocation.command}，请在设置页检查该 CLI 工具路径`
          : `启动 CLI Agent 失败：${err.message}`;
      appendOutput(`\n[错误] ${msg}\n`, "stderr");
      void finalize("failed", null, null, msg);
    });

    child.once("close", (code, sig) => {
      if (entry.cancelled) {
        void finalize("cancelled", code, sig, "已由用户手动中止");
      } else if (record.error) {
        void finalize("failed", code, sig, record.error);
      } else if (code === 0) {
        void finalize("succeeded", code, sig);
      } else {
        void finalize(
          "failed",
          code,
          sig,
          diagnoseCliFailure(options.tool, record.output, code, sig),
        );
      }
    });

    return cloneRun(record);
  }

  getRun(home: string, runId: string): ManagedCliRunRecord | null {
    const active = this.active.get(runId);
    if (active) return cloneRun(active.record);
    const cached = this.completed.get(runId);
    if (cached) return cloneRun(cached);
    const target = path.join(cliRunsDirectory(home), `${safeRunSegment(runId)}.json`);
    if (!fs.existsSync(target)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(target, "utf8")) as Partial<ManagedCliRunRecord>;
      const normalized = normalizeLoadedRun(parsed);
      if (!normalized) return null;
      if (normalized.status === "running") {
        normalized.status = "failed";
        normalized.error = normalized.error || "客户端进程重启，托管运行已中断";
      }
      return normalized;
    } catch {
      return null;
    }
  }

  listRuns(home: string, workspaceId?: string): ManagedCliRunRecord[] {
    const byId = new Map<string, ManagedCliRunRecord>();
    for (const disk of loadDiskRuns(home)) {
      if (disk.status === "running" && !this.active.has(disk.runId)) {
        disk.status = "failed";
        disk.error = disk.error || "客户端进程重启，托管运行已中断";
      }
      byId.set(disk.runId, disk);
    }
    for (const done of this.completed.values()) {
      byId.set(done.runId, cloneRun(done));
    }
    for (const live of this.active.values()) {
      byId.set(live.record.runId, cloneRun(live.record));
    }
    return [...byId.values()]
      .filter((item) => (!workspaceId ? true : item.workspaceId === workspaceId))
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .slice(0, 50);
  }

  listThreadRuns(home: string, threadId: string): ManagedCliRunRecord[] {
    return this.listRuns(home)
      .filter((item) => item.threadId === threadId || item.runId === threadId)
      .sort((a, b) => a.turnIndex - b.turnIndex || a.startedAt.localeCompare(b.startedAt));
  }

  isActive(runId: string): boolean {
    return this.active.has(runId);
  }

  activeCount(): number {
    return this.active.size;
  }

  cancelAll(home: string): void {
    for (const runId of [...this.active.keys()]) {
      this.cancelRun(home, runId);
    }
  }

  subscribe(runId: string, listener: (msg: ManagedCliStreamMessage) => void): () => void {
    const entry = this.active.get(runId);
    if (!entry) return () => {};
    entry.listeners.add(listener);
    return () => {
      entry.listeners.delete(listener);
    };
  }

  cancelRun(home: string, runId: string): ManagedCliRunRecord | null {
    const entry = this.active.get(runId);
    if (!entry) return this.getRun(home, runId);
    entry.cancelled = true;
    entry.record.status = "cancelled";
    entry.record.error = "已由用户手动中止";
    killProcessTree(entry.child);
    return cloneRun(entry.record);
  }
}

export const defaultManagedCliRunner = new ManagedCliRunner();
