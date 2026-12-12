import fs from "node:fs";
import path from "node:path";
import {
  MAX_DURATION_MS,
  runAgentLoop,
  runGit,
  type AgentLoopStepEvent,
  type AiSettings,
  type ChatAgentStep,
  type FlightRecorder,
  type LoopBudget,
  type TraceDraft,
} from "../../../runtime/index.ts";
import { getBuiltinSkillDocument } from "../../registry.ts";
import { createRepoFsTools } from "../../shared-tools/repo-fs-tools.ts";
import { resolveTargetRepository } from "../../shared-tools/target-resolver.ts";
import type {
  LoadedSkillDocument,
  RegisteredSkillHandler,
  SkillChatInvocation,
} from "../../types.ts";
import {
  scanRepositorySummaryInput,
  type EntityScan,
  type ProjectStructureScan,
  type TechStackScan,
} from "./scan.ts";
import { isGenericBoundaryName } from "./scan-fs.ts";

export const REPO_ROLES = [
  "domain-service",
  "bff-api",
  "frontend",
  "fullstack",
  "library",
  "infra",
  "unknown",
] as const;
export type RepoRole = (typeof REPO_ROLES)[number];

/** 面向人的短摘要上限（字）。匹配不依赖这段正文。 */
export const SUMMARY_TEXT_MAX = 400;
/** 用户手工修订摘要上限，略宽于模型输出，避免改完再被截断。 */
export const USER_SUMMARY_TEXT_MAX = 800;
const TERM_MAX = 40;
const TERMS_MAX = 40;
const BOUNDARY_TERM_SUFFIX =
  /(?:Entity|Model|Schema|Table|Document|Record|DO|PO|DTO|VO|Dto|Vo|Po|Do|Page|View|Screen|Store|Controller|Router|Routes|Handler)$/;

export type RepoMatchProfile = {
  domain: string;
  role: RepoRole;
  matchTerms: string[];
  matchHints: { strong: string[]; weak: string[] };
  summary: string;
};

export type RepoSummaryPayload = RepoMatchProfile & {
  entities: EntityScan;
  techStack: TechStackScan;
  structure?: ProjectStructureScan;
  model: string;
  finishedAt: string;
  rounds: number;
  status: "complete" | "incomplete" | "failed";
  structured: boolean;
  error?: string;
  source: { kind: "registered" | "cache"; headSha: string };
};

export type RepoSummaryPrior = {
  domain?: string;
  role?: string;
  summary?: string;
  matchTerms?: string[];
  matchHints?: { strong?: string[]; weak?: string[] };
};

export function createRepoSummaryTools(root: string) {
  return createRepoFsTools(root);
}

function clipTerms(value: unknown) {
  if (!Array.isArray(value)) return [];
  const terms: string[] = [];
  for (const item of value) {
    const text = String(item || "")
      .trim()
      .slice(0, TERM_MAX);
    if (text && !terms.includes(text)) terms.push(text);
    if (terms.length >= TERMS_MAX) break;
  }
  return terms;
}

function entityTerms(entities: EntityScan) {
  const terms: string[] = [];
  for (const item of entities.items) {
    const base = item.name.replace(BOUNDARY_TERM_SUFFIX, "");
    for (const term of [item.name, base].filter(Boolean)) {
      if (isGenericBoundaryName(term)) continue;
      if (!terms.includes(term)) terms.push(term);
    }
  }
  return terms.slice(0, TERMS_MAX);
}

function parseJsonObject(content: string) {
  const trimmed = content
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(trimmed.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** 模型 JSON 合法则采用；否则降级为扫描词 + 原文摘要，structured=false。 */
export function parseRepoSummaryModel(
  content: string,
  entities: EntityScan,
): RepoMatchProfile & {
  structured: boolean;
} {
  const parsed = parseJsonObject(content);
  const role = (REPO_ROLES as readonly string[]).includes(String(parsed?.role || ""))
    ? (parsed?.role as RepoRole)
    : "unknown";
  const hints = (parsed?.matchHints || {}) as { strong?: unknown; weak?: unknown };
  const fromModel = clipTerms(parsed?.matchTerms);
  const fromEntities = entityTerms(entities);
  // 为模型归纳的业务词保留足够配额，避免实体数量较多时完全挤掉中文/同义检索词
  const entityBudget = Math.max(TERMS_MAX - fromModel.length, 15);
  const matchTerms = clipTerms([
    ...fromEntities.slice(0, entityBudget),
    ...fromModel,
    ...fromEntities.slice(entityBudget),
  ]);
  const summaryText =
    typeof parsed?.summary === "string" && parsed.summary.trim()
      ? parsed.summary.trim()
      : content.trim();
  const structured = Boolean(parsed && typeof parsed.domain === "string" && parsed.summary);
  return {
    domain: typeof parsed?.domain === "string" ? parsed.domain.trim().slice(0, 40) : "",
    role: structured ? role : "unknown",
    matchTerms,
    matchHints: {
      strong: clipTerms(hints.strong),
      weak: clipTerms(hints.weak),
    },
    summary: summaryText.slice(0, structured ? SUMMARY_TEXT_MAX : 4000),
    structured,
  };
}

/** 把用户上一版修订并进模型结果：匹配词取并集；空字段回退到用户版。 */
export function mergeRepoSummaryPrior(
  next: RepoMatchProfile & { structured: boolean },
  prior?: RepoSummaryPrior | null,
): RepoMatchProfile & { structured: boolean } {
  if (!prior) return next;
  const priorRole = (REPO_ROLES as readonly string[]).includes(String(prior.role || ""))
    ? (prior.role as RepoRole)
    : undefined;
  return {
    ...next,
    domain:
      next.domain ||
      String(prior.domain || "")
        .trim()
        .slice(0, 40),
    role: next.role !== "unknown" ? next.role : priorRole || "unknown",
    summary: (next.summary || String(prior.summary || "").trim()).slice(0, SUMMARY_TEXT_MAX),
    matchTerms: clipTerms([...(prior.matchTerms || []), ...next.matchTerms]),
    matchHints: {
      strong: clipTerms([...(prior.matchHints?.strong || []), ...next.matchHints.strong]),
      weak: clipTerms([...(prior.matchHints?.weak || []), ...next.matchHints.weak]),
    },
  };
}

export function acceptRepoSummaryPrior(value: unknown): RepoSummaryPrior | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as RepoSummaryPrior;
  const prior: RepoSummaryPrior = {
    domain: typeof row.domain === "string" ? row.domain.trim().slice(0, 40) : "",
    role: typeof row.role === "string" ? row.role.trim().slice(0, 40) : "",
    summary:
      typeof row.summary === "string" ? row.summary.trim().slice(0, USER_SUMMARY_TEXT_MAX) : "",
    matchTerms: clipTerms(row.matchTerms),
    matchHints: {
      strong: clipTerms(row.matchHints?.strong),
      weak: clipTerms(row.matchHints?.weak),
    },
  };
  const strong = prior.matchHints?.strong || [];
  const weak = prior.matchHints?.weak || [];
  if (
    !prior.domain &&
    !prior.role &&
    !prior.summary &&
    !(prior.matchTerms || []).length &&
    !strong.length &&
    !weak.length
  ) {
    return undefined;
  }
  return prior;
}

export function repoSummaryUserPrompt(input: {
  alias: string;
  subpath?: string;
  entities: EntityScan;
  techStack: TechStackScan;
  structure?: ProjectStructureScan;
  prior?: RepoSummaryPrior;
}) {
  return JSON.stringify(
    {
      alias: input.alias,
      ...(input.subpath ? { subpath: input.subpath } : {}),
      entities: {
        language: input.entities.language,
        ...(input.entities.languages?.length ? { languages: input.entities.languages } : {}),
        scanned: input.entities.scanned,
        truncated: input.entities.truncated,
        note: input.entities.note,
        count: input.entities.items.length,
        items: input.entities.items.slice(0, 120),
      },
      techStack: input.techStack,
      ...(input.structure
        ? {
            structure: {
              kind: input.structure.kind,
              topDirs: input.structure.topDirs,
              workspaces: input.structure.workspaces,
              manifests: input.structure.manifests,
              ...(input.structure.readmeExcerpt
                ? { readmeExcerpt: input.structure.readmeExcerpt }
                : {}),
              pages: input.structure.pages.slice(0, 30),
              apis: input.structure.apis.slice(0, 30),
              stores: input.structure.stores.slice(0, 20),
            },
          }
        : {}),
      ...(input.prior ? { priorRevision: input.prior } : {}),
    },
    null,
    2,
  );
}

function summarizeBoundaryCounts(payload: RepoSummaryPayload): string {
  const parts: string[] = [];
  const entityItems = payload.entities.items;
  const hasModelEntities = entityItems.some(
    (item) => !item.kind || item.kind === "entity" || item.kind === "schema",
  );
  if (entityItems.length) {
    parts.push(`${hasModelEntities ? "实体" : "边界模块"} ${entityItems.length} 个`);
  }
  const pages = payload.structure?.pages.length || 0;
  const apis = payload.structure?.apis.length || 0;
  if (hasModelEntities && pages) parts.push(`页面 ${pages} 个`);
  if (hasModelEntities && apis) parts.push(`接口模块 ${apis} 个`);
  return parts.join(" · ") || "边界 0 项";
}

function toolStepTitle(name: string): string {
  if (name === "list_tree") return "浏览仓库目录结构";
  if (name === "find_files") return "检索仓库文件路径";
  return "读取仓库源码文件";
}

export async function runRepoSummary(options: {
  settings: AiSettings;
  root: string;
  alias: string;
  subpath?: string;
  sourceKind: "registered" | "cache";
  headSha: string;
  prior?: RepoSummaryPrior;
  budget: LoopBudget;
  trace: (step: TraceDraft) => void;
  recorder?: FlightRecorder;
  parentAgentId?: string;
  systemPrompt?: string;
  onStep?: (event: AgentLoopStepEvent) => void;
  signal?: AbortSignal;
}): Promise<RepoSummaryPayload> {
  const systemPrompt = options.systemPrompt || getBuiltinSkillDocument("repo-summary").prompt;
  const scanned = scanRepositorySummaryInput(options.root, options.subpath || "");
  const tools = createRepoSummaryTools(options.root);
  const agentId = `skill:repo-summary:${options.alias}`;
  options.recorder?.emit({
    agentId,
    ...(options.parentAgentId ? { parentAgentId: options.parentAgentId } : {}),
    kind: "context_assembled",
    title: `repo-summary 确定性扫描完成（${options.alias} · ${scanned.entities.items.length} 实体 · 技术栈 ${scanned.techStack.items.join("/") || "无"}）`,
    source: {
      file: "frontend/client/skills/builtin/repo-summary/skill.ts",
      fn: "runRepoSummary",
    },
    data: {
      alias: options.alias,
      rootPath: options.root,
      subpath: options.subpath || "",
      headSha: options.headSha,
      techStack: scanned.techStack,
      entitiesCount: scanned.entities.items.length,
      structure: scanned.structure,
      hasPriorRevision: Boolean(options.prior),
      priorRevision: options.prior ?? null,
    },
  });
  let status: RepoSummaryPayload["status"] = "complete";
  let error = "";
  let profile = parseRepoSummaryModel("", scanned.entities);
  try {
    const outcome = await runAgentLoop({
      settings: options.settings,
      system: systemPrompt,
      user: repoSummaryUserPrompt({
        alias: options.alias,
        subpath: options.subpath || "",
        entities: scanned.entities,
        techStack: scanned.techStack,
        structure: scanned.structure,
        prior: options.prior,
      }),
      tools,
      budget: options.budget,
      trace: options.trace,
      recorder: options.recorder,
      agentMeta: {
        agentId,
        ...(options.parentAgentId ? { parentAgentId: options.parentAgentId } : {}),
      },
      onStep: options.onStep,
      signal: options.signal,
    });
    const parsedModel = parseRepoSummaryModel(outcome.content, scanned.entities);
    profile = mergeRepoSummaryPrior(parsedModel, options.prior);
    options.recorder?.emit({
      agentId,
      ...(options.parentAgentId ? { parentAgentId: options.parentAgentId } : {}),
      kind: "guardrail_event",
      title: options.prior
        ? "仓库摘要合并用户历史手工修订（保留自定义匹配词与业务说明）"
        : `仓库摘要结构化解析完成（structured=${String(parsedModel.structured)}）`,
      source: {
        file: "frontend/client/skills/builtin/repo-summary/skill.ts",
        fn: "mergeRepoSummaryPrior",
      },
      data: {
        rule: "P-09_repo_summary_prior_merge",
        rawModelOutput: outcome.content,
        parsedBeforeMerge: parsedModel,
        priorRevision: options.prior ?? null,
        mergedFinal: profile,
      },
    });
    if (outcome.stop) {
      status = "incomplete";
      error =
        outcome.stop === "rounds"
          ? "已达调用上限（" + options.budget.toolRounds + " 轮）"
          : outcome.stop === "tokens"
            ? "已达 token 上限"
            : "AI 摘要超时";
    } else if (!outcome.content.trim()) {
      status = "failed";
      error = "模型未返回仓库摘要";
    } else if (!profile.structured) {
      status = "incomplete";
      error = "模型未返回可解析的结构化摘要";
    }
  } catch (failure) {
    const message = failure instanceof Error ? failure.message : "仓库摘要失败";
    status = message.includes("请先配置") || message.includes("模型网关") ? "failed" : "incomplete";
    error = message;
    options.trace({ type: "error", message: message.slice(0, 500) });
  }
  return {
    ...profile,
    entities: scanned.entities,
    techStack: scanned.techStack,
    structure: scanned.structure,
    model: options.settings.model,
    finishedAt: new Date().toISOString(),
    rounds: options.budget.toolRounds,
    status,
    ...(error ? { error: error.slice(0, 500) } : {}),
    source: { kind: options.sourceKind, headSha: options.headSha },
  };
}

export const repoSummarySkillHandler: RegisteredSkillHandler = {
  id: "repo-summary",
  async executeFromChat(ctx: SkillChatInvocation, doc: LoadedSkillDocument) {
    const { repository, candidates } = await resolveTargetRepository(ctx);
    if (!repository) {
      const list = candidates.length
        ? candidates
            .slice(0, 10)
            .map((item) => `- \`${item.alias}\``)
            .join("\n")
        : "当前尚未登记任何仓库。";
      return {
        markdown: `请指定需要生成摘要的仓库（可输入 \`@\` 选择仓库）。当前已登记仓库：\n\n${list}`,
        proposals: [],
      };
    }

    const state = ctx.loadState();
    const localPath =
      state.repositoryPaths?.[repository.id] ||
      (state.root ? path.join(state.root, ".repos", repository.alias) : "");
    if (!localPath || !fs.existsSync(localPath)) {
      return {
        markdown: `仓库 **${repository.alias}** 尚未克隆到当前电脑，无法扫描源码结构与业务边界。\n\n请先前往 [仓库详情](/repositories/${repository.id}) 完成本机克隆后再执行 \`/repo-summary\`。`,
        proposals: [],
      };
    }

    const subpath = repository.subpath || "";
    if (subpath && !fs.existsSync(path.join(localPath, subpath))) {
      throw new Error(`仓库子目录不存在：${subpath}`);
    }

    const headSha = await runGit(localPath, ["rev-parse", "HEAD"])
      .then((value) => value.trim())
      .catch(() => "");

    let prior: RepoSummaryPrior | undefined;
    try {
      prior = acceptRepoSummaryPrior(JSON.parse(repository.ai_summary_json || "null"));
    } catch {
      prior = undefined;
    }

    let stepSeq = 0;
    const activeToolSteps = new Map<string, ChatAgentStep>();
    const budget: LoopBudget = {
      tokens: 0,
      deadline: Date.now() + (doc.manifest.budget.timeoutMs ?? MAX_DURATION_MS),
      toolRounds: 0,
      maxTokens: doc.manifest.budget.maxTokens,
      maxToolRounds: doc.manifest.budget.maxRounds,
    };

    const scanStep: ChatAgentStep = {
      id: "skill-repo-summary-scan",
      kind: "tool",
      title: `扫描仓库 ${repository.alias} 结构、边界与技术栈`,
      subtitle: "Skill · repo-summary",
      tool_name: "repo-summary",
      duration_ms: 0,
      status: "running",
      summary: "正在执行多语言结构扫描并交由模型归纳业务画像…",
      detail: "",
    };
    const started = Date.now();
    ctx.emitStep.start(scanStep);

    const payload = await runRepoSummary({
      settings: ctx.settings,
      root: localPath,
      alias: repository.alias,
      subpath,
      sourceKind: "registered",
      headSha,
      prior,
      budget,
      systemPrompt: doc.prompt,
      recorder: ctx.recorder,
      parentAgentId: ctx.parentAgentId,
      signal: ctx.signal,
      trace: () => undefined,
      onStep: (event) => {
        if (event.kind === "tool_start") {
          stepSeq += 1;
          const step: ChatAgentStep = {
            id: `skill-repo-step-${stepSeq}`,
            kind: "tool",
            title: toolStepTitle(event.name),
            subtitle: "Skill · repo-summary",
            tool_name: event.name,
            duration_ms: 0,
            status: "running",
            summary: JSON.stringify(event.args),
            detail: "",
          };
          activeToolSteps.set(`${event.name}:${JSON.stringify(event.args)}`, step);
          ctx.emitStep.start(step);
        } else if (event.kind === "tool_done") {
          const key = `${event.name}:${JSON.stringify(event.args)}`;
          const prev = activeToolSteps.get(key);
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
            activeToolSteps.delete(key);
          }
        }
      },
    });

    const boundarySummary = summarizeBoundaryCounts(payload);
    ctx.emitStep.done({
      ...scanStep,
      duration_ms: Math.max(1, Date.now() - started),
      status: payload.status === "failed" ? "error" : "completed",
      summary:
        payload.status === "failed"
          ? payload.error || "生成失败"
          : `${boundarySummary} · 技术栈 ${payload.techStack.items.join(" / ") || "无"}`,
      detail: JSON.stringify(
        {
          domain: payload.domain,
          role: payload.role,
          projectKind: payload.structure?.kind,
          matchTerms: payload.matchTerms.slice(0, 12),
          status: payload.status,
        },
        null,
        2,
      ),
    });

    if (payload.status === "failed") {
      throw new Error(payload.error || "生成仓库摘要失败");
    }

    const proposal = {
      intent: "save_repo_summary" as const,
      title: `保存仓库摘要：${repository.alias}`,
      payload: {
        repository_id: repository.id,
        alias: repository.alias,
        head_sha: headSha,
        domain: payload.domain,
        role: payload.role,
        summary: payload.summary,
        match_terms: payload.matchTerms,
        match_hints: payload.matchHints,
        full_payload: payload,
      },
      preview: {
        alias: repository.alias,
        head_sha: headSha.slice(0, 7),
        tech_stack: payload.techStack.items,
        entity_count: payload.entities.items.length,
        project_kind: payload.structure?.kind || "unknown",
        has_prior: Boolean(prior),
      },
    };
    ctx.emitProposal(proposal);

    const lines = [
      `已完成仓库 **${repository.alias}** 的 AI 业务画像分析（可核对并编辑下方卡片后点击保存）：`,
      "",
      `- **业务域**：${payload.domain || "未识别"} · **角色**：\`${payload.role}\``,
      `- **技术栈**：${payload.techStack.items.join("、") || "未识别"}`,
      `- **扫描边界**：${boundarySummary}`,
      `- **核心匹配词**：${
        payload.matchTerms
          .slice(0, 12)
          .map((t) => `\`${t}\``)
          .join(" ") || "无"
      }`,
      "",
      `> ${payload.summary || "（无摘要正文）"}`,
      "",
      `[查看仓库详情 ${repository.alias}](/repositories/${repository.id})`,
    ];

    return {
      markdown: lines.join("\n"),
      proposals: [proposal],
      usageTokens: budget.tokens,
      data: payload,
    };
  },
};
