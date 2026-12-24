import type {
  ChatActionProposal,
  ChatAgentStep,
  ChatAgentTurnUsage,
  ChatAttachmentMeta,
  ClientUiEffect,
} from "./runtime/index.ts";

export type ActiveTurnKind = "chat" | "skill";

export type ActiveTurnMention = {
  type: "requirement" | "repository" | "workspace" | "release" | "member";
  id: string;
  label: string;
};

export type ActiveTurnSkillJob = {
  jobId: string;
  skillId: string;
  longRunning: boolean;
};

export type ActiveTurnSnapshot = {
  sessionId: string;
  runId: string;
  kind: ActiveTurnKind;
  skillId?: string;
  startedAt: string;
  isResume: boolean;
  userMessageId?: string;
  userContent: string;
  userMentions: ActiveTurnMention[];
  userAttachments: ChatAttachmentMeta[];
  title?: string;
  assistantContent: string;
  steps: ChatAgentStep[];
  pendingProposals: ChatActionProposal[];
  uiEffects: ClientUiEffect[];
  usage?: ChatAgentTurnUsage | null;
  skillJob?: ActiveTurnSkillJob | null;
  error: string;
  seq: number;
};

export type ActiveTurnSummary = {
  sessionId: string;
  runId: string;
  kind: ActiveTurnKind;
  skillId?: string;
  startedAt: string;
};

export type StartAgentTurnOptions = {
  sessionId: string;
  runId: string;
  kind: ActiveTurnKind;
  skillId?: string;
  startedAt: string;
  isResume: boolean;
  userMessageId?: string;
  userContent: string;
  userMentions: ActiveTurnMention[];
  userAttachments?: ChatAttachmentMeta[];
};

export type SseResponseLike = NodeJS.WritableStream & {
  headersSent?: boolean;
  writableEnded?: boolean;
  destroyed?: boolean;
  writeHead: (statusCode: number, headers: Record<string, string>) => unknown;
  flushHeaders?: () => void;
  end: () => unknown;
  on: (event: string, listener: () => void) => unknown;
  off?: (event: string, listener: () => void) => unknown;
  removeListener?: (event: string, listener: () => void) => unknown;
};

type TurnSseFrame = {
  seq: number;
  event: string;
  data: Record<string, unknown>;
};

type TurnSubscriber = {
  send: (frame: TurnSseFrame) => void;
  close: () => void;
};

const SSE_HEADERS: Record<string, string> = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
};

export function writeSse(
  raw: NodeJS.WritableStream & { writableEnded?: boolean; destroyed?: boolean },
  event: string,
  data: unknown,
): boolean {
  if (raw.writableEnded || raw.destroyed) return false;
  try {
    raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    return true;
  } catch {
    return false;
  }
}

function removeCloseListener(raw: SseResponseLike, listener: () => void): void {
  if (typeof raw.off === "function") raw.off("close", listener);
  else if (typeof raw.removeListener === "function") raw.removeListener("close", listener);
}

/**
 * 单个活跃对话回合的内存句柄：
 * - 执行生命周期与 HTTP SSE 连接解耦，`raw.on("close")` 仅解除订阅，绝不中止 `controller`；
 * - 只有显式调用 `cancel()`（来自 `/cancel` 接口或客户端关闭）才会触发 `controller.abort()`；
 * - 维护当前合并快照与单调递增 `seq`，供 `/stream` 重连客户端零漏帧、零重复地接续订阅。
 */
export class AgentTurnHandle {
  readonly sessionId: string;
  readonly runId: string;
  readonly kind: ActiveTurnKind;
  readonly skillId?: string;
  readonly startedAt: string;
  readonly controller: AbortController;
  readonly signal: AbortSignal;
  readonly done: Promise<void>;

  private readonly snapshot: ActiveTurnSnapshot;
  private readonly subscribers = new Set<TurnSubscriber>();
  private readonly onFinishCleanup: (handle: AgentTurnHandle) => void;
  private resolveDone!: () => void;
  private finished = false;
  private seq = 0;

  constructor(
    options: StartAgentTurnOptions,
    controller: AbortController,
    onFinishCleanup: (handle: AgentTurnHandle) => void,
  ) {
    this.sessionId = options.sessionId;
    this.runId = options.runId;
    this.kind = options.kind;
    this.skillId = options.skillId;
    this.startedAt = options.startedAt;
    this.controller = controller;
    this.signal = controller.signal;
    this.onFinishCleanup = onFinishCleanup;
    this.done = new Promise<void>((resolve) => {
      this.resolveDone = resolve;
    });
    this.snapshot = {
      sessionId: options.sessionId,
      runId: options.runId,
      kind: options.kind,
      ...(options.skillId ? { skillId: options.skillId } : {}),
      startedAt: options.startedAt,
      isResume: options.isResume,
      ...(options.userMessageId ? { userMessageId: options.userMessageId } : {}),
      userContent: options.userContent,
      userMentions: options.userMentions.map((item) => ({ ...item })),
      userAttachments: (options.userAttachments ?? []).map((item) => ({ ...item })),
      assistantContent: "",
      steps: [],
      pendingProposals: [],
      uiEffects: [],
      usage: null,
      skillJob: null,
      error: "",
      seq: 0,
    };
  }

  isFinished(): boolean {
    return this.finished;
  }

  getSteps(): ChatAgentStep[] {
    return this.snapshot.steps.map((step) => ({ ...step }));
  }

  getSnapshot(): ActiveTurnSnapshot {
    return {
      ...this.snapshot,
      userMentions: this.snapshot.userMentions.map((item) => ({ ...item })),
      userAttachments: this.snapshot.userAttachments.map((item) => ({ ...item })),
      steps: this.snapshot.steps.map((step) => ({ ...step })),
      pendingProposals: this.snapshot.pendingProposals.map((item) => ({ ...item })),
      uiEffects: this.snapshot.uiEffects.map((item) => ({ ...item })),
      usage: this.snapshot.usage ? { ...this.snapshot.usage } : null,
      skillJob: this.snapshot.skillJob ? { ...this.snapshot.skillJob } : null,
    };
  }

  private upsertStep(step: ChatAgentStep): void {
    const idx = this.snapshot.steps.findIndex((item) => item.id === step.id);
    if (idx >= 0) this.snapshot.steps[idx] = { ...step };
    else this.snapshot.steps.push({ ...step });
  }

  emit(event: string, data: Record<string, unknown>): void {
    if (this.finished) return;
    if (event === "title_updated" && typeof data.title === "string") {
      this.snapshot.title = data.title;
    } else if (event === "skill_job" && typeof data.jobId === "string") {
      this.snapshot.skillJob = {
        jobId: data.jobId,
        skillId: String(data.skillId || ""),
        longRunning: Boolean(data.longRunning),
      };
    } else if (
      (event === "step_start" || event === "step_update" || event === "step_done") &&
      data.step &&
      typeof data.step === "object"
    ) {
      this.upsertStep(data.step as ChatAgentStep);
    } else if (event === "text_delta" && typeof data.delta === "string") {
      this.snapshot.assistantContent += data.delta;
    } else if (event === "action_card" && data.proposal && typeof data.proposal === "object") {
      this.snapshot.pendingProposals.push(data.proposal as ChatActionProposal);
    } else if (event === "ui_effect" && data.effect && typeof data.effect === "object") {
      this.snapshot.uiEffects.push(data.effect as ClientUiEffect);
    } else if (event === "usage" && data.usage && typeof data.usage === "object") {
      this.snapshot.usage = data.usage as ChatAgentTurnUsage;
    } else if (event === "error" && typeof data.message === "string") {
      this.snapshot.error = data.message;
    }

    this.seq += 1;
    this.snapshot.seq = this.seq;
    const frame: TurnSseFrame = { seq: this.seq, event, data };
    for (const subscriber of [...this.subscribers]) {
      subscriber.send(frame);
    }
  }

  attach(raw: SseResponseLike, options?: { includeSnapshot?: boolean }): () => void {
    if (raw.destroyed || raw.writableEnded) return () => {};
    if (!raw.headersSent) {
      try {
        raw.writeHead(200, SSE_HEADERS);
        raw.flushHeaders?.();
      } catch {
        return () => {};
      }
    }
    if (this.finished) {
      if (!raw.writableEnded && !raw.destroyed) raw.end();
      return () => {};
    }

    let lastSentSeq = 0;
    if (options?.includeSnapshot) {
      const snap = this.getSnapshot();
      lastSentSeq = snap.seq;
      if (!writeSse(raw, "snapshot", snap)) return () => {};
    }

    let detached = false;
    const onClose = () => {
      detach();
    };
    const subscriber: TurnSubscriber = {
      send: (frame) => {
        if (detached || frame.seq <= lastSentSeq) return;
        lastSentSeq = frame.seq;
        if (!writeSse(raw, frame.event, frame.data)) detach();
      },
      close: () => {
        if (detached) return;
        detach();
        if (!raw.writableEnded && !raw.destroyed) {
          try {
            raw.end();
          } catch {
            // ignore broken pipe during close
          }
        }
      },
    };
    const detach = () => {
      if (detached) return;
      detached = true;
      this.subscribers.delete(subscriber);
      removeCloseListener(raw, onClose);
    };

    this.subscribers.add(subscriber);
    raw.on("close", onClose);
    return detach;
  }

  cancel(): boolean {
    if (this.finished) return false;
    if (!this.controller.signal.aborted) {
      this.controller.abort();
    }
    return true;
  }

  finish(): void {
    if (this.finished) return;
    this.finished = true;
    // 先移出活跃表，再关闭所有 SSE 订阅流，保证调用方在流结束瞬间查询 active-sessions / stream 已收敛
    this.onFinishCleanup(this);
    const current = [...this.subscribers];
    this.subscribers.clear();
    for (const subscriber of current) {
      subscriber.close();
    }
    this.resolveDone();
  }
}

export type AgentTurnReservation = {
  readonly sessionId: string;
  readonly controller: AbortController;
  readonly signal: AbortSignal;
  release: () => void;
};

/**
 * 进程内（按 `buildClient` 实例隔离）对话回合管理器，负责同会话并发占位、重连订阅与显式取消。
 */
export class AgentTurnManager {
  private readonly reservations = new Map<string, AgentTurnReservation>();
  private readonly active = new Map<string, AgentTurnHandle>();

  has(sessionId: string): boolean {
    return this.reservations.has(sessionId) || this.active.has(sessionId);
  }

  get(sessionId: string): AgentTurnHandle | null {
    return this.active.get(sessionId) ?? null;
  }

  reserve(sessionId: string): AgentTurnReservation | null {
    if (!sessionId || this.has(sessionId)) return null;
    const controller = new AbortController();
    let released = false;
    const reservation: AgentTurnReservation = {
      sessionId,
      controller,
      signal: controller.signal,
      release: () => {
        if (released) return;
        released = true;
        if (this.reservations.get(sessionId) === reservation) {
          this.reservations.delete(sessionId);
        }
      },
    };
    this.reservations.set(sessionId, reservation);
    return reservation;
  }

  start(
    options: StartAgentTurnOptions,
    reservation?: AgentTurnReservation,
  ): AgentTurnHandle | null {
    let controller: AbortController;
    if (reservation) {
      if (this.reservations.get(options.sessionId) !== reservation) return null;
      this.reservations.delete(options.sessionId);
      controller = reservation.controller;
    } else {
      if (!options.sessionId || this.has(options.sessionId)) return null;
      controller = new AbortController();
    }

    const handle = new AgentTurnHandle(options, controller, (finished) => {
      if (this.active.get(finished.sessionId) === finished) {
        this.active.delete(finished.sessionId);
      }
    });
    this.active.set(options.sessionId, handle);
    return handle;
  }

  cancel(sessionId: string): boolean {
    const running = this.active.get(sessionId);
    if (running) return running.cancel();
    const pending = this.reservations.get(sessionId);
    if (pending) {
      if (!pending.controller.signal.aborted) pending.controller.abort();
      return true;
    }
    return false;
  }

  cancelAll(): void {
    for (const pending of this.reservations.values()) {
      if (!pending.controller.signal.aborted) pending.controller.abort();
    }
    for (const running of [...this.active.values()]) {
      running.cancel();
    }
  }

  listActive(): ActiveTurnSummary[] {
    const items: ActiveTurnSummary[] = [];
    for (const handle of this.active.values()) {
      if (handle.isFinished() || !handle.sessionId || handle.sessionId.startsWith("predev:")) {
        continue;
      }
      items.push({
        sessionId: handle.sessionId,
        runId: handle.runId,
        kind: handle.kind,
        ...(handle.skillId ? { skillId: handle.skillId } : {}),
        startedAt: handle.startedAt,
      });
    }
    return items.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  }
}

export function createAgentTurnManager(): AgentTurnManager {
  return new AgentTurnManager();
}
