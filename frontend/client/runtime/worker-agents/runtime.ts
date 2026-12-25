/**
 * WorkerSessionManager：长生命周期多协议 Worker 会话池与事件落盘管理器。
 * 特性：
 * - 支持常驻 ACP 会话多轮复用（同一 dispatch 追问/打回免冷启动，零进程重建）；
 * - 空闲常驻进程自动 TTL 回收，进程退出/关闭时统一清理；
 * - 统一事件流广播（供 SSE 实时推流与编排看板消费）+ `<home>/worker-sessions/`（0o600）本机落盘；
 * - 回合结束自动采集多仓 Git Diff 验收快照（复用 `cli-acceptance.ts` → `git/diff.ts`）。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { collectWorkspaceGitAcceptance } from "../tools/cli-acceptance.ts";
import { createDefaultWorkerDriverRegistry, type WorkerDriverRegistry } from "./driver.ts";
import {
  normalizeWorkerPermissionMode,
  type CanonicalAgentEvent,
  type ManagedWorkerSessionRecord,
  type StartWorkerTurnInput,
  type WorkerAgentAvailability,
  type WorkerAgentOverrides,
  type WorkerSession,
  type WorkerTurnResult,
} from "./types.ts";

const MAX_STORED_EVENTS = 240;
const MAX_COALESCED_DELTA_CHARS = 8_000;
const MAX_STORED_SESSIONS = 150;
const IDLE_SESSION_TTL_MS = 10 * 60 * 1000;

function isEvictableVerboseEvent(event: CanonicalAgentEvent): boolean {
  return (
    event.kind === "message_delta" ||
    event.kind === "thought_delta" ||
    event.kind === "usage_update"
  );
}

export type WorkerSessionStreamMessage =
  | { type: "event"; event: CanonicalAgentEvent; record: ManagedWorkerSessionRecord }
  | { type: "done"; record: ManagedWorkerSessionRecord };

type LiveEntry = {
  record: ManagedWorkerSessionRecord;
  session: WorkerSession | null;
  busy: boolean;
  closed?: boolean;
  idleTimer?: NodeJS.Timeout;
  subscribers: Set<(msg: WorkerSessionStreamMessage) => void>;
};

function sessionsDir(home: string): string {
  return path.join(home, "worker-sessions");
}

function sessionFilePath(home: string, sessionId: string): string {
  const safe = sessionId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 96);
  return path.join(sessionsDir(home), `${safe}.json`);
}

function saveSessionRecord(home: string, record: ManagedWorkerSessionRecord): void {
  try {
    const dir = sessionsDir(home);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = sessionFilePath(home, record.sessionId);
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(record, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, file);
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(file, 0o600);
      } catch {
        // best-effort
      }
    }
    pruneOldSessions(dir);
  } catch {
    // persistence error must not break active worker
  }
}

function pruneOldSessions(dir: string): void {
  try {
    const entries = fs
      .readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => {
        const full = path.join(dir, name);
        return { full, mtimeMs: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of entries.slice(MAX_STORED_SESSIONS)) {
      try {
        fs.unlinkSync(stale.full);
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}

function loadDiskSession(home: string, sessionId: string): ManagedWorkerSessionRecord | null {
  const file = sessionFilePath(home, sessionId);
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as ManagedWorkerSessionRecord;
    if (!parsed || typeof parsed.sessionId !== "string") return null;
    return parsed;
  } catch {
    return null;
  }
}

export class WorkerSessionManager {
  readonly registry: WorkerDriverRegistry;
  private readonly live = new Map<string, LiveEntry>();
  private disposed = false;

  constructor(registry: WorkerDriverRegistry = createDefaultWorkerDriverRegistry()) {
    this.registry = registry;
  }

  detectCatalog(overrides?: WorkerAgentOverrides): WorkerAgentAvailability[] {
    return this.registry.detectAll(overrides);
  }

  getSession(home: string, sessionId: string): ManagedWorkerSessionRecord | null {
    const inMem = this.live.get(sessionId);
    if (inMem) return { ...inMem.record, events: [...inMem.record.events] };
    return loadDiskSession(home, sessionId);
  }

  listSessions(
    home: string,
    filter?: { workspaceId?: string; batchId?: string },
  ): ManagedWorkerSessionRecord[] {
    const byId = new Map<string, ManagedWorkerSessionRecord>();
    const dir = sessionsDir(home);
    if (fs.existsSync(dir)) {
      try {
        for (const name of fs.readdirSync(dir)) {
          if (!name.endsWith(".json")) continue;
          const loaded = loadDiskSession(home, name.replace(/\.json$/, ""));
          if (loaded) byId.set(loaded.sessionId, loaded);
        }
      } catch {
        // ignore
      }
    }
    for (const entry of this.live.values()) {
      byId.set(entry.record.sessionId, { ...entry.record, events: [...entry.record.events] });
    }
    return [...byId.values()]
      .filter((item) => {
        if (filter?.workspaceId && item.workspaceId !== filter.workspaceId) return false;
        if (filter?.batchId && item.batchId !== filter.batchId) return false;
        return true;
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  subscribe(sessionId: string, listener: (msg: WorkerSessionStreamMessage) => void): () => void {
    const entry = this.live.get(sessionId);
    if (!entry) return () => {};
    entry.subscribers.add(listener);
    return () => {
      entry.subscribers.delete(listener);
    };
  }

  /** 启动新 Worker 会话或在已有常驻 ACP 会话上发起下一轮执行（异步后台运行，立即返回会话记录）。 */
  startTurn(input: StartWorkerTurnInput): ManagedWorkerSessionRecord {
    const permissionMode = normalizeWorkerPermissionMode(input.permissionMode);
    const now = new Date().toISOString();
    const existing = input.existingSessionId ? this.live.get(input.existingSessionId) : undefined;
    const availability = this.registry.detect(input.agentId, input.overrides);
    const predictedTransport = availability.activeTransport ?? "acp";

    let entry: LiveEntry;
    if (existing && existing.record.agentId === input.agentId) {
      if (existing.busy) {
        throw new Error("该 Worker 会话仍在执行中，请等待当前回合结束或先中止");
      }
      if (existing.idleTimer) {
        clearTimeout(existing.idleTimer);
        existing.idleTimer = undefined;
      }
      existing.busy = true;
      existing.record.permissionMode = permissionMode;
      existing.record.status = "running";
      existing.record.turnCount += 1;
      existing.record.lastPrompt = input.displayPrompt || input.prompt;
      existing.record.error = undefined;
      existing.record.finishedAt = undefined;
      existing.record.updatedAt = now;
      entry = existing;
    } else {
      const sessionId =
        input.existingSessionId ||
        `wsess-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 6)}`;
      const record: ManagedWorkerSessionRecord = {
        sessionId,
        workspaceId: input.workspaceId,
        ...(input.batchId ? { batchId: input.batchId } : {}),
        ...(input.dispatchId ? { dispatchId: input.dispatchId } : {}),
        ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
        ...(input.repositoryId ? { repositoryId: input.repositoryId } : {}),
        ...(input.repositoryAlias ? { repositoryAlias: input.repositoryAlias } : {}),
        agentId: input.agentId,
        transport: predictedTransport,
        permissionMode,
        cwd: input.cwd,
        turnCount: 1,
        status: "running",
        lastPrompt: input.displayPrompt || input.prompt,
        events: [],
        startedAt: now,
        updatedAt: now,
      };
      entry = {
        record,
        session: null,
        busy: true,
        subscribers: new Set(),
      };
      this.live.set(sessionId, entry);
    }

    saveSessionRecord(input.home, entry.record);
    void this.executeTurnLifecycle(entry, input);
    return { ...entry.record, events: [...entry.record.events] };
  }

  async cancelSession(sessionId: string): Promise<boolean> {
    const entry = this.live.get(sessionId);
    if (!entry) return false;
    if (entry.session) {
      await entry.session.cancelTurn().catch(() => undefined);
    }
    return true;
  }

  async closeSession(sessionId: string): Promise<void> {
    const entry = this.live.get(sessionId);
    if (!entry) return;
    entry.closed = true;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    this.live.delete(sessionId);
    if (entry.session) {
      const sess = entry.session;
      entry.session = null;
      await sess.close().catch(() => undefined);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const ids = [...this.live.keys()];
    await Promise.all(ids.map((id) => this.closeSession(id)));
  }

  private broadcast(entry: LiveEntry, msg: WorkerSessionStreamMessage): void {
    for (const listener of entry.subscribers) {
      try {
        listener(msg);
      } catch {
        // isolate subscriber failures
      }
    }
  }

  private scheduleIdleClose(sessionId: string, entry: LiveEntry): void {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    if (!entry.session || !entry.session.isPersistent) {
      this.live.delete(sessionId);
      return;
    }
    entry.idleTimer = setTimeout(() => {
      if (!entry.busy) {
        void this.closeSession(sessionId);
      }
    }, IDLE_SESSION_TTL_MS);
    entry.idleTimer.unref();
  }

  private async executeTurnLifecycle(entry: LiveEntry, input: StartWorkerTurnInput): Promise<void> {
    const rec = entry.record;
    let eventSeq = rec.events.reduce((max, item) => Math.max(max, item.seq || 0), 0);
    const handleEvent = (rawEvent: CanonicalAgentEvent) => {
      eventSeq += 1;
      const event: CanonicalAgentEvent = {
        ...rawEvent,
        seq: eventSeq,
      };
      const prev = rec.events[rec.events.length - 1];
      if (
        (event.kind === "message_delta" || event.kind === "thought_delta") &&
        prev &&
        prev.kind === event.kind &&
        prev.text.length + event.text.length <= MAX_COALESCED_DELTA_CHARS
      ) {
        rec.events[rec.events.length - 1] = {
          ...prev,
          text: prev.text + event.text,
          timestamp: event.timestamp,
        };
      } else if (event.kind === "tool_call") {
        const existingIdx = rec.events.findIndex(
          (item) => item.kind === "tool_call" && item.toolCallId === event.toolCallId,
        );
        if (existingIdx >= 0) {
          rec.events[existingIdx] = event;
        } else {
          rec.events.push(event);
        }
      } else {
        rec.events.push(event);
      }

      if (rec.events.length > MAX_STORED_EVENTS) {
        const dropIdx = rec.events.findIndex((item) => isEvictableVerboseEvent(item));
        rec.events.splice(dropIdx >= 0 ? dropIdx : 0, 1);
        rec.eventsTruncated = true;
      }
      if (event.kind === "session_ready") {
        rec.transport = event.transport;
        if (event.externalSessionId) rec.externalSessionId = event.externalSessionId;
        if (event.model) rec.model = event.model;
      } else if (event.kind === "plan_update") {
        rec.planEntries = event.entries;
      } else if (event.kind === "usage_update") {
        rec.usage = { ...(rec.usage ?? {}), ...event.usage };
      }
      rec.updatedAt = event.timestamp;
      input.onEvent?.(event);
      this.broadcast(entry, {
        type: "event",
        event,
        record: { ...rec, events: [...rec.events] },
      });
    };

    let result: WorkerTurnResult;
    try {
      if (this.disposed || entry.closed) return;
      if (!entry.session) {
        const created = await this.registry.createSession(
          {
            agentId: input.agentId,
            cwd: input.cwd,
            additionalDirectories: input.additionalDirectories,
            permissionMode: rec.permissionMode,
            resumeSessionId: input.resumeSessionId || rec.externalSessionId,
            callbackEndpoint: input.callbackEndpoint,
            extraEnv: input.extraEnv,
            briefPath: input.briefPath,
            onEvent: handleEvent,
            onPermissionRequest: input.onPermissionRequest,
          },
          input.overrides,
        );
        if (this.disposed || entry.closed) {
          await created.close().catch(() => undefined);
          return;
        }
        entry.session = created;
        rec.transport = entry.session.transport;
        if (entry.session.externalSessionId) {
          rec.externalSessionId = entry.session.externalSessionId;
        }
      } else if (entry.session.setPermissionMode) {
        await entry.session.setPermissionMode(rec.permissionMode).catch(() => undefined);
      }

      if (this.disposed || entry.closed) return;
      result = await entry.session.sendTurn(input.prompt);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result = {
        status: "failed",
        stopReason: "error",
        summary: "",
        error: message,
      };
      handleEvent({
        seq: rec.events.length + 1,
        timestamp: new Date().toISOString(),
        kind: "error",
        message,
      });
    }

    if (result.externalSessionId) rec.externalSessionId = result.externalSessionId;
    if (result.model) rec.model = result.model;
    if (result.usage) rec.usage = { ...(rec.usage ?? {}), ...result.usage };
    if (result.planEntries?.length) rec.planEntries = result.planEntries;
    if (result.summary) rec.finalSummary = result.summary;
    if (result.error) rec.error = result.error;

    if (input.gitBaseline && rec.transport !== "desktop_handoff") {
      try {
        rec.acceptance = await collectWorkspaceGitAcceptance(
          input.gitBaseline,
          input.acceptanceRequirement,
        );
      } catch {
        // non-fatal acceptance scan
      }
    }

    rec.status =
      result.status === "cancelled"
        ? "cancelled"
        : result.status === "failed"
          ? "failed"
          : "succeeded";
    rec.finishedAt = new Date().toISOString();
    rec.updatedAt = rec.finishedAt;
    entry.busy = false;
    saveSessionRecord(input.home, rec);

    const snapshot: ManagedWorkerSessionRecord = { ...rec, events: [...rec.events] };
    this.broadcast(entry, { type: "done", record: snapshot });

    if (entry.session && !entry.session.isPersistent) {
      await entry.session.close().catch(() => undefined);
      entry.session = null;
    }
    this.scheduleIdleClose(rec.sessionId, entry);

    if (input.onTurnFinished) {
      try {
        await input.onTurnFinished(snapshot, result);
      } catch {
        // isolate hook errors
      }
    }
  }
}

export const defaultWorkerSessionManager = new WorkerSessionManager();
