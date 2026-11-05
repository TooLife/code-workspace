import type { CommitDetail, CommitFile } from "../reviews/commit-details.ts";
import {
  MAX_DURATION_MS,
  MAX_TOOL_ROUNDS,
  runAgentLoop,
  type AgentTool,
  type LoopBudget,
} from "./loop.ts";
import { openTrace } from "./trace.ts";
import type { AiSettings } from "./push-plan.ts";

export type BranchReviewInput = {
  versionName: string;
  production: string;
  staging: string;
  repositories: Array<{
    id: string;
    alias: string;
    branches: Array<{
      name: string;
      commits: CommitDetail[];
      unresolved?: string;
      /** 相对 production 的净改动文件，三点 diff，不含 diff 正文。 */
      changedFiles?: CommitFile[];
      changedFilesTruncated?: boolean;
      requirements: Array<{ key: string; title: string; contentExcerpt: string }>;
    }>;
    nonVersionEntries: Array<{
      name?: string;
      sha: string;
      reason: string;
      commits: CommitDetail[];
    }>;
  }>;
};

export type BranchReviewFinding = {
  repository: string;
  branch: string;
  kind: "mismatch" | "incomplete" | "contamination" | "risk";
  severity: "high" | "medium" | "low";
  message: string;
  evidence: { shas: string[]; files?: string[] };
};

export type BranchReviewResult = {
  findings: BranchReviewFinding[];
  summary: string;
  model: string;
  finishedAt: string;
  rounds: number;
};

export type BranchReviewStatus = "complete" | "incomplete" | "failed";

/** 需求正文摘要上限，与推送计划单条正文上限一致。 */
const MAX_EXCERPT = 6000;
const KINDS = new Set(["mismatch", "incomplete", "contamination", "risk"]);
const SEVERITIES = new Set(["high", "medium", "low"]);
const RANK: Record<string, number> = {
  PASS: 0,
  WARN: 1,
  BLOCKED: 2,
  CONFLICT: 2,
  ERROR: 2,
  STALE: 3,
};

const SYSTEM_PROMPT = [
  "你是版本分支审查助手。思考与说明使用简体中文；message、summary 用中文，分支名、路径、提交号保持原文。",
  "用户给出需求标题、正文摘要、提交标题，以及该分支相对 production 的改动文件清单 changedFiles。",
  "请只输出一个 JSON 对象，不要输出解释、不要使用 markdown 代码块，字段如下：",
  '{"findings":[{"repository":string,"branch":string,"kind":"mismatch"|"incomplete"|"contamination"|"risk","severity":"high"|"medium"|"low","message":string,"evidence":{"shas":string[],"files"?:string[]}}],"summary":string}',
  "- mismatch：提交不像属于登记的需求。",
  "- incomplete：需求描述的改动，从提交清单和 changedFiles 看没有覆盖。",
  "- contamination：分支里混入明显不属于该需求的提交。",
  "- risk：changedFiles 触及配置、SQL、公共模块或接口契约。",
  "evidence.shas 必须引用输入里出现过的 sha。输出的 repository 用别名。",
  "changedFiles 已是该分支相对 production 的净改动，按它判断文件范围，不要按提交逐个重列。",
  "分支带 unresolved 表示远端不存在，按 incomplete 输出。",
  "没有问题时 findings 为空数组。严禁编造需求正文、提交和文件路径里没有出现的问题。不确定就不要输出该条。",
].join("\n");

export function findingResult(findings: Array<{ severity: string }>): "PASS" | "WARN" | "BLOCKED" {
  if (findings.some((item) => item.severity === "high")) return "BLOCKED";
  if (findings.length) return "WARN";
  return "PASS";
}

export function stricterResult(current: string, next: string) {
  return (RANK[next] ?? 0) > (RANK[current] ?? 0) ? next : current;
}

export function knownShas(input: BranchReviewInput) {
  const shas = new Set<string>();
  for (const repository of input.repositories) {
    for (const branch of repository.branches)
      for (const commit of branch.commits) {
        shas.add(commit.sha);
        shas.add(commit.shortSha);
      }
    for (const entry of repository.nonVersionEntries) {
      shas.add(entry.sha);
      for (const commit of entry.commits) {
        shas.add(commit.sha);
        shas.add(commit.shortSha);
      }
    }
  }
  return shas;
}

export function acceptFindings(value: unknown, allowed: Set<string>): BranchReviewFinding[] {
  const record = (value ?? {}) as { findings?: unknown };
  if (!Array.isArray(record.findings)) return [];
  const findings: BranchReviewFinding[] = [];
  for (const item of record.findings) {
    const row = item as Partial<BranchReviewFinding> & {
      evidence?: { shas?: unknown; files?: unknown };
    };
    const shas = Array.isArray(row.evidence?.shas) ? row.evidence.shas.map(String) : [];
    if (
      typeof row.repository !== "string" ||
      typeof row.branch !== "string" ||
      !KINDS.has(String(row.kind)) ||
      !SEVERITIES.has(String(row.severity)) ||
      typeof row.message !== "string" ||
      !shas.length ||
      shas.some((sha) => !allowed.has(sha))
    )
      continue;
    const files = Array.isArray(row.evidence?.files)
      ? row.evidence.files
          .map(String)
          .filter((file) => file && !file.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(file))
      : undefined;
    findings.push({
      repository: row.repository,
      branch: row.branch,
      kind: row.kind as BranchReviewFinding["kind"],
      severity: row.severity as BranchReviewFinding["severity"],
      message: row.message.slice(0, 500),
      evidence: files?.length ? { shas, files } : { shas },
    });
  }
  return findings;
}

export function parseBranchReview(content: string, allowed: Set<string>) {
  const start = content.indexOf("{");
  const end = content.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("模型返回内容不是 JSON，请重试或更换模型");
  let value: unknown;
  try {
    value = JSON.parse(content.slice(start, end + 1));
  } catch {
    throw new Error("模型返回内容不是合法 JSON，请重试或更换模型");
  }
  const summary =
    typeof (value as { summary?: unknown }).summary === "string"
      ? (value as { summary: string }).summary.trim()
      : "";
  return { findings: acceptFindings(value, allowed), summary };
}

const STOP_TEXT: Record<string, string> = {
  rounds: "已达调用上限（" + MAX_TOOL_ROUNDS + " 轮）",
  tokens: "已达 token 上限",
  timeout: "AI 审查超时",
};

type SnapshotRequirement = { id?: string; key?: string; title?: string };
type SnapshotBranch = {
  name?: string;
  requirementIds?: string[];
  commitDetails?: CommitDetail[];
  unresolved?: string;
};
type SnapshotEntry = {
  name?: string;
  sha?: string;
  reason?: string;
  commitDetails?: CommitDetail[];
};
type SnapshotRepo = {
  repositoryId?: string;
  alias?: string;
  remoteRefs?: Array<{ name?: string }>;
  branches?: SnapshotBranch[];
  nonVersionEntries?: SnapshotEntry[];
};

export function reviewInputFromSnapshot(
  snapshot: {
    version?: { name?: string };
    production?: string;
    staging?: string;
    input?: { requirements?: SnapshotRequirement[] };
    results?: SnapshotRepo[];
  },
  excerpts: Array<{ key: string; title: string; contentExcerpt: string }>,
): BranchReviewInput {
  const byKey = new Map(excerpts.map((item) => [item.key, item]));
  const byId = new Map(
    (snapshot.input?.requirements || []).map((item) => [String(item.id || ""), item]),
  );
  return {
    versionName: String(snapshot.version?.name || ""),
    production: String(snapshot.production || ""),
    staging: String(snapshot.staging || ""),
    repositories: (snapshot.results || []).map((repo) => ({
      id: String(repo.repositoryId || ""),
      alias: String(repo.alias || ""),
      branches: (repo.branches || []).map((branch) => ({
        name: String(branch.name || ""),
        commits: branch.commitDetails || [],
        ...(branch.unresolved ? { unresolved: String(branch.unresolved) } : {}),
        requirements: (branch.requirementIds || []).flatMap((id) => {
          const requirement = byId.get(id);
          if (!requirement?.key) return [];
          const excerpt = byKey.get(requirement.key);
          return [
            {
              key: requirement.key,
              title: excerpt?.title || requirement.title || "",
              contentExcerpt: (excerpt?.contentExcerpt || "").slice(0, MAX_EXCERPT),
            },
          ];
        }),
      })),
      nonVersionEntries: (repo.nonVersionEntries || []).map((entry) => ({
        ...(entry.name ? { name: String(entry.name) } : {}),
        sha: String(entry.sha || ""),
        reason: String(entry.reason || ""),
        commits: entry.commitDetails || [],
      })),
    })),
  };
}

export function remoteBranchNames(snapshot: { results?: SnapshotRepo[] }) {
  const names = new Map<string, string[]>();
  for (const repo of snapshot.results || [])
    names.set(
      String(repo.repositoryId || ""),
      (repo.remoteRefs || []).map((ref) => String(ref.name || "")).filter(Boolean),
    );
  return names;
}

function commitForPrompt(commit: CommitDetail, keepFiles: boolean) {
  return {
    sha: commit.sha,
    shortSha: commit.shortSha,
    subject: commit.subject,
    author: commit.author,
    ...(keepFiles
      ? { files: commit.files, ...(commit.filesTruncated ? { filesTruncated: true } : {}) }
      : {}),
  };
}

export function repositoryPrompt(
  input: BranchReviewInput,
  repository: BranchReviewInput["repositories"][number],
) {
  return JSON.stringify({
    versionName: input.versionName,
    production: input.production,
    staging: input.staging,
    repository: {
      id: repository.id,
      alias: repository.alias,
      branches: repository.branches.map((branch) => ({
        name: branch.name,
        ...(branch.unresolved ? { unresolved: branch.unresolved } : {}),
        commits: branch.commits.map((commit) => commitForPrompt(commit, !branch.changedFiles)),
        ...(branch.changedFiles ? { changedFiles: branch.changedFiles } : {}),
        ...(branch.changedFilesTruncated ? { changedFilesTruncated: true } : {}),
        requirements: branch.requirements,
      })),
      nonVersionEntries: repository.nonVersionEntries.map((entry) => ({
        ...(entry.name ? { name: entry.name } : {}),
        sha: entry.sha,
        reason: entry.reason,
        commits: entry.commits.map((commit) => commitForPrompt(commit, true)),
      })),
    },
  });
}

export async function runBranchReview(options: {
  settings: AiSettings;
  input: BranchReviewInput;
  tools: AgentTool[];
  allowed: Set<string>;
  traceFile: string;
  secretPaths: string[];
}): Promise<
  BranchReviewResult & {
    status: BranchReviewStatus;
    error?: string;
    trace: { steps: number; tools: string[]; durationMs: number; model: string };
  }
> {
  const started = Date.now();
  const trace = openTrace(options.traceFile, options.secretPaths);
  const budget: LoopBudget = { tokens: 0, deadline: started + MAX_DURATION_MS, toolRounds: 0 };
  const findings: BranchReviewFinding[] = [];
  const summaries: string[] = [];
  let status: BranchReviewStatus = "complete";
  let error = "";
  for (const repository of options.input.repositories) {
    let outcome: { content: string; stop?: string };
    try {
      outcome = await runAgentLoop({
        settings: options.settings,
        system: SYSTEM_PROMPT,
        user: repositoryPrompt(options.input, repository),
        tools: options.tools,
        budget,
        trace: trace.write,
      });
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : "AI 审查失败";
      status = "incomplete";
      error = repository.alias + "：" + message;
      trace.write({ type: "error", message: message.slice(0, 200) });
      if (message.includes("模型网关") || message.includes("请先配置")) break;
      continue;
    }
    if (outcome.stop) {
      status = "incomplete";
      error = STOP_TEXT[outcome.stop] || "AI 审查未完成";
      break;
    }
    try {
      const parsed = parseBranchReview(outcome.content, options.allowed);
      findings.push(...parsed.findings);
      if (parsed.summary) summaries.push(repository.alias + "：" + parsed.summary);
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : "AI 审查失败";
      const preview = outcome.content.trim().slice(0, 200);
      status = "incomplete";
      error = repository.alias + "：" + message + (preview ? "：" + preview : "");
      trace.write({ type: "error", message: error.slice(0, 200) });
    }
  }
  const limited = error.includes("上限") || error.includes("超时");
  if (error && !findings.length && !limited) status = "failed";
  if (!options.input.repositories.length) status = "complete";
  return {
    findings,
    summary: summaries.join("\n"),
    model: options.settings.model,
    finishedAt: new Date().toISOString(),
    rounds: budget.toolRounds,
    status,
    ...(error ? { error: error.slice(0, 500) } : {}),
    trace: {
      steps: trace.steps(),
      tools: trace.tools(),
      durationMs: Date.now() - started,
      model: options.settings.model,
    },
  };
}

export {
  stagingCoverage,
  stagingCoverageText,
  type StagingCoverage,
} from "../reviews/staging-coverage.ts";

export {
  acceptScriptChanges,
  isScriptCandidatePath,
  scriptChangesText,
  splitScriptChangesOutput,
  type ScriptChanges,
} from "../reviews/script-changes.ts";
