import {
  EvidenceLedger,
  runAgentLoop,
  runWithConcurrency,
  type AgentTool,
  type AiSettings,
  type ChatAgentStep,
  type FlightRecorder,
  type LoopBudget,
  type SearchableRepo,
  type TraceDraft,
} from "../../../runtime/index.ts";
import { createSingleRepoWorkerTools } from "../../shared-tools/code-search-tools.ts";
import type { SkillStepEmitter } from "../../types.ts";

export const REPO_WORKER_CONCURRENCY = 4;
export const MAX_WORKERS_PER_BATCH = 4;
export const MAX_TOTAL_WORKERS = 8;
export const MAX_WORKER_WAVES = 3;
export const WORKER_MAX_ROUNDS = 10;
/** 单仓 Sub-Agent 累计消耗预算（含多轮重复 prompt_tokens），支持 6~10 轮读码后优雅收口。 */
export const WORKER_MAX_TOKENS = 120_000;
export const WORKER_TIMEOUT_MS = 100_000;
export const WORKER_RESERVE_MS = 22_000;
/** 协调器剩余时间低于此值时不再开新一波 Sub-Agent，直接基于已有成果收口合成。 */
export const MIN_PARENT_REMAINING_FOR_WAVE_MS = 55_000;
/** 4 仓并发聚合 JSON 结果的输出上限，避免第 4 仓结果被单工具 10KB 上限截断。 */
export const ANALYZE_REPOS_MAX_OUTPUT_CHARS = 28_000;

export type RepoWorkerTaskInput = {
  repo: string;
  objective: string;
  seed_terms?: string[];
  expected_contracts?: string[];
  ref?: string;
  allow_revisit?: boolean;
};

export type RepoWorkerContract = {
  protocol: "http" | "rpc" | "mq" | "db";
  target: string;
  detail: string;
  coordinate?: string;
};

export type RepoWorkerResult = {
  repo: string;
  branch: string;
  headSha: string;
  status: "complete" | "incomplete" | "failed";
  summary: string;
  entrypoints: Array<{ name: string; coordinate: string; note?: string }>;
  steps: Array<{ stage: string; detail: string; coordinate?: string }>;
  inboundContracts: RepoWorkerContract[];
  outboundContracts: RepoWorkerContract[];
  dataModels: string[];
  openQuestions: string[];
  error?: string;
  rounds: number;
  tokensUsed: number;
};

const WORKER_SYSTEM_PROMPT = [
  "你是单仓库源码分析 Sub-Agent。你只负责深度核查分配给你的这一个代码仓库，向主协调器返回紧凑、可核验的结构化 JSON 成果。",
  "全程使用简体中文说明；文件路径、类名、方法名、表名、URL、MQ Topic 与枚举保持原文。",
  "工作纪律：",
  "1. 高效取证：争取在 5~8 次工具调用内完成核心定位（先 search_code / find_contracts 找种子入口，再用 read_code_slice 读关键方法），不要反复穷举无关文件。",
  "2. 特别关注跨模块入站契约（谁触发了本仓：HTTP 路由、RPC 提供方、MQ 消费者、定时任务、读共享表）与出站契约（本仓触发了谁：Feign/HTTP 调用、Dubbo 调用、MQ 发送 Topic、写共享表），主协调器将依据你的 outboundContracts 发起下一波下游仓追踪。",
  "3. 严禁编造未经工具实读过的文件路径、类名或调用链；找不到明确证据时写入 openQuestions。",
  "4. 所有代码坐标统一格式为 `仓库别名:完整相对路径:L起-L止`（必须原样复制工具返回的完整路径，严禁使用 `...` 省略中间包名或目录）。",
  "",
  "最终只输出一个 JSON 对象，不要 markdown 围栏或多余解释：",
  '{"summary":"不超过300字总结本仓在该业务链路中的职责与关键规则","entrypoints":[{"name":"入口名","coordinate":"repo:path:L1-L20","note":"说明"}],"steps":[{"stage":"阶段","detail":"关键逻辑与字段/状态变化","coordinate":"repo:path:L21-L60"}],"inboundContracts":[{"protocol":"http|rpc|mq|db","target":"契约目标","detail":"说明","coordinate":"repo:path:L1-L10"}],"outboundContracts":[{"protocol":"http|rpc|mq|db","target":"契约目标","detail":"说明","coordinate":"repo:path:L61-L80"}],"dataModels":["表名/实体名/关键枚举"],"openQuestions":["本仓无法闭环需下游仓核实的问题"]}',
].join("\n");

function parseJsonLoose(text: string): Record<string, unknown> | null {
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function acceptContracts(value: unknown): RepoWorkerContract[] {
  if (!Array.isArray(value)) return [];
  const validProtocols = new Set(["http", "rpc", "mq", "db"]);
  const out: RepoWorkerContract[] = [];
  for (const item of value.slice(0, 20)) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const rawProto = String(row.protocol || "").toLowerCase();
    const protocol = (validProtocols.has(rawProto) ? rawProto : "http") as
      "http" | "rpc" | "mq" | "db";
    const target = String(row.target || "").trim();
    if (!target) continue;
    const detail = String(row.detail || "")
      .trim()
      .slice(0, 240);
    const coordinate = typeof row.coordinate === "string" ? row.coordinate.trim() : "";
    out.push({
      protocol,
      target: target.slice(0, 160),
      detail,
      ...(coordinate ? { coordinate } : {}),
    });
  }
  return out;
}

export function parseRepoWorkerOutput(
  content: string,
  repo: SearchableRepo,
  meta: { rounds: number; tokensUsed: number; stop?: string },
): RepoWorkerResult {
  const parsed = parseJsonLoose(content);
  if (!parsed) {
    return {
      repo: repo.alias,
      branch: repo.branch,
      headSha: repo.headSha,
      status: content.trim() ? "incomplete" : "failed",
      summary: content.trim().slice(0, 800) || "子代理未返回有效分析结果",
      entrypoints: [],
      steps: [],
      inboundContracts: [],
      outboundContracts: [],
      dataModels: [],
      openQuestions: [],
      error: meta.stop ? `子代理触发上限：${meta.stop}` : "子代理未返回可解析的结构化 JSON",
      rounds: meta.rounds,
      tokensUsed: meta.tokensUsed,
    };
  }

  const entrypoints = Array.isArray(parsed.entrypoints)
    ? parsed.entrypoints
        .filter((item): item is Record<string, unknown> =>
          Boolean(item && typeof item === "object"),
        )
        .slice(0, 15)
        .map((row) => ({
          name: String(row.name || "")
            .trim()
            .slice(0, 120),
          coordinate: String(row.coordinate || "")
            .trim()
            .slice(0, 200),
          ...(typeof row.note === "string" && row.note.trim()
            ? { note: row.note.trim().slice(0, 200) }
            : {}),
        }))
        .filter((item) => Boolean(item.name || item.coordinate))
    : [];

  const steps = Array.isArray(parsed.steps)
    ? parsed.steps
        .filter((item): item is Record<string, unknown> =>
          Boolean(item && typeof item === "object"),
        )
        .slice(0, 20)
        .map((row) => ({
          stage: String(row.stage || "")
            .trim()
            .slice(0, 80),
          detail: String(row.detail || "")
            .trim()
            .slice(0, 320),
          ...(typeof row.coordinate === "string" && row.coordinate.trim()
            ? { coordinate: row.coordinate.trim().slice(0, 200) }
            : {}),
        }))
        .filter((item) => Boolean(item.detail))
    : [];

  const dataModels = Array.isArray(parsed.dataModels)
    ? parsed.dataModels
        .map((item) => String(item || "").trim())
        .filter(Boolean)
        .slice(0, 25)
    : [];

  const openQuestions = Array.isArray(parsed.openQuestions)
    ? parsed.openQuestions
        .map((item) => String(item || "").trim())
        .filter(Boolean)
        .slice(0, 12)
    : [];

  return {
    repo: repo.alias,
    branch: repo.branch,
    headSha: repo.headSha,
    status: meta.stop ? "incomplete" : "complete",
    summary: String(parsed.summary || "")
      .trim()
      .slice(0, 600),
    entrypoints,
    steps,
    inboundContracts: acceptContracts(parsed.inboundContracts),
    outboundContracts: acceptContracts(parsed.outboundContracts),
    dataModels,
    openQuestions,
    ...(meta.stop ? { error: `子代理达到预算上限（${meta.stop}）` } : {}),
    rounds: meta.rounds,
    tokensUsed: meta.tokensUsed,
  };
}

function buildWorkerUserPrompt(repo: SearchableRepo, task: RepoWorkerTaskInput): string {
  return JSON.stringify(
    {
      repo: {
        alias: repo.alias,
        branch: repo.branch || "",
        headSha: repo.headSha || "",
        ...(repo.subpath ? { subpath: repo.subpath } : {}),
        ...(repo.profile
          ? {
              domain: repo.profile.domain,
              role: repo.profile.role,
              techStack: repo.profile.techStack,
              summary: repo.profile.summary.slice(0, 260),
            }
          : {}),
      },
      objective: task.objective,
      ...(task.seed_terms?.length ? { seedTerms: task.seed_terms } : {}),
      ...(task.expected_contracts?.length ? { expectedContracts: task.expected_contracts } : {}),
      ...(task.ref ? { ref: task.ref } : {}),
    },
    null,
    2,
  );
}

/**
 * Runs one isolated repository Sub-Agent inside its own `runAgentLoop` and `EvidenceLedger`.
 */
export async function runSingleRepoWorker(options: {
  settings: AiSettings;
  repo: SearchableRepo;
  task: RepoWorkerTaskInput;
  parentBudget: LoopBudget;
  globalLedger: EvidenceLedger;
  defaultRef?: string;
  signal?: AbortSignal;
  trace?: (step: TraceDraft) => void;
  recorder?: FlightRecorder;
  agentMeta?: { agentId: string; parentAgentId?: string; wave?: number };
  onTokens?: (tokens: number) => void;
}): Promise<RepoWorkerResult> {
  const { settings, repo, task, parentBudget, globalLedger, signal } = options;
  const remainingMs = Math.max(25_000, parentBudget.deadline - Date.now() - 35_000);
  const workerTimeout = Math.min(WORKER_TIMEOUT_MS, remainingMs);
  const workerLedger = new EvidenceLedger();
  const workerBudget: LoopBudget = {
    tokens: 0,
    deadline: Date.now() + workerTimeout,
    reserveMs: Math.min(WORKER_RESERVE_MS, Math.floor(workerTimeout * 0.3)),
    toolRounds: 0,
    maxTokens: WORKER_MAX_TOKENS,
    maxToolRounds: WORKER_MAX_ROUNDS,
  };
  const tools = createSingleRepoWorkerTools({
    repo,
    ledger: workerLedger,
    defaultRef: task.ref?.trim() || options.defaultRef,
  });
  const agentMeta = options.agentMeta ?? {
    agentId: `worker:${repo.alias}`,
    parentAgentId: "coordinator",
  };
  const started = Date.now();
  options.recorder?.emit({
    agentId: agentMeta.agentId,
    parentAgentId: agentMeta.parentAgentId,
    ...(agentMeta.wave === undefined ? {} : { wave: agentMeta.wave }),
    kind: "subagent_lifecycle",
    title: `派发仓级 Sub-Agent · ${repo.alias}`,
    source: {
      file: "frontend/client/skills/builtin/code-search/repo-worker.ts",
      fn: "runSingleRepoWorker",
    },
    data: {
      phase: "start",
      repo: repo.alias,
      branch: repo.branch,
      headSha: repo.headSha,
      objective: task.objective,
      seedTerms: task.seed_terms || [],
      expectedContracts: task.expected_contracts || [],
      budget: {
        maxRounds: WORKER_MAX_ROUNDS,
        maxTokens: WORKER_MAX_TOKENS,
        timeoutMs: workerTimeout,
        reserveMs: workerBudget.reserveMs,
      },
    },
  });

  try {
    const outcome = await runAgentLoop({
      settings,
      system: WORKER_SYSTEM_PROMPT,
      user: buildWorkerUserPrompt(repo, task),
      tools,
      budget: workerBudget,
      trace: options.trace ?? (() => undefined),
      recorder: options.recorder,
      agentMeta,
      signal,
    });
    globalLedger.merge(workerLedger);
    options.onTokens?.(workerBudget.tokens);
    const parsed = parseRepoWorkerOutput(outcome.content, repo, {
      rounds: workerBudget.toolRounds,
      tokensUsed: workerBudget.tokens,
      stop: outcome.stop,
    });
    options.recorder?.emit({
      agentId: agentMeta.agentId,
      parentAgentId: agentMeta.parentAgentId,
      ...(agentMeta.wave === undefined ? {} : { wave: agentMeta.wave }),
      durationMs: Math.max(1, Date.now() - started),
      kind: "subagent_lifecycle",
      title: `仓级 Sub-Agent 完成 · ${repo.alias}（${parsed.status}）`,
      source: {
        file: "frontend/client/skills/builtin/code-search/repo-worker.ts",
        fn: "runSingleRepoWorker",
      },
      data: {
        phase: "end",
        repo: repo.alias,
        status: parsed.status,
        stop: outcome.stop,
        rawOutput: outcome.content,
        parsedResult: parsed,
        workerEvidenceEntries: workerLedger.entries(),
      },
    });
    return parsed;
  } catch (failure) {
    globalLedger.merge(workerLedger);
    options.onTokens?.(workerBudget.tokens);
    const message = failure instanceof Error ? failure.message : "单仓 Sub-Agent 执行失败";
    const failedResult: RepoWorkerResult = {
      repo: repo.alias,
      branch: repo.branch,
      headSha: repo.headSha,
      status: "failed",
      summary: "",
      entrypoints: [],
      steps: [],
      inboundContracts: [],
      outboundContracts: [],
      dataModels: [],
      openQuestions: [],
      error: message.slice(0, 300),
      rounds: workerBudget.toolRounds,
      tokensUsed: workerBudget.tokens,
    };
    options.recorder?.emit({
      agentId: agentMeta.agentId,
      parentAgentId: agentMeta.parentAgentId,
      ...(agentMeta.wave === undefined ? {} : { wave: agentMeta.wave }),
      durationMs: Math.max(1, Date.now() - started),
      kind: "subagent_lifecycle",
      title: `仓级 Sub-Agent 失败 · ${repo.alias}`,
      source: {
        file: "frontend/client/skills/builtin/code-search/repo-worker.ts",
        fn: "runSingleRepoWorker",
      },
      data: {
        phase: "end",
        repo: repo.alias,
        status: "failed",
        error: message,
        parsedResult: failedResult,
        workerEvidenceEntries: workerLedger.entries(),
      },
    });
    return failedResult;
  }
}

/**
 * Builds the coordinator's `analyze_repos` wave orchestration tool.
 * Executes up to `MAX_WORKERS_PER_BATCH` repository Sub-Agents per call with bounded concurrency
 * (`REPO_WORKER_CONCURRENCY = 3`), wave/total caps, deduplication, and per-repo failure isolation.
 */
export function createAnalyzeReposBatchTool(options: {
  settings: AiSettings;
  readyRepos: SearchableRepo[];
  parentBudget: LoopBudget;
  globalLedger: EvidenceLedger;
  defaultRef?: string;
  signal?: AbortSignal;
  trace?: (step: TraceDraft) => void;
  recorder?: FlightRecorder;
  parentAgentId?: string;
  emitStep: SkillStepEmitter;
  onTokens?: (tokens: number) => void;
}): AgentTool {
  const repoByLower = new Map(options.readyRepos.map((repo) => [repo.alias.toLowerCase(), repo]));
  const parentAgentId = options.parentAgentId || "coordinator";
  let wavesUsed = 0;
  let totalWorkersUsed = 0;
  let stepCounter = 0;
  const repoDispatchCount = new Map<string, number>();

  return {
    name: "analyze_repos",
    source: {
      file: "frontend/client/skills/builtin/code-search/repo-worker.ts",
      fn: "createAnalyzeReposBatchTool.execute",
    },
    description:
      "按波次并发派发仓级 Sub-Agent（每仓独立隔离上下文，最大并发 4、单批最多 4 仓、全任务最多 3 波/8 仓）。当候选相关仓库 ≥ 3 个时优先使用本工具并行深挖各仓源码并回传结构化入站/出站契约，避免主循环上下文膨胀。",
    maxOutputChars: ANALYZE_REPOS_MAX_OUTPUT_CHARS,
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        tasks: {
          type: "array",
          description: "本波次要并行分析的仓库任务列表（1~4 项）",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              repo: { type: "string", description: "本机可检索仓库别名" },
              objective: {
                type: "string",
                description: "该仓需要核查的明确目标（例如核实预包装商品建档逻辑与发出的 MQ）",
              },
              seed_terms: {
                type: "array",
                items: { type: "string" },
                description: "可选，建议优先检索的关键词/标识符列表",
              },
              expected_contracts: {
                type: "array",
                items: { type: "string" },
                description: "可选，上游或下游已知契约（URL、Feign、MQ Topic、表名）",
              },
              ref: { type: "string", description: "可选，指定 Git 引用" },
              allow_revisit: {
                type: "boolean",
                description:
                  "可选，默认 false。同一仓库默认每轮仅派发 1 次 Sub-Agent；若只需补读个别文件请直接调用 read_code_slice，勿重复派发",
              },
            },
            required: ["repo", "objective"],
          },
        },
      },
      required: ["tasks"],
    },
    execute: async (args) => {
      if (wavesUsed >= MAX_WORKER_WAVES) {
        const msg = `已达到波次派发上限（${MAX_WORKER_WAVES} 波），请直接基于已有各仓 Sub-Agent 成果综合输出全链路结论。`;
        options.recorder?.emit({
          agentId: parentAgentId,
          kind: "guardrail_event",
          title: "达到波次派发上限，拦截新一波 Sub-Agent",
          source: {
            file: "frontend/client/skills/builtin/code-search/repo-worker.ts",
            fn: "createAnalyzeReposBatchTool.execute",
          },
          data: {
            rule: "P-16_max_worker_waves_guard",
            wavesUsed,
            maxWaves: MAX_WORKER_WAVES,
            error: msg,
          },
        });
        return { error: msg };
      }
      if (totalWorkersUsed >= MAX_TOTAL_WORKERS) {
        const msg = `已达到仓级 Sub-Agent 总数上限（${MAX_TOTAL_WORKERS} 次），请基于已有结果综合输出。`;
        options.recorder?.emit({
          agentId: parentAgentId,
          kind: "guardrail_event",
          title: "达到 Sub-Agent 总数上限，拦截派发",
          source: {
            file: "frontend/client/skills/builtin/code-search/repo-worker.ts",
            fn: "createAnalyzeReposBatchTool.execute",
          },
          data: {
            rule: "P-16_max_total_workers_guard",
            totalWorkersUsed,
            maxTotalWorkers: MAX_TOTAL_WORKERS,
            error: msg,
          },
        });
        return { error: msg };
      }
      const parentRemainingMs = options.parentBudget.deadline - Date.now();
      if (wavesUsed > 0 && parentRemainingMs < MIN_PARENT_REMAINING_FOR_WAVE_MS) {
        const msg = `总任务剩余时间不足（约 ${Math.max(0, Math.round(parentRemainingMs / 1000))} 秒），请勿再发起新一波 Sub-Agent，立即基于已有各仓成果综合输出完整最终报告。`;
        options.recorder?.emit({
          agentId: parentAgentId,
          kind: "guardrail_event",
          title: "剩余时间不足，拒绝开启新一波 Sub-Agent",
          source: {
            file: "frontend/client/skills/builtin/code-search/repo-worker.ts",
            fn: "createAnalyzeReposBatchTool.execute",
          },
          data: {
            rule: "P-16_remaining_time_wave_guard",
            parentRemainingMs,
            minRemainingMs: MIN_PARENT_REMAINING_FOR_WAVE_MS,
            error: msg,
          },
        });
        return { error: msg };
      }

      const rawTasks = Array.isArray(args.tasks) ? (args.tasks as RepoWorkerTaskInput[]) : [];
      if (!rawTasks.length) {
        return { error: "tasks 不能为空，请至少指定 1 个待分析仓库任务" };
      }

      const skipped: Array<{ repo: string; reason: string }> = [];
      const runnable: Array<{ repo: SearchableRepo; task: RepoWorkerTaskInput }> = [];

      for (const raw of rawTasks) {
        const repoName = String(raw.repo || "").trim();
        const objective = String(raw.objective || "").trim();
        if (!repoName || !objective) {
          skipped.push({ repo: repoName || "(空)", reason: "缺少 repo 或 objective" });
          continue;
        }
        const matched = repoByLower.get(repoName.toLowerCase());
        if (!matched) {
          skipped.push({ repo: repoName, reason: "仓库不在本次本机可检索列表中" });
          continue;
        }
        const repoKey = matched.alias.toLowerCase();
        const prevCount = repoDispatchCount.get(repoKey) ?? 0;
        const allowRevisit = Boolean(raw.allow_revisit);
        if (prevCount >= 1 && (!allowRevisit || prevCount >= 2)) {
          skipped.push({
            repo: matched.alias,
            reason:
              "该仓库本轮已分析过，跳过重复派发 Sub-Agent；若只需核查个别方法请直接用 read_code_slice 或 search_code",
          });
          continue;
        }
        if (
          runnable.length >= MAX_WORKERS_PER_BATCH ||
          totalWorkersUsed + runnable.length >= MAX_TOTAL_WORKERS
        ) {
          skipped.push({ repo: matched.alias, reason: "超出本批次或总 Sub-Agent 配额上限" });
          continue;
        }
        repoDispatchCount.set(repoKey, prevCount + 1);
        runnable.push({
          repo: matched,
          task: {
            repo: matched.alias,
            objective,
            seed_terms: Array.isArray(raw.seed_terms)
              ? raw.seed_terms.map((item) => String(item || "").trim()).filter(Boolean)
              : undefined,
            expected_contracts: Array.isArray(raw.expected_contracts)
              ? raw.expected_contracts.map((item) => String(item || "").trim()).filter(Boolean)
              : undefined,
            ref: typeof raw.ref === "string" && raw.ref.trim() ? raw.ref.trim() : undefined,
          },
        });
      }

      if (skipped.length > 0) {
        options.recorder?.emit({
          agentId: parentAgentId,
          kind: "guardrail_event",
          title: `analyze_repos 跳过 ${skipped.length} 个重复或越界派发任务`,
          source: {
            file: "frontend/client/skills/builtin/code-search/repo-worker.ts",
            fn: "createAnalyzeReposBatchTool.execute",
          },
          data: {
            rule: "P-16_repo_revisit_or_quota_skipped",
            skipped,
          },
        });
      }

      if (!runnable.length) {
        return {
          wave: wavesUsed,
          max_waves: MAX_WORKER_WAVES,
          total_workers_used: totalWorkersUsed,
          max_total_workers: MAX_TOTAL_WORKERS,
          results: [],
          skipped,
        };
      }

      wavesUsed += 1;
      totalWorkersUsed += runnable.length;
      const currentWave = wavesUsed;

      const results = await runWithConcurrency(
        runnable,
        REPO_WORKER_CONCURRENCY,
        async ({ repo, task }) => {
          stepCounter += 1;
          const stepId = `skill-code-search-worker-${currentWave}-${stepCounter}`;
          const started = Date.now();
          const step: ChatAgentStep = {
            id: stepId,
            kind: "tool",
            title: `仓级 Sub-Agent · ${repo.alias}`,
            subtitle: `Wave ${currentWave} · code-search`,
            tool_name: "analyze_repos",
            duration_ms: 0,
            status: "running",
            summary: task.objective.slice(0, 120),
            detail: "",
          };
          options.emitStep.start(step);

          const workerSeq = stepCounter;
          const workerAgentId = `worker:${repo.alias}#w${currentWave}-${workerSeq}`;
          const res = await runSingleRepoWorker({
            settings: options.settings,
            repo,
            task,
            parentBudget: options.parentBudget,
            globalLedger: options.globalLedger,
            defaultRef: options.defaultRef,
            signal: options.signal,
            trace: options.trace,
            recorder: options.recorder,
            agentMeta: {
              agentId: workerAgentId,
              parentAgentId,
              wave: currentWave,
            },
            onTokens: options.onTokens,
          });

          const contractCount = res.inboundContracts.length + res.outboundContracts.length;
          const budgetNote = res.status === "incomplete" ? " · 达预算已收口" : "";
          options.emitStep.done({
            ...step,
            duration_ms: Math.max(1, Date.now() - started),
            status: res.status === "failed" ? "error" : "completed",
            summary:
              res.status === "failed"
                ? res.error || "分析失败"
                : `${res.summary.slice(0, 72) || "已完成分析"}（${res.rounds} 轮 · 契约 ${contractCount} 条${budgetNote}）`,
            detail: JSON.stringify(
              {
                objective: task.objective,
                status: res.status,
                entrypoints: res.entrypoints.slice(0, 5),
                inboundContracts: res.inboundContracts.slice(0, 6),
                outboundContracts: res.outboundContracts.slice(0, 6),
                dataModels: res.dataModels.slice(0, 8),
                ...(res.error ? { error: res.error } : {}),
              },
              null,
              2,
            ).slice(0, 3000),
          });
          return res;
        },
      );

      return {
        wave: currentWave,
        max_waves: MAX_WORKER_WAVES,
        total_workers_used: totalWorkersUsed,
        max_total_workers: MAX_TOTAL_WORKERS,
        results,
        ...(skipped.length ? { skipped } : {}),
      };
    },
  };
}
