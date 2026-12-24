import { randomUUID } from "node:crypto";
import path from "node:path";
import type { ChatActionProposal, ChatAgentStep } from "../runtime/index.ts";
import { backendContext } from "../api-client.ts";
import {
  emptyState,
  isTeamModeEnabled,
  readState,
  resolveDisabledSkills,
  stateDirectory,
} from "../state.ts";
import { isTeamOnlySkill } from "./defaults.ts";
import { codeSearchSkillHandler } from "./builtin/code-search/skill.ts";
import { configUserSkillHandler } from "./builtin/config-user/skill.ts";
import { handoffSkillHandler } from "./builtin/handoff/skill.ts";
import { impactAnalysisSkillHandler } from "./builtin/impact-analysis/skill.ts";
import { repoSummarySkillHandler } from "./builtin/repo-summary/skill.ts";
import { requirementDraftSkillHandler } from "./builtin/requirement-draft/skill.ts";
import { stagingReviewSkillHandler } from "./builtin/staging-review/skill.ts";
import { teamSyncSkillHandler } from "./builtin/team-sync/skill.ts";
import { thinkSkillHandler } from "./builtin/think/skill.ts";
import { upgradeSkillHandler } from "./builtin/upgrade/skill.ts";
import { watchDeploySkillHandler } from "./builtin/watch-deploy/skill.ts";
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
  [stagingReviewSkillHandler.id, stagingReviewSkillHandler],
  [codeSearchSkillHandler.id, codeSearchSkillHandler],
  [repoSummarySkillHandler.id, repoSummarySkillHandler],
  [impactAnalysisSkillHandler.id, impactAnalysisSkillHandler],
  [requirementDraftSkillHandler.id, requirementDraftSkillHandler],
  [thinkSkillHandler.id, thinkSkillHandler],
  [upgradeSkillHandler.id, upgradeSkillHandler],
  [configUserSkillHandler.id, configUserSkillHandler],
  [teamSyncSkillHandler.id, teamSyncSkillHandler],
  [handoffSkillHandler.id, handoffSkillHandler],
  [watchDeploySkillHandler.id, watchDeploySkillHandler],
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

export function isSkillBlockedByTeamMode(id: string, home?: string): boolean {
  if (!isTeamOnlySkill(id)) return false;
  const state = home ? readState(home) : emptyState();
  return !isTeamModeEnabled(state);
}

export function isSkillDisabled(id: string, home?: string): boolean {
  const state = home ? readState(home) : emptyState();
  if (isTeamOnlySkill(id) && !isTeamModeEnabled(state)) return true;
  return resolveDisabledSkills(state).includes(id);
}

/**
 * Single source of truth for skills currently executable by this client process:
 * - all `inline` skills (prompt-only, no code handler needed)
 * - `isolated` skills that have a registered builtin handler OR valid declarative tool config
 * - excludes team-only skills when Team Collaboration mode is disabled
 * - excludes skills disabled by default or explicitly disabled by the user in Settings
 * Prevents split-brain between disk SKILL.md discovery and in-memory `run_skill` execution.
 */
export function listActiveSkillSummaries(home?: string): SkillPublicSummary[] {
  const registry = loadSkillRegistry(home ? userSkillsDirectory(home) : undefined);
  const state = home ? readState(home) : emptyState();
  const teamEnabled = isTeamModeEnabled(state);
  const disabledSet = new Set(resolveDisabledSkills(state));
  return [...registry.values()]
    .filter(
      (doc) =>
        (teamEnabled || !isTeamOnlySkill(doc.manifest.id)) &&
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
 * HTTP SSE disconnect isolation is owned by `AgentTurnManager`, so `options.signal` represents
 * explicit cancellation only (callers that omit it run detached until completion).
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
  if (isSkillBlockedByTeamMode(doc.manifest.id, options.invocation.home)) {
    throw new Error(
      `Skill「/${doc.manifest.id}」属于团队协作模式，请先前往「设置 → 团队与共享」开启团队协作模式。`,
    );
  }
  if (isSkillDisabled(doc.manifest.id, options.invocation.home)) {
    throw new Error(
      `Skill「/${doc.manifest.id}」已在设置中停用，可在「设置 → Skills 管理」重新启用。`,
    );
  }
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

  const effectiveSignal = options.signal;

  const promise = backendContext.run(
    {
      home: options.invocation.home || stateDirectory(),
      fallbackOrigin: options.invocation.apiOrigin,
    },
    async () => {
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
    },
  );

  return { job, doc, promise };
}
