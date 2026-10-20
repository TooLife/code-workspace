import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { WorkbenchDatabase } from "../../infrastructure/database.ts";

export interface JobEvent {
  type: "state" | "log" | "result" | "error";
  data: unknown;
}

export class JobQueuePausedError extends Error {
  readonly code = "JOB_QUEUE_PAUSED";

  constructor() {
    super("Job queue is not accepting new jobs");
    this.name = "JobQueuePausedError";
  }
}

export class JobQueue {
  readonly events = new EventEmitter();
  private tail: Promise<void> = Promise.resolve();
  private readonly db: WorkbenchDatabase;
  private paused = false;
  private sealed = false;

  constructor(db: WorkbenchDatabase) {
    this.db = db;
  }

  create(
    kind: string,
    input: unknown,
    executor: (log: (message: string) => void) => Promise<unknown>,
  ): string {
    this.assertAccepting();
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        "INSERT INTO jobs(id, kind, state, input_json, created_at) VALUES (?, ?, 'pending', ?, ?)",
      )
      .run(id, kind, JSON.stringify(input), now);
    this.emit(id, { type: "state", data: { state: "pending" } });
    this.tail = this.tail.then(() => this.execute(id, executor)).catch(() => undefined);
    return id;
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    if (!this.sealed) this.paused = false;
  }

  seal(): void {
    this.sealed = true;
    this.paused = true;
  }

  whenIdle(): Promise<void> {
    return this.tail;
  }

  get(id: string): Record<string, unknown> | undefined {
    const row = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as
      Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      ...row,
      input: JSON.parse(String(row.input_json)),
      result: row.result_json ? JSON.parse(String(row.result_json)) : null,
      logs: JSON.parse(String(row.logs_json)),
    };
  }

  cancel(id: string): boolean {
    this.assertAccepting();
    const result = this.db
      .prepare(
        "UPDATE jobs SET state = 'cancelled', finished_at = ? WHERE id = ? AND state = 'pending'",
      )
      .run(new Date().toISOString(), id);
    if (result.changes) this.emit(id, { type: "state", data: { state: "cancelled" } });
    return result.changes > 0;
  }

  private assertAccepting(): void {
    if (this.paused) throw new JobQueuePausedError();
  }

  private async execute(
    id: string,
    executor: (log: (message: string) => void) => Promise<unknown>,
  ): Promise<void> {
    const current = this.db.prepare("SELECT state FROM jobs WHERE id = ?").get(id) as
      { state: string } | undefined;
    if (!current || current.state !== "pending") return;
    this.db
      .prepare("UPDATE jobs SET state = 'running', started_at = ? WHERE id = ?")
      .run(new Date().toISOString(), id);
    this.emit(id, { type: "state", data: { state: "running" } });
    const log = (message: string) => {
      const row = this.db.prepare("SELECT logs_json FROM jobs WHERE id = ?").get(id) as {
        logs_json: string;
      };
      const logs = JSON.parse(row.logs_json) as string[];
      logs.push(message);
      this.db.prepare("UPDATE jobs SET logs_json = ? WHERE id = ?").run(JSON.stringify(logs), id);
      this.emit(id, { type: "log", data: { message } });
    };
    try {
      const result = await executor(log);
      this.db
        .prepare(
          "UPDATE jobs SET state = 'succeeded', result_json = ?, finished_at = ? WHERE id = ?",
        )
        .run(JSON.stringify(result ?? null), new Date().toISOString(), id);
      this.emit(id, { type: "result", data: result });
      this.emit(id, { type: "state", data: { state: "succeeded" } });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.db
        .prepare("UPDATE jobs SET state = 'failed', error = ?, finished_at = ? WHERE id = ?")
        .run(message, new Date().toISOString(), id);
      this.emit(id, { type: "error", data: { message } });
      this.emit(id, { type: "state", data: { state: "failed" } });
    }
  }

  private emit(id: string, event: JobEvent): void {
    this.events.emit(id, event);
  }
}
