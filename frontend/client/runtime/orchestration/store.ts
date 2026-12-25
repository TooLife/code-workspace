/**
 * 主/子 Agent 编排批次与血缘索引的本机磁盘存储（`<home>/worker-dispatches/`，POSIX `0o600`）。
 * 严格仅落当前电脑客户端状态目录，绝不上传至后端 PostgreSQL。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  OrchestrationBatchRecord,
  OrchestrationBatchStatus,
  OrchestrationBatchSummary,
  WorkerDispatchStatus,
} from "./types.ts";

const MAX_STORED_BATCHES = 200;

const ACTIVE_WORKER_STATUSES = new Set<WorkerDispatchStatus>([
  "queued",
  "waiting_lock",
  "running",
  "waiting_decision",
  "reviewing",
  "retrying",
]);

const ACTIVE_BATCH_STATUSES = new Set<OrchestrationBatchStatus>([
  "planned",
  "running",
  "waiting_decision",
  "reviewing",
]);

function secureMode(target: string, mode: number) {
  if (process.platform === "win32") return;
  try {
    fs.chmodSync(target, mode);
  } catch {
    // best-effort permission hardening
  }
}

export function orchestrationRootDir(home: string): string {
  return path.join(home, "worker-dispatches");
}

function batchesDir(home: string): string {
  return path.join(orchestrationRootDir(home), "batches");
}

function indexFilePath(home: string): string {
  return path.join(orchestrationRootDir(home), "index.json");
}

function safeSegment(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 96);
}

function batchFilePath(home: string, batchId: string): string {
  return path.join(batchesDir(home), `${safeSegment(batchId)}.json`);
}

function atomicWriteJson(target: string, data: unknown): void {
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  secureMode(dir, 0o700);
  const tmp = `${target}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, target);
    secureMode(target, 0o600);
  } finally {
    if (fs.existsSync(tmp)) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore
      }
    }
  }
}

export function summarizeBatch(batch: OrchestrationBatchRecord): OrchestrationBatchSummary {
  let succeededCount = 0;
  let runningCount = 0;
  for (const w of batch.workers) {
    if (w.status === "succeeded") succeededCount += 1;
    else if (ACTIVE_WORKER_STATUSES.has(w.status)) runningCount += 1;
  }
  const pendingDecisionCount = batch.decisions.filter((d) => d.status === "pending").length;
  return {
    batchId: batch.batchId,
    workspaceId: batch.workspaceId,
    ...(batch.workspaceSlug ? { workspaceSlug: batch.workspaceSlug } : {}),
    ...(batch.parentSessionId ? { parentSessionId: batch.parentSessionId } : {}),
    title: batch.title,
    status: batch.status,
    workerCount: batch.workers.length,
    succeededCount,
    runningCount,
    pendingDecisionCount,
    createdAt: batch.createdAt,
    updatedAt: batch.updatedAt,
  };
}

/** 进程重启自愈：将不再由当前进程持有的活跃批次收敛为终态，防止僵尸锁。 */
export function healStaleBatchOnLoad(
  batch: OrchestrationBatchRecord,
  isLiveBatch: boolean,
): { batch: OrchestrationBatchRecord; mutated: boolean } {
  if (isLiveBatch) return { batch, mutated: false };
  let mutated = false;
  const now = new Date().toISOString();
  const nextWorkers = batch.workers.map((w) => {
    if (!ACTIVE_WORKER_STATUSES.has(w.status)) return w;
    mutated = true;
    return {
      ...w,
      status: "failed" as const,
      error: w.error || "客户端进程重启，子 Agent 编排任务已中断（可点击续跑恢复）",
      finishedAt: w.finishedAt || now,
      updatedAt: now,
    };
  });
  const nextDecisions = batch.decisions.map((d) => {
    if (d.status !== "pending") return d;
    mutated = true;
    return {
      ...d,
      status: "cancelled" as const,
      answeredAt: now,
    };
  });
  let nextStatus = batch.status;
  if (mutated || ACTIVE_BATCH_STATUSES.has(batch.status)) {
    if (nextWorkers.every((w) => w.status === "succeeded")) nextStatus = "completed";
    else if (nextWorkers.every((w) => w.status === "cancelled")) nextStatus = "cancelled";
    else nextStatus = "partial_failed";
    mutated = true;
  }
  if (!mutated) return { batch, mutated: false };
  return {
    batch: {
      ...batch,
      status: nextStatus,
      workers: nextWorkers,
      decisions: nextDecisions,
      updatedAt: now,
      finishedAt: batch.finishedAt || now,
    },
    mutated: true,
  };
}

export function saveBatchRecord(home: string, batch: OrchestrationBatchRecord): void {
  try {
    atomicWriteJson(batchFilePath(home, batch.batchId), batch);
    const existing = loadBatchIndex(home);
    const summary = summarizeBatch(batch);
    const merged = [summary, ...existing.filter((item) => item.batchId !== batch.batchId)].sort(
      (a, b) => b.updatedAt.localeCompare(a.updatedAt),
    );
    const kept = merged.slice(0, MAX_STORED_BATCHES);
    const evicted = merged.slice(MAX_STORED_BATCHES);
    atomicWriteJson(indexFilePath(home), { version: 1, items: kept });
    for (const stale of evicted) {
      const target = batchFilePath(home, stale.batchId);
      if (fs.existsSync(target)) {
        try {
          fs.unlinkSync(target);
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // persistence error must not crash live orchestration
  }
}

export function loadBatchIndex(home: string): OrchestrationBatchSummary[] {
  const file = indexFilePath(home);
  if (!fs.existsSync(file)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as {
      items?: OrchestrationBatchSummary[];
    };
    return Array.isArray(parsed.items) ? parsed.items : [];
  } catch {
    return [];
  }
}

export function loadBatchRecord(home: string, batchId: string): OrchestrationBatchRecord | null {
  const file = batchFilePath(home, batchId);
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as OrchestrationBatchRecord;
    if (!parsed || typeof parsed.batchId !== "string" || !Array.isArray(parsed.workers)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function loadAllDiskBatches(home: string): OrchestrationBatchRecord[] {
  const dir = batchesDir(home);
  if (!fs.existsSync(dir)) return [];
  const out: OrchestrationBatchRecord[] = [];
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const loaded = loadBatchRecord(home, name.replace(/\.json$/, ""));
      if (loaded) out.push(loaded);
    }
  } catch {
    return [];
  }
  return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
