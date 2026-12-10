import fs from "node:fs";
import path from "node:path";
import {
  MAX_DURATION_MS,
  MAX_TOOL_ROUNDS,
  openTrace,
  reviewCloneDirectory,
  runAgentLoop,
  runGit,
  type AgentLoopStepEvent,
  type AgentTool,
  type AiSettings,
  type ChatAgentStep,
  type CommitDetail,
  type CommitFile,
  type LoopBudget,
} from "../../../runtime/index.ts";
import { getBuiltinSkillDocument } from "../../registry.ts";
import { createReviewTools } from "../../shared-tools/review-tools.ts";
import { fetchAllSkillPages, resolveTargetRelease } from "../../shared-tools/target-resolver.ts";
import type {
  LoadedSkillDocument,
  RegisteredSkillHandler,
  SkillChatInvocation,
} from "../../types.ts";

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

export function findingResult(findings: Array<{ severity: string }>): "PASS" | "WARN" | "BLOCKED" {
  if (findings.some((item) => item.severity === "high")) return "BLOCKED";
  if (findings.length) return "WARN";
  return "PASS";
}

export function stricterResult(current: string, next: string) {
  return (RANK[next] ?? 0) > (RANK[current] ?? 0) ? next : current;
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
    ) {
      continue;
    }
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

export function remoteBranchNames(snapshot: {
  results?: Array<{ repositoryId?: string; remoteRefs?: Array<{ name?: string }> }>;
}) {
  const names = new Map<string, string[]>();
  for (const repo of snapshot.results || []) {
    names.set(
      String(repo.repositoryId || ""),
      (repo.remoteRefs || []).map((ref) => String(ref.name || "")).filter(Boolean),
    );
  }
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
  systemPrompt?: string;
  onStep?: (event: AgentLoopStepEvent) => void;
  signal?: AbortSignal;
}): Promise<
  BranchReviewResult & {
    status: BranchReviewStatus;
    error?: string;
    tokensUsed: number;
    trace: { steps: number; tools: string[]; durationMs: number; model: string };
  }
> {
  const systemPrompt = options.systemPrompt || getBuiltinSkillDocument("branch-review").prompt;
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
        system: systemPrompt,
        user: repositoryPrompt(options.input, repository),
        tools: options.tools,
        budget,
        trace: trace.write,
        onStep: options.onStep,
        signal: options.signal,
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
    tokensUsed: budget.tokens,
    ...(error ? { error: error.slice(0, 500) } : {}),
    trace: {
      steps: trace.steps(),
      tools: trace.tools(),
      durationMs: Date.now() - started,
      model: options.settings.model,
    },
  };
}

async function gitQuiet(cwd: string, args: string[]) {
  return runGit(cwd, [
    "-c",
    "core.hooksPath=" + (process.platform === "win32" ? "NUL" : "/dev/null"),
    ...args,
  ]);
}

type SnapshotRepo = {
  repositoryId?: string;
  alias?: string;
  remoteRefs?: Array<{ name?: string }>;
  branches?: Array<{
    name?: string;
    unresolved?: string;
    commitDetails?: CommitDetail[];
    changedFiles?: CommitFile[];
    changedFilesTruncated?: boolean;
    requirements?: Array<{ key?: string; title?: string }>;
  }>;
  nonVersionEntries?: Array<{
    name?: string;
    sha?: string;
    reason?: string;
    commitDetails?: CommitDetail[];
  }>;
};

type RequirementDto = { id: string; key: string; title: string; content_md?: string };

const SEVERITY_LABEL: Record<string, string> = {
  high: "高风险",
  medium: "中风险",
  low: "低风险",
};

const KIND_LABEL: Record<string, string> = {
  mismatch: "提交与需求不匹配",
  incomplete: "需求覆盖不完整",
  contamination: "分支串需求污染",
  risk: "配置/SQL/公共风险",
};

export const branchReviewSkillHandler: RegisteredSkillHandler = {
  id: "branch-review",
  async executeFromChat(ctx: SkillChatInvocation, doc: LoadedSkillDocument) {
    const { release, candidates } = await resolveTargetRelease(ctx);
    if (!release) {
      const list = candidates.length
        ? candidates
            .slice(0, 8)
            .map((item) => `- **${item.name}**（${item.release_date || "待定"}）`)
            .join("\n")
        : "当前暂无未归档的发布版本。";
      return {
        markdown: `请指定需要做分支代码审查的版本（可输入 \`@\` 选择版本）。当前活跃版本：\n\n${list}`,
        proposals: [],
      };
    }

    if (!ctx.ensureReleaseAudit) {
      throw new Error("当前运行环境未注入本机快照构建器");
    }

    const prepStep: ChatAgentStep = {
      id: "skill-branch-review-prep",
      kind: "tool",
      title: `准备版本 ${release.name} 本机审查快照`,
      subtitle: "Skill · branch-review",
      tool_name: "branch-review",
      duration_ms: 0,
      status: "running",
      summary: "检查并拉取版本内各仓库远端提交快照…",
      detail: "",
    };
    const t0 = Date.now();
    ctx.emitStep.start(prepStep);
    const audit = await ctx.ensureReleaseAudit(release.id);
    ctx.emitStep.done({
      ...prepStep,
      duration_ms: Math.max(1, Date.now() - t0),
      status: "completed",
      summary: audit.reused
        ? `复用最新快照（${audit.runId.slice(0, 8)}）`
        : `已新建本机快照（${audit.result}）`,
      detail: audit.summary || "",
    });

    const root = path.join(ctx.home, "reviews", release.id, audit.runId);
    const snapshot = JSON.parse(fs.readFileSync(path.join(root, "snapshot.json"), "utf8")) as {
      version?: { name?: string };
      production?: string;
      staging?: string;
      results?: SnapshotRepo[];
      input?: { mounts?: Array<{ canonical_path?: string }> };
    };
    const reqs = await fetchAllSkillPages<RequirementDto>(ctx.apiOrigin, "/api/requirements");
    const reqByKey = new Map(reqs.map((item) => [item.key, item]));

    const allowed = new Set<string>();
    const repositories: BranchReviewInput["repositories"] = (snapshot.results || []).map((repo) => {
      const branches = (repo.branches || []).map((branch) => {
        const commits = branch.commitDetails || [];
        for (const c of commits) {
          if (c.sha) allowed.add(c.sha);
          if (c.shortSha) allowed.add(c.shortSha);
        }
        return {
          name: String(branch.name || ""),
          commits,
          ...(branch.unresolved ? { unresolved: branch.unresolved } : {}),
          ...(branch.changedFiles ? { changedFiles: branch.changedFiles } : {}),
          ...(branch.changedFilesTruncated ? { changedFilesTruncated: true } : {}),
          requirements: (branch.requirements || []).map((r) => {
            const key = String(r.key || "");
            const full = reqByKey.get(key);
            return {
              key,
              title: String(r.title || full?.title || ""),
              contentExcerpt: (full?.content_md || "").trim().slice(0, 800),
            };
          }),
        };
      });
      const nonVersionEntries = (repo.nonVersionEntries || []).map((entry) => {
        const commits = entry.commitDetails || [];
        if (entry.sha) allowed.add(entry.sha);
        for (const c of commits) {
          if (c.sha) allowed.add(c.sha);
          if (c.shortSha) allowed.add(c.shortSha);
        }
        return {
          ...(entry.name ? { name: entry.name } : {}),
          sha: String(entry.sha || ""),
          reason: String(entry.reason || ""),
          commits,
        };
      });
      return {
        id: String(repo.repositoryId || ""),
        alias: String(repo.alias || repo.repositoryId || ""),
        branches,
        nonVersionEntries,
      };
    });

    const names = remoteBranchNames(snapshot);
    const tools = createReviewTools({
      git: gitQuiet,
      cloneDir: (repositoryId) => {
        if (!names.has(repositoryId)) throw new Error("repository 不在本次审查中");
        return reviewCloneDirectory(root, repositoryId);
      },
      branches: (repositoryId) => names.get(repositoryId) || [],
      ranges: (repositoryId) => {
        const repo = (snapshot.results || []).find((item) => item.repositoryId === repositoryId);
        if (!repo) return undefined;
        return {
          production: String(snapshot.production || ""),
          staging: String(snapshot.staging || ""),
          branches: (repo.branches || []).map((b) => String(b.name || "")).filter(Boolean),
        };
      },
      aliases: Object.fromEntries(
        (snapshot.results || [])
          .filter((item) => item.alias && item.alias !== item.repositoryId)
          .map((item) => [String(item.alias), String(item.repositoryId || "")]),
      ),
      noteSha: (sha) => {
        allowed.add(sha);
        if (sha.length >= 7) allowed.add(sha.slice(0, 7));
      },
    });

    let stepSeq = 0;
    const pendingTools = new Map<string, ChatAgentStep>();
    const result = await runBranchReview({
      settings: ctx.settings,
      input: {
        versionName: snapshot.version?.name || release.name,
        production: String(snapshot.production || "production"),
        staging: String(snapshot.staging || "staging"),
        repositories,
      },
      tools,
      allowed,
      traceFile: path.join(root, "branch-review-trace.jsonl"),
      secretPaths: [
        ctx.home,
        root,
        ...(snapshot.input?.mounts || []).map((m) => String(m.canonical_path || "")),
      ],
      systemPrompt: doc.prompt,
      signal: ctx.signal,
      onStep: (event) => {
        if (event.kind === "tool_start") {
          stepSeq += 1;
          const step: ChatAgentStep = {
            id: `skill-br-step-${stepSeq}`,
            kind: "tool",
            title: `分支审查工具：${event.name}`,
            subtitle: "Skill · branch-review",
            tool_name: event.name,
            duration_ms: 0,
            status: "running",
            summary: JSON.stringify(event.args),
            detail: "",
          };
          pendingTools.set(`${event.name}:${JSON.stringify(event.args)}`, step);
          ctx.emitStep.start(step);
        } else if (event.kind === "tool_done") {
          const key = `${event.name}:${JSON.stringify(event.args)}`;
          const prev = pendingTools.get(key);
          if (prev) {
            ctx.emitStep.done({
              ...prev,
              duration_ms: event.durationMs,
              status: event.error ? "error" : "completed",
              summary: event.error || event.summary,
              detail: JSON.stringify({ args: event.args, result: event.result }, null, 2).slice(
                0,
                3000,
              ),
            });
            pendingTools.delete(key);
          }
        }
      },
    });

    const verdict = findingResult(result.findings);
    const lines = [
      `### 版本 **${release.name}** 分支代码审查结论：\`${verdict}\``,
      "",
      result.summary ? result.summary : "已完成版本内各仓库分支与需求一致性核对。",
      "",
    ];

    if (result.findings.length > 0) {
      lines.push(
        "| 风险等级 | 仓库 | 分支 | 问题类型 | 说明 | 证据 SHA |",
        "| :--- | :--- | :--- | :--- | :--- | :--- |",
      );
      for (const f of result.findings) {
        const shas = f.evidence.shas.map((s) => `\`${s.slice(0, 7)}\``).join(" ");
        const fileNote = f.evidence.files?.length
          ? `（涉及 ${f.evidence.files.slice(0, 3).join("、")}）`
          : "";
        lines.push(
          `| ${SEVERITY_LABEL[f.severity] || f.severity} | \`${f.repository}\` | \`${f.branch}\` | ${KIND_LABEL[f.kind] || f.kind} | ${f.message.replaceAll("|", "\\|")}${fileNote} | ${shas} |`,
        );
      }
    } else {
      lines.push("未发现不匹配、漏覆盖、串需求污染或高危配置/SQL 风险。");
    }

    if (result.error) {
      lines.push("", `> 注意：审查过程中存在部分告警：${result.error}`);
    }
    lines.push("", `[查看版本详情 ${release.name}](/versions/${release.id})`);

    return {
      markdown: lines.join("\n"),
      proposals: [],
      usageTokens: result.tokensUsed,
      data: result,
    };
  },
};

export {
  acceptScriptChanges,
  isScriptCandidatePath,
  scriptChangesText,
  splitScriptChangesOutput,
  stagingCoverage,
  stagingCoverageText,
  type ScriptChanges,
  type StagingCoverage,
} from "../../../runtime/index.ts";
