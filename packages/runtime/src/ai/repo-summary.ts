import fs from "node:fs";
import path from "node:path";
import { runAgentLoop, type AgentTool, type LoopBudget } from "./loop.ts";
import type { AiSettings } from "./push-plan.ts";
import {
  scanRepositorySummaryInput,
  type EntityScan,
  type TechStackScan,
} from "./repo-summary-scan.ts";
import type { TraceDraft } from "./trace.ts";

export const REPO_ROLES = ["domain-service", "bff-api", "frontend", "infra", "unknown"] as const;
export type RepoRole = (typeof REPO_ROLES)[number];

/** 面向人的短摘要上限（字）。匹配不依赖这段正文。 */
export const SUMMARY_TEXT_MAX = 400;
/** 用户手工修订摘要上限，略宽于模型输出，避免改完再被截断。 */
export const USER_SUMMARY_TEXT_MAX = 800;
const TERM_MAX = 40;
const TERMS_MAX = 40;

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
  model: string;
  finishedAt: string;
  rounds: number;
  status: "complete" | "incomplete" | "failed";
  structured: boolean;
  error?: string;
  source: { kind: "registered" | "cache"; headSha: string };
};

const OBJECT = {
  type: "object",
  additionalProperties: false,
} as const;

const SYSTEM_PROMPT = [
  "你是仓库摘要助手。思考与说明使用简体中文；domain、summary、matchHints 用中文，路径与标识保持原文。",
  "用户会提供确定性扫描得到的实体边界与技术栈证据。",
  "你可以根据工具只读查看目录和少量源文件以补充理解，但不得编造扫描结果中不存在的实体或依赖。",
  "若提供 priorRevision，这是用户已手工修订的上一版画像。请以其为底稿，结合最新扫描更新：",
  "- 保留用户补充的业务说明、边界表述与匹配词，不得用更短空泛摘要覆盖掉",
  "- 扫描新增的实体、技术证据可写入 matchTerms / matchHints",
  "- 明显过时或与扫描冲突的表述可以改写，但先保留用户原意",
  "只输出一个 JSON 对象，不要 markdown，字段：",
  '{"domain":"业务域短标签","role":"domain-service|bff-api|frontend|infra|unknown","matchTerms":["可检索词"],"matchHints":{"strong":["强相关中文词"],"weak":["弱相关中文词"]},"summary":"不超过400字，说明管什么对象、不做什么"}',
  "matchTerms 含实体简名、去 Entity/DO/PO 后缀后的词、以及从别名能推断的同义词。",
  "role：领域服务用 domain-service，网关/聚合 API 用 bff-api，前端用 frontend，基础设施用 infra，无法判断用 unknown。",
].join("\n");

function safeRelative(root: string, value: unknown) {
  if (typeof value !== "string" || !value.trim()) throw new Error("path 无效");
  const normalized = value.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized.split("/").includes("..")) throw new Error("path 无效");
  const absolute = path.resolve(root, normalized);
  const rootResolved = path.resolve(root);
  if (absolute !== rootResolved && !absolute.startsWith(rootResolved + path.sep))
    throw new Error("path 越界");
  return { absolute, relative: normalized };
}

export function createRepoSummaryTools(root: string): AgentTool[] {
  return [
    {
      name: "list_tree",
      description: "列出仓库相对路径下的文件与目录名，默认深度 2，最多 80 项。",
      parameters: {
        ...OBJECT,
        properties: {
          path: { type: "string" },
          depth: { type: "integer" },
        },
      },
      execute: async (args) => {
        const target = safeRelative(root, args.path || ".");
        const depth = Math.min(3, Math.max(1, Number(args.depth) || 2));
        const entries: string[] = [];
        const walk = (dir: string, prefix: string, level: number) => {
          if (entries.length >= 80 || level > depth) return;
          let names: string[];
          try {
            names = fs.readdirSync(dir);
          } catch {
            return;
          }
          for (const name of names.sort()) {
            if (entries.length >= 80) break;
            if (name === ".git" || name === "node_modules" || name === "target") continue;
            const absolute = path.join(dir, name);
            let isDir = false;
            try {
              isDir = fs.statSync(absolute).isDirectory();
            } catch {
              continue;
            }
            const relative = (prefix ? prefix + "/" : "") + name;
            entries.push(relative + (isDir ? "/" : ""));
            if (isDir) walk(absolute, relative, level + 1);
          }
        };
        if (!fs.existsSync(target.absolute)) return { error: "路径不存在" };
        if (!fs.statSync(target.absolute).isDirectory()) return { error: "不是目录" };
        walk(target.absolute, target.relative === "." ? "" : target.relative, 1);
        return { entries };
      },
    },
    {
      name: "read_file",
      description: "读取仓库内一个文本文件的前 8KB，用于核对实体或构建文件。",
      parameters: {
        ...OBJECT,
        properties: { path: { type: "string" } },
        required: ["path"],
      },
      execute: async (args) => {
        const target = safeRelative(root, args.path);
        if (!fs.existsSync(target.absolute) || !fs.statSync(target.absolute).isFile())
          return { error: "文件不存在" };
        const raw = fs.readFileSync(target.absolute);
        return {
          path: target.relative,
          content: raw.subarray(0, 8_192).toString("utf8"),
          truncated: raw.length > 8_192,
        };
      },
    },
  ];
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
    const base = item.name.replace(/(Entity|DO|PO|DTO|VO)$/i, "");
    for (const term of [item.name, base].filter(Boolean)) {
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
  const matchTerms = clipTerms([...entityTerms(entities), ...fromModel]);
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

export type RepoSummaryPrior = {
  domain?: string;
  role?: string;
  summary?: string;
  matchTerms?: string[];
  matchHints?: { strong?: string[]; weak?: string[] };
};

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
  )
    return undefined;
  return prior;
}

export function repoSummaryUserPrompt(input: {
  alias: string;
  entities: EntityScan;
  techStack: TechStackScan;
  prior?: RepoSummaryPrior;
}) {
  return JSON.stringify(
    {
      alias: input.alias,
      entities: {
        language: input.entities.language,
        scanned: input.entities.scanned,
        truncated: input.entities.truncated,
        note: input.entities.note,
        count: input.entities.items.length,
        items: input.entities.items.slice(0, 120),
      },
      techStack: input.techStack,
      ...(input.prior ? { priorRevision: input.prior } : {}),
    },
    null,
    2,
  );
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
}): Promise<RepoSummaryPayload> {
  const scanned = scanRepositorySummaryInput(options.root, options.subpath || "");
  const tools = createRepoSummaryTools(options.root);
  let status: RepoSummaryPayload["status"] = "complete";
  let error = "";
  let profile = parseRepoSummaryModel("", scanned.entities);
  try {
    const outcome = await runAgentLoop({
      settings: options.settings,
      system: SYSTEM_PROMPT,
      user: repoSummaryUserPrompt({
        alias: options.alias,
        entities: scanned.entities,
        techStack: scanned.techStack,
        prior: options.prior,
      }),
      tools,
      budget: options.budget,
      trace: options.trace,
    });
    profile = mergeRepoSummaryPrior(
      parseRepoSummaryModel(outcome.content, scanned.entities),
      options.prior,
    );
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
    model: options.settings.model,
    finishedAt: new Date().toISOString(),
    rounds: options.budget.toolRounds,
    status,
    ...(error ? { error: error.slice(0, 500) } : {}),
    source: { kind: options.sourceKind, headSha: options.headSha },
  };
}
