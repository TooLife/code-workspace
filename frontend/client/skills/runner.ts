import { randomUUID } from "node:crypto";
import path from "node:path";
import type { ChatActionProposal, ChatAgentStep } from "../runtime/index.ts";
import { readState } from "../state.ts";
import { checkSkillHandler } from "./builtin/check/skill.ts";
import { codeSearchSkillHandler } from "./builtin/code-search/skill.ts";
import { conflictCheckSkillHandler } from "./builtin/conflict-check/skill.ts";
import { huntSkillHandler } from "./builtin/hunt/skill.ts";
import { impactAnalysisSkillHandler } from "./builtin/impact-analysis/skill.ts";
import { repoSummarySkillHandler } from "./builtin/repo-summary/skill.ts";
import { requirementDraftSkillHandler } from "./builtin/requirement-draft/skill.ts";
import { stagingReviewSkillHandler } from "./builtin/staging-review/skill.ts";
import { thinkSkillHandler } from "./builtin/think/skill.ts";
import {
  declarativeIsolatedSkillHandler,
  isDeclarativeIsolatedSkill,
} from "./declarative-runner.ts";
import { loadSkillRegistry } from "./registry.ts";
import type {
  LoadedSkillDocument,
  RegisteredSkillHandler,
  SkillChatInvocation,
  SkillChatOutcome,
  SkillJobRecord,
  SkillPublicSummary,
} from "./types.ts";

const BUILTIN_HANDLERS = new Map<string, RegisteredSkillHandler>([
  [checkSkillHandler.id, checkSkillHandler],
  [stagingReviewSkillHandler.id, stagingReviewSkillHandler],
  [codeSearchSkillHandler.id, codeSearchSkillHandler],
  [huntSkillHandler.id, huntSkillHandler],
  [repoSummarySkillHandler.id, repoSummarySkillHandler],
  [impactAnalysisSkillHandler.id, impactAnalysisSkillHandler],
  [conflictCheckSkillHandler.id, conflictCheckSkillHandler],
  [requirementDraftSkillHandler.id, requirementDraftSkillHandler],
  [thinkSkillHandler.id, thinkSkillHandler],
]);

const MAX_JOBS = 100;
const skillJobs = new Map<string, SkillJobRecord>();
const skillJobHomes = new Map<string, string>();

export function userSkillsDirectory(home: string): string {
  return path.join(home, "skills");
}

export function getSkillDocument(id: string, home?: string): LoadedSkillDocument | null {
  const registry = loadSkillRegistry(home ? userSkillsDirectory(home) : undefined);
  return registry.get(id) ?? null;
}

export function getSkillHandler(id: string): RegisteredSkillHandler | null {
  return BUILTIN_HANDLERS.get(id) ?? null;
}

export function hasBuiltinSkillHandler(id: string): boolean {
  return BUILTIN_HANDLERS.has(id);
}

/**
 * Single source of truth for whether an `isolated` Skill can actually execute in this process:
 * either it has a registered builtin TS handler, OR it is a valid declarative isolated Skill
 * (explicitly `runner: declarative` or declaring non-empty supported allowlisted tools).
 */
export function isSkillRunnableIsolated(doc: LoadedSkillDocument): boolean {
  if (doc.manifest.mode !== "isolated") return false;
  if (BUILTIN_HANDLERS.has(doc.manifest.id)) return true;
  return isDeclarativeIsolatedSkill(doc, false);
}

export function isSkillDisabled(id: string, home?: string): boolean {
  if (!home) return false;
  const disabled = readState(home).disabledSkills ?? [];
  return disabled.includes(id);
}

/**
 * Single source of truth for skills currently executable by this client process:
 * - all `inline` skills (prompt-only, no code handler needed)
 * - `isolated` skills that have a registered builtin handler OR valid declarative tool config
 * - excludes skills explicitly disabled by the user in Settings
 * Prevents split-brain between disk SKILL.md discovery and in-memory `run_skill` execution.
 */
export function listActiveSkillSummaries(home?: string): SkillPublicSummary[] {
  const registry = loadSkillRegistry(home ? userSkillsDirectory(home) : undefined);
  const disabledSet = new Set(home ? (readState(home).disabledSkills ?? []) : []);
  return [...registry.values()]
    .filter(
      (doc) =>
        !disabledSet.has(doc.manifest.id) &&
        (doc.manifest.mode === "inline" || isSkillRunnableIsolated(doc)),
    )
    .map((doc) => ({
      ...doc.manifest,
      ...(doc.manifest.mode === "isolated" && !BUILTIN_HANDLERS.has(doc.manifest.id)
        ? { runner: "declarative" as const }
        : {}),
      source: doc.source,
      promptTokens: doc.promptTokens,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

export function listRunnableIsolatedSkillIds(home?: string): string[] {
  return listActiveSkillSummaries(home)
    .filter((skill) => skill.mode === "isolated")
    .map((skill) => skill.id);
}

export function getSkillJob(jobId: string): SkillJobRecord | null {
  return skillJobs.get(jobId) ?? null;
}

export function listActiveSkillJobs(home?: string): SkillJobRecord[] {
  const active: SkillJobRecord[] = [];
  for (const job of skillJobs.values()) {
    if (job.state !== "queued" && job.state !== "running") continue;
    if (home && skillJobHomes.get(job.id) && skillJobHomes.get(job.id) !== home) continue;
    active.push(job);
  }
  return active;
}

function storeSkillJob(record: SkillJobRecord, home?: string) {
  if (skillJobs.size >= MAX_JOBS && !skillJobs.has(record.id)) {
    const oldest = skillJobs.keys().next().value;
    if (oldest) {
      skillJobs.delete(oldest);
      skillJobHomes.delete(oldest);
    }
  }
  skillJobs.set(record.id, record);
  if (home) skillJobHomes.set(record.id, home);
}

/**
 * Executes a registered builtin OR declarative isolated Skill from Chat.
 * When `doc.manifest.longRunning` is true, execution detaches from the HTTP SSE abort signal
 * into a tracked background Job so switching pages or refreshing does not lose work, while
 * still streaming live step/proposal events to any active listener.
 */
export function startSkillChatJob(options: {
  skillId: string;
  sessionId?: string;
  invocation: Omit<SkillChatInvocation, "emitStep" | "emitProposal" | "onTextDelta" | "signal">;
  signal?: AbortSignal;
  onStepStart?: (step: ChatAgentStep) => void;
  onStepUpdate?: (step: ChatAgentStep) => void;
  onStepDone?: (step: ChatAgentStep) => void;
  onProposal?: (proposal: ChatActionProposal) => void;
  onTextDelta?: (delta: string) => void;
  onFinished?: (job: SkillJobRecord) => Promise<void> | void;
}): {
  job: SkillJobRecord;
  doc: LoadedSkillDocument;
  promise: Promise<SkillChatOutcome>;
} {
  const doc = getSkillDocument(options.skillId, options.invocation.home);
  if (!doc) throw new Error(`未知 Skill：${options.skillId}`);
  const builtinHandler = getSkillHandler(options.skillId);
  const handler =
    builtinHandler ||
    (isDeclarativeIsolatedSkill(doc, false) ? declarativeIsolatedSkillHandler : null);
  if (!handler) {
    throw new Error(
      `Skill「${doc.manifest.name}」为纯内联指导类型或缺少声明式工具配置，不支持独立子执行`,
    );
  }

  const job: SkillJobRecord = {
    id: randomUUID(),
    skillId: doc.manifest.id,
    sessionId: options.sessionId,
    state: "queued",
    steps: [],
    markdown: "",
    proposals: [],
    usageTokens: 0,
    error: "",
    startedAt: new Date().toISOString(),
  };
  storeSkillJob(job, options.invocation.home);

  const upsertStep = (step: ChatAgentStep) => {
    const idx = job.steps.findIndex((item) => item.id === step.id);
    if (idx >= 0) job.steps[idx] = step;
    else job.steps.push(step);
  };

  const emitStep = {
    start: (step: ChatAgentStep) => {
      upsertStep(step);
      options.onStepStart?.(step);
    },
    update: (step: ChatAgentStep) => {
      upsertStep(step);
      options.onStepUpdate?.(step);
    },
    done: (step: ChatAgentStep) => {
      upsertStep(step);
      options.onStepDone?.(step);
    },
  };

  const emitProposal = (proposal: ChatActionProposal) => {
    job.proposals.push(proposal);
    options.onProposal?.(proposal);
  };

  const effectiveSignal = doc.manifest.longRunning ? undefined : options.signal;

  const promise = (async () => {
    job.state = "running";
    let outcome: SkillChatOutcome;
    try {
      outcome = await handler.executeFromChat(
        {
          ...options.invocation,
          signal: effectiveSignal,
          emitStep,
          emitProposal,
          onTextDelta: options.onTextDelta,
        },
        doc,
      );
      job.markdown = outcome.markdown;
      job.usageTokens = outcome.usageTokens ?? 0;
      job.state = "succeeded";
      job.finishedAt = new Date().toISOString();
    } catch (failure) {
      job.error = failure instanceof Error ? failure.message : "Skill 执行失败";
      job.state = effectiveSignal?.aborted ? "cancelled" : "failed";
      job.finishedAt = new Date().toISOString();
      await options.onFinished?.(job);
      throw failure;
    }
    await options.onFinished?.(job);
    return outcome;
  })();

  return { job, doc, promise };
}
