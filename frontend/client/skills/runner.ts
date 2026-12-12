import { randomUUID } from "node:crypto";
import path from "node:path";
import type { ChatActionProposal, ChatAgentStep } from "../runtime/index.ts";
import { branchReviewSkillHandler } from "./builtin/branch-review/skill.ts";
import { codeSearchSkillHandler } from "./builtin/code-search/skill.ts";
import { pushPlanSkillHandler } from "./builtin/push-plan/skill.ts";
import { repoSummarySkillHandler } from "./builtin/repo-summary/skill.ts";
import { stagingReviewSkillHandler } from "./builtin/staging-review/skill.ts";
import { listSkillSummaries, loadSkillRegistry } from "./registry.ts";
import type {
  LoadedSkillDocument,
  RegisteredSkillHandler,
  SkillChatInvocation,
  SkillChatOutcome,
  SkillJobRecord,
  SkillPublicSummary,
} from "./types.ts";

const BUILTIN_HANDLERS = new Map<string, RegisteredSkillHandler>([
  [stagingReviewSkillHandler.id, stagingReviewSkillHandler],
  [branchReviewSkillHandler.id, branchReviewSkillHandler],
  [codeSearchSkillHandler.id, codeSearchSkillHandler],
  [repoSummarySkillHandler.id, repoSummarySkillHandler],
  [pushPlanSkillHandler.id, pushPlanSkillHandler],
]);

const MAX_JOBS = 100;
const skillJobs = new Map<string, SkillJobRecord>();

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

/**
 * Single source of truth for skills currently executable by this client process:
 * - all `inline` skills (prompt-only, no code handler needed)
 * - only `isolated` skills whose handler is actually registered in this process
 * Prevents split-brain between disk SKILL.md discovery and in-memory `run_skill` execution.
 */
export function listActiveSkillSummaries(home?: string): SkillPublicSummary[] {
  return listSkillSummaries(home ? userSkillsDirectory(home) : undefined).filter(
    (skill) => skill.mode === "inline" || BUILTIN_HANDLERS.has(skill.id),
  );
}

export function listRunnableIsolatedSkillIds(home?: string): string[] {
  return listActiveSkillSummaries(home)
    .filter((skill) => skill.mode === "isolated")
    .map((skill) => skill.id);
}

export function getSkillJob(jobId: string): SkillJobRecord | null {
  return skillJobs.get(jobId) ?? null;
}

function storeSkillJob(record: SkillJobRecord) {
  if (skillJobs.size >= MAX_JOBS && !skillJobs.has(record.id)) {
    const oldest = skillJobs.keys().next().value;
    if (oldest) skillJobs.delete(oldest);
  }
  skillJobs.set(record.id, record);
}

/**
 * Executes a registered isolated Skill from Chat.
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
  const handler = getSkillHandler(options.skillId);
  if (!handler) {
    throw new Error(`Skill「${doc.manifest.name}」为纯内联指导类型，不支持独立子执行`);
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
  storeSkillJob(job);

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
    try {
      const outcome = await handler.executeFromChat(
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
      await options.onFinished?.(job);
      return outcome;
    } catch (failure) {
      job.error = failure instanceof Error ? failure.message : "Skill 执行失败";
      job.state = effectiveSignal?.aborted ? "cancelled" : "failed";
      job.finishedAt = new Date().toISOString();
      await options.onFinished?.(job);
      throw failure;
    }
  })();

  return { job, doc, promise };
}
