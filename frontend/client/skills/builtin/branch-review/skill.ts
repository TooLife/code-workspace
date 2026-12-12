import fs from "node:fs";
import path from "node:path";
import {
  MAX_DURATION_MS,
  MAX_TOOL_ROUNDS,
  openTrace,
  parseNameStatus,
  reviewCloneDirectory,
  runAgentLoop,
  runGit,
  type AgentLoopStepEvent,
  type AgentTool,
  type AiSettings,
  type ChatAgentStep,
  type CommitDetail,
  type CommitFile,
  type FlightRecorder,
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

type RejectedFindingRecord = {
  raw: unknown;
  reason: string;
};

function inspectFindingsFilter(
  value: unknown,
  allowed: Set<string>,
): {
  accepted: BranchReviewFinding[];
  rejected: RejectedFindingRecord[];
  strippedFiles: Array<{ repository: string; branch: string; file: string }>;
} {
  const record = (value ?? {}) as { findings?: unknown };
  if (!Array.isArray(record.findings)) {
    return { accepted: [], rejected: [], strippedFiles: [] };
  }
  const accepted: BranchReviewFinding[] = [];
  const rejected: RejectedFindingRecord[] = [];
  const strippedFiles: Array<{ repository: string; branch: string; file: string }> = [];

  for (const item of record.findings) {
    const row = item as Partial<BranchReviewFinding> & {
      evidence?: { shas?: unknown; files?: unknown };
    };
    const shas = Array.isArray(row.evidence?.shas) ? row.evidence.shas.map(String) : [];
    const reasons: string[] = [];
    if (typeof row.repository !== "string") reasons.push("缺少 repository");
    if (typeof row.branch !== "string") reasons.push("缺少 branch");
    if (!KINDS.has(String(row.kind))) reasons.push(`非法 kind: ${String(row.kind)}`);
    if (!SEVERITIES.has(String(row.severity)))
      reasons.push(`非法 severity: ${String(row.severity)}`);
    if (typeof row.message !== "string") reasons.push("缺少 message");
    if (!shas.length) reasons.push("evidence.shas 为空");
    const unknownShas = shas.filter((sha) => !allowed.has(sha));
    if (unknownShas.length) reasons.push(`未知/编造 SHA: ${unknownShas.join(", ")}`);
    if (reasons.length > 0) {
      rejected.push({ raw: item, reason: reasons.join("；") });
      continue;
    }

    let files: string[] | undefined;
    if (Array.isArray(row.evidence?.files)) {
      files = [];
      for (const rawFile of row.evidence.files) {
        const file = String(rawFile);
        if (!file || file.startsWith("/") || /^[A-Za-z]:[\\/]/.test(file)) {
          if (file) {
            strippedFiles.push({
              repository: row.repository as string,
              branch: row.branch as string,
              file,
            });
          }
          continue;
        }
        files.push(file);
      }
    }
    accepted.push({
      repository: row.repository as string,
      branch: row.branch as string,
      kind: row.kind as BranchReviewFinding["kind"],
      severity: row.severity as BranchReviewFinding["severity"],
      message: (row.message as string).slice(0, 500),
      evidence: files?.length ? { shas, files } : { shas },
    });
  }
  return { accepted, rejected, strippedFiles };
}

export function acceptFindings(value: unknown, allowed: Set<string>): BranchReviewFinding[] {
  return inspectFindingsFilter(value, allowed).accepted;
}

function parseBranchReviewDetailed(content: string, allowed: Set<string>) {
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
  const inspected = inspectFindingsFilter(value, allowed);
  return {
    findings: inspected.accepted,
    rejected: inspected.rejected,
    strippedFiles: inspected.strippedFiles,
    summary,
    rawJson: value,
  };
}

export function parseBranchReview(content: string, allowed: Set<string>) {
  const detailed = parseBranchReviewDetailed(content, allowed);
  return { findings: detailed.findings, summary: detailed.summary };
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
  recorder?: FlightRecorder;
  parentAgentId?: string;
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
  const skillRootAgent = "skill:branch-review";
  options.recorder?.emit({
    agentId: skillRootAgent,
    ...(options.parentAgentId ? { parentAgentId: options.parentAgentId } : {}),
    kind: "context_assembled",
    title: `branch-review 输入准备完成（版本 ${options.input.versionName} · ${options.input.repositories.length} 仓 · 白名单 SHA ${options.allowed.size} 个）`,
    source: {
      file: "frontend/client/skills/builtin/branch-review/skill.ts",
      fn: "runBranchReview",
    },
    data: {
      versionName: options.input.versionName,
      production: options.input.production,
      staging: options.input.staging,
      allowedShasCount: options.allowed.size,
      repositories: options.input.repositories.map((r) => ({
        alias: r.alias,
        branches: r.branches.map((b) => b.name),
      })),
    },
  });
  for (const repository of options.input.repositories) {
    const repoAgentId = `skill:branch-review:${repository.alias}`;
    let outcome: { content: string; stop?: string };
    try {
      outcome = await runAgentLoop({
        settings: options.settings,
        system: systemPrompt,
        user: repositoryPrompt(options.input, repository),
        tools: options.tools,
        budget,
        trace: trace.write,
        recorder: options.recorder,
        agentMeta: {
          agentId: repoAgentId,
          parentAgentId: options.parentAgentId || skillRootAgent,
        },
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
      const parsed = parseBranchReviewDetailed(outcome.content, options.allowed);
      findings.push(...parsed.findings);
      if (parsed.summary) summaries.push(repository.alias + "：" + parsed.summary);
      options.recorder?.emit({
        agentId: repoAgentId,
        parentAgentId: options.parentAgentId || skillRootAgent,
        kind: "guardrail_event",
        title:
          parsed.rejected.length > 0 || parsed.strippedFiles.length > 0
            ? `分支审查白名单过滤拦截 ${parsed.rejected.length} 条幻觉项 / ${parsed.strippedFiles.length} 条越界路径`
            : `分支审查白名单校验通过（保留 ${parsed.findings.length} 条）`,
        source: {
          file: "frontend/client/skills/builtin/branch-review/skill.ts",
          fn: "parseBranchReviewDetailed",
        },
        data: {
          rule: "P-08_branch_review_hallucination_filter",
          repository: repository.alias,
          acceptedCount: parsed.findings.length,
          rejectedCount: parsed.rejected.length,
          acceptedFindings: parsed.findings,
          rejectedFindings: parsed.rejected,
          strippedAbsoluteFiles: parsed.strippedFiles,
          rawOutput: outcome.content,
        },
      });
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

type RequirementDto = {
  id: string;
  key: string;
  title: string;
  content_md?: string;
  cancelled_at?: string | null;
  acceptance_items?: Array<{ content: string; checked_at?: string | null }>;
};

type WorkspaceSkillDto = {
  id: string;
  slug: string;
  description?: string;
  requirement_id?: string | null;
  archived_at?: string | null;
  repositories?: Array<{ repository_id: string; branch?: string }>;
};

type RepositorySkillDto = {
  id: string;
  alias: string;
  commit_compare_branch?: string;
};

function formatRequirementExcerpt(req: RequirementDto | undefined): string {
  if (!req) return "";
  const parts: string[] = [];
  const body = (req.content_md || "").trim();
  if (body) parts.push(body.slice(0, 650));
  const items = req.acceptance_items ?? [];
  if (items.length) {
    parts.push(
      "验收项：\n" +
        items
          .slice(0, 12)
          .map((item) => `- [${item.checked_at ? "x" : " "}] ${item.content}`)
          .join("\n"),
    );
  }
  return parts.join("\n\n").slice(0, 1000);
}

async function gitSafe(cwd: string, args: string[]): Promise<string | null> {
  try {
    return await gitQuiet(cwd, args);
  } catch {
    return null;
  }
}

async function resolveLocalBaseRef(cwd: string, compareBranch: string): Promise<string> {
  for (const ref of [
    compareBranch ? `origin/${compareBranch}` : "",
    compareBranch,
    "origin/production",
    "production",
    "origin/main",
    "main",
    "origin/master",
    "master",
  ].filter(Boolean)) {
    const ok = await gitSafe(cwd, ["rev-parse", "--verify", "--quiet", ref]);
    if (ok && ok.trim()) return ref;
  }
  return "";
}

async function executeWorkspaceOrRequirementBranchReview(
  ctx: SkillChatInvocation,
  doc: LoadedSkillDocument,
) {
  const wsMentions = ctx.mentions.filter((item) => item.type === "workspace");
  const reqMentions = ctx.mentions.filter((item) => item.type === "requirement");
  const paramWorkspace =
    typeof ctx.params?.workspace === "string" ? ctx.params.workspace.trim() : "";
  const paramRequirement =
    typeof ctx.params?.requirement === "string" ? ctx.params.requirement.trim() : "";

  const [allWorkspaces, allReqs, allRepos] = await Promise.all([
    fetchAllSkillPages<WorkspaceSkillDto>(ctx.apiOrigin, "/api/workspaces?include_archived=true"),
    fetchAllSkillPages<RequirementDto>(ctx.apiOrigin, "/api/requirements?include_archived=true"),
    fetchAllSkillPages<RepositorySkillDto>(ctx.apiOrigin, "/api/repositories"),
  ]);
  const repoById = new Map(allRepos.map((r) => [r.id, r]));
  const reqById = new Map(allReqs.map((r) => [r.id, r]));
  const activeWorkspaces = allWorkspaces.filter((w) => !w.archived_at);

  const targetWorkspacesMap = new Map<string, WorkspaceSkillDto>();
  const targetReqs: RequirementDto[] = [];

  for (const mention of wsMentions) {
    const ws =
      activeWorkspaces.find((item) => item.id === mention.id) ||
      activeWorkspaces.find((item) => item.slug.toLowerCase() === mention.label.toLowerCase());
    if (ws) targetWorkspacesMap.set(ws.id, ws);
  }
  if (paramWorkspace) {
    const lower = paramWorkspace.toLowerCase();
    const ws = activeWorkspaces.find(
      (item) => item.id.toLowerCase() === lower || item.slug.toLowerCase() === lower,
    );
    if (ws) targetWorkspacesMap.set(ws.id, ws);
  }

  for (const mention of reqMentions) {
    const req =
      allReqs.find((item) => item.id === mention.id) ||
      allReqs.find(
        (item) =>
          mention.label.toLowerCase().startsWith(item.key.toLowerCase()) ||
          item.key.toLowerCase() === mention.label.toLowerCase(),
      );
    if (req && !targetReqs.some((r) => r.id === req.id)) {
      targetReqs.push(req);
      for (const ws of activeWorkspaces) {
        if (ws.requirement_id === req.id) targetWorkspacesMap.set(ws.id, ws);
      }
    }
  }
  if (paramRequirement) {
    const lower = paramRequirement.toLowerCase();
    const req = allReqs.find(
      (item) => item.id.toLowerCase() === lower || item.key.toLowerCase() === lower,
    );
    if (req && !targetReqs.some((r) => r.id === req.id)) {
      targetReqs.push(req);
      for (const ws of activeWorkspaces) {
        if (ws.requirement_id === req.id) targetWorkspacesMap.set(ws.id, ws);
      }
    }
  }

  const targetWorkspaces = [...targetWorkspacesMap.values()];
  if (!targetWorkspaces.length) {
    if (targetReqs.length) {
      const keys = targetReqs.map((r) => r.key).join("、");
      return {
        markdown: `需求 **${keys}** 尚未关联本地 Workspace，暂时无法读取分支代码进行自审。可以先在对话中生成并挂载本地 Workspace 后再执行 \`/branch-review\`。`,
        proposals: [],
      };
    }
    return null;
  }

  const state = ctx.loadState();
  const prepStep: ChatAgentStep = {
    id: "skill-branch-review-ws-prep",
    kind: "tool",
    title: `采集本机分支与改动快照（${targetWorkspaces.map((w) => w.slug).join("、")}）`,
    subtitle: "Skill · branch-review",
    tool_name: "branch-review",
    duration_ms: 0,
    status: "running",
    summary: "读取本机 Workspace 挂载仓库的提交记录与相对基线净改动…",
    detail: "",
  };
  const t0 = Date.now();
  ctx.emitStep.start(prepStep);

  const allowed = new Set<string>();
  const repoDirs = new Map<string, string>();
  const repoBaseRefs = new Map<string, string>();
  const repoBranchNames = new Map<string, string[]>();
  const repositories: BranchReviewInput["repositories"] = [];
  const dirtyNotes: string[] = [];
  const unmountedSlugs: string[] = [];

  for (const ws of targetWorkspaces) {
    const mount = state.mounts[ws.id];
    if (!mount?.directory || !fs.existsSync(mount.directory)) {
      unmountedSlugs.push(ws.slug);
      continue;
    }
    const linkedReq = ws.requirement_id ? reqById.get(ws.requirement_id) : targetReqs[0];
    for (const entry of ws.repositories ?? []) {
      const repo = repoById.get(entry.repository_id);
      const alias = repo?.alias || entry.repository_id;
      const folder = fs.existsSync(path.join(mount.directory, entry.repository_id))
        ? path.join(mount.directory, entry.repository_id)
        : path.join(mount.directory, alias);
      if (!fs.existsSync(folder)) continue;

      const compareBranch = repo?.commit_compare_branch || "production";
      const [currentBranchRaw, baseRef, porcelainRaw] = await Promise.all([
        gitSafe(folder, ["rev-parse", "--abbrev-ref", "HEAD"]),
        resolveLocalBaseRef(folder, compareBranch),
        gitSafe(folder, ["status", "--porcelain=v1"]),
      ]);
      const branchName = (currentBranchRaw || "").trim() || entry.branch || "HEAD";
      const dirtyLines = (porcelainRaw || "").split(/\r?\n/).filter((l) => l.trim());
      if (dirtyLines.length > 0) {
        dirtyNotes.push(`\`${alias}\`（${branchName}）存在 ${dirtyLines.length} 处未提交改动`);
      }

      const rangeSpec = baseRef ? `${baseRef}..HEAD` : "-n";
      const logArgs = baseRef
        ? ["log", "--no-merges", "-n", "30", "--format=%H%x1f%h%x1f%s%x1f%an%x1f%aI", rangeSpec]
        : ["log", "--no-merges", "-n", "10", "--format=%H%x1f%h%x1f%s%x1f%an%x1f%aI"];
      const [logRaw, diffStatusRaw] = await Promise.all([
        gitSafe(folder, logArgs),
        baseRef
          ? gitSafe(folder, ["diff", "--name-status", `${baseRef}...HEAD`])
          : Promise.resolve(""),
      ]);

      const commits: CommitDetail[] = (logRaw || "")
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => {
          const [sha = "", shortSha = "", subject = "", author = "", authoredAt = ""] =
            line.split("\x1f");
          if (sha) allowed.add(sha);
          if (shortSha) allowed.add(shortSha);
          return { sha, shortSha, subject, author, authoredAt, files: [] };
        });
      const parsedFiles = diffStatusRaw ? parseNameStatus(diffStatusRaw) : [];
      const changedFiles = parsedFiles.slice(0, 60);
      const changedFilesTruncated = parsedFiles.length > 60;

      repoDirs.set(entry.repository_id, folder);
      repoBaseRefs.set(entry.repository_id, baseRef || compareBranch);
      repoBranchNames.set(entry.repository_id, [branchName, baseRef].filter(Boolean));

      const reqSpecs = linkedReq
        ? [
            {
              key: linkedReq.key,
              title: linkedReq.title,
              contentExcerpt: formatRequirementExcerpt(linkedReq),
            },
          ]
        : [
            {
              key: ws.slug,
              title: ws.description || ws.slug,
              contentExcerpt: "",
            },
          ];

      repositories.push({
        id: entry.repository_id,
        alias,
        branches: [
          {
            name: branchName,
            commits,
            changedFiles,
            ...(changedFilesTruncated ? { changedFilesTruncated: true } : {}),
            requirements: reqSpecs,
          },
        ],
        nonVersionEntries: [],
      });
    }
  }

  ctx.emitStep.done({
    ...prepStep,
    duration_ms: Math.max(1, Date.now() - t0),
    status: "completed",
    summary: `已采集 ${repositories.length} 个本机挂载仓库的分支改动`,
    detail: dirtyNotes.join("；"),
  });

  if (!repositories.length) {
    const hint = unmountedSlugs.length
      ? `Workspace（${unmountedSlugs.join("、")}）尚未挂载到当前电脑，请先在工作台挂载到本机后再做分支自审。`
      : "当前 Workspace 未找到已就绪的本机挂载仓库。";
    return { markdown: hint, proposals: [] };
  }

  const tools = createReviewTools({
    git: gitQuiet,
    cloneDir: (repositoryId) => {
      const dir = repoDirs.get(repositoryId);
      if (!dir) throw new Error("repository 不在本次审查中");
      return dir;
    },
    branches: (repositoryId) => repoBranchNames.get(repositoryId) || [],
    ranges: (repositoryId) => ({
      production: repoBaseRefs.get(repositoryId) || "production",
      staging: "HEAD",
      branches: repoBranchNames.get(repositoryId) || [],
    }),
    aliases: Object.fromEntries(
      repositories
        .filter((item) => item.alias && item.alias !== item.id)
        .map((item) => [item.alias, item.id]),
    ),
    noteSha: (sha) => {
      allowed.add(sha);
      if (sha.length >= 7) allowed.add(sha.slice(0, 7));
    },
  });

  const subjectLabel = targetReqs.length
    ? targetReqs.map((r) => `${r.key} ${r.title}`).join("、")
    : targetWorkspaces.map((w) => w.slug).join("、");
  const traceDir = path.join(ctx.home, "reviews", "workspace-self-review");
  fs.mkdirSync(traceDir, { recursive: true });

  let stepSeq = 0;
  const pendingTools = new Map<string, ChatAgentStep>();
  const result = await runBranchReview({
    settings: ctx.settings,
    input: {
      versionName: `提测前自审：${subjectLabel}`,
      production: repoBaseRefs.values().next().value || "production",
      staging: "HEAD",
      repositories,
    },
    tools,
    allowed,
    traceFile: path.join(traceDir, `${Date.now()}.jsonl`),
    secretPaths: [ctx.home, ...repoDirs.values()],
    systemPrompt: doc.prompt,
    recorder: ctx.recorder,
    parentAgentId: ctx.parentAgentId,
    signal: ctx.signal,
    onStep: (event) => {
      if (event.kind === "tool_start") {
        stepSeq += 1;
        const step: ChatAgentStep = {
          id: `skill-br-ws-step-${stepSeq}`,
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
    `### **${subjectLabel}** 提测前分支自审结论：\`${verdict}\``,
    "",
    result.summary ? result.summary : "已完成本机挂载分支与需求正文/验收项的一致性核对。",
    "",
  ];
  if (dirtyNotes.length) {
    lines.push(
      `> 提示：本地工作区尚有未提交改动（未纳入本次 commit 比对）：${dirtyNotes.join("；")}`,
      "",
    );
  }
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
    lines.push("未发现提交与需求不匹配、验收项遗漏、串需求污染或高危配置/SQL 风险。");
  }
  if (result.error) {
    lines.push("", `> 注意：审查过程中存在部分告警：${result.error}`);
  }
  if (targetReqs.length === 1) {
    lines.push("", `[查看需求详情 ${targetReqs[0].key}](/requirements/${targetReqs[0].id})`);
  } else if (targetWorkspaces.length === 1) {
    lines.push(
      "",
      `[查看 Workspace ${targetWorkspaces[0].slug}](/workspaces/${targetWorkspaces[0].id})`,
    );
  }
  return {
    markdown: lines.join("\n"),
    proposals: [],
    usageTokens: result.tokensUsed,
    data: result,
  };
}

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
    const hasExplicitRelease =
      ctx.mentions.some((item) => item.type === "release") ||
      Boolean(ctx.params?.release || ctx.params?.release_id || ctx.params?.release_name);
    const hasWorkspaceOrRequirement =
      ctx.mentions.some((item) => item.type === "workspace" || item.type === "requirement") ||
      Boolean(ctx.params?.workspace || ctx.params?.requirement);

    if (!hasExplicitRelease && hasWorkspaceOrRequirement) {
      const selfReview = await executeWorkspaceOrRequirementBranchReview(ctx, doc);
      if (selfReview) return selfReview;
    }

    const { release, candidates } = await resolveTargetRelease(ctx);
    if (!release) {
      const list = candidates.length
        ? candidates
            .slice(0, 8)
            .map((item) => `- **${item.name}**（${item.release_date || "待定"}）`)
            .join("\n")
        : "当前暂无未归档的发布版本。";
      return {
        markdown: `请指定需要做分支代码审查的对象（可输入 \`@\` 选择**版本**、**Workspace** 或**需求**）。当前活跃版本：\n\n${list}`,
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
      recorder: ctx.recorder,
      parentAgentId: ctx.parentAgentId,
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
