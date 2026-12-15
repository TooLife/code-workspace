/**
 * @module runtime/ai/reflection
 * @description 基于确定性证据账本（`EvidenceLedger`）的有界反思修订循环（Grounded Evaluator-Critic / Reflexion）。
 *
 * 对应《Agent 工程风险与踩坑台账》中的 `[P-16]`（缩写路径区分）与 `[P-21]`（有界 Critic 反思闭环且无改善不覆盖）。
 *
 * 为什么采用「确定性 Evaluator + 有界 LLM Critic」两段式设计：
 * 1. **零成本短路**：初稿交付前先由 `EvidenceLedger.verifyMarkdownCitations()` 做纯确定性源码坐标核验；
 *    若所有引用的文件路径均已在本轮真实读取且无省略号缩写，**0 次额外 LLM 调用**直接放行；
 * 2. **基于实证的定点修订**：一旦检出未核验路径（幻觉坐标）或含 `...` 的缩写路径，
 *    将问题清单 + 账本中至多 60 条真实实读坐标打包交给低温度（`temperature: 0`）Critic 模型修订，严禁其凭空再编坐标；
 * 3. **单调不退化门禁（Non-Regression Guard）**：修订稿必须再次经过 `EvidenceLedger` 复验，
 *    只有未核验数严格不增（且未核验数持平时缩写数也不增）才采纳替换；否则或遇任何模型异常，无条件保留原初稿，绝不越改越差。
 */
import type { EvidenceLedger } from "../code-search/evidence.ts";
import type { EvidenceVerificationReport, SearchableRepo } from "../code-search/types.ts";
import type { LoopBudget } from "./agent-loop.ts";
import { estimateTokens } from "./context-usage.ts";
import type { FlightRecorder } from "./flight-recorder.ts";
import { completeChat, type AiSettings } from "./llm-client.ts";
import { emitLlmWireRequest, emitLlmWireResponse } from "./wire-helpers.ts";

/**
 * 确定性证据核验器从报告初稿中检出的单条坐标缺陷，直接作为 Critic 模型的修订指令输入。
 */
export type ReflectionIssue = {
  /**
   * 缺陷类型：
   * - `"unverified_citation"`：引用的仓库文件未在本轮证据账本中实读过，或本机仓库中根本不存在（高风险幻觉）；
   * - `"abbreviated_citation"`：使用了 `ms-service/.../Foo.java` 形式的省略路径，但账本中存在唯一匹配的真实路径可展开。
   */
  kind: "unverified_citation" | "abbreviated_citation";
  /** 初稿 Markdown 中出现的原始引用片段。 */
  raw: string;
  /** 所属仓库别名。 */
  repo: string;
  /** 出错的文件路径（或缩写路径）。 */
  path: string;
  /** 给 Critic 模型的明确可执行修改建议（删除/替换或展开为完整 `resolvedPath`）。 */
  suggestion: string;
};

/**
 * `runGroundedReflection()` 执行完成后的综合结果，包含最终采纳的报告、核验报告及改进量化指标。
 */
export type GroundedReflectionResult = {
  /** 最终采纳的 Markdown 报告（未触发修订或修订退化时与原初稿一致）。 */
  markdown: string;
  /** 与最终 `markdown` 严格对应的最新证据核验报告。 */
  verification: EvidenceVerificationReport;
  /** 实际发起 Critic LLM 修订的轮次（0 表示初始通过或预算不足跳过）。 */
  reflectionsRun: number;
  /** 反思修订是否带来了真实可量化的坐标质量改善（未核验数或缩写数严格减少）。 */
  improved: boolean;
  /** 修订前初稿中的未核验坐标数量（用于前后对比统计）。 */
  initialUnverifiedCount: number;
  /** 最终采纳稿件中的未核验坐标数量。 */
  finalUnverifiedCount: number;
  /** 最终采纳稿件中仍残留的坐标问题清单（为空代表 100% 落地）。 */
  issues: ReflectionIssue[];
};

/**
 * 将 `EvidenceLedger.verifyMarkdownCitations()` 的核验报告规整为 Critic 消费的 `ReflectionIssue[]` 列表。
 * 优先列出高风险的未核验坐标，再列出可确定性展开的缩写坐标。
 */
function collectIssues(verification: EvidenceVerificationReport): ReflectionIssue[] {
  const issues: ReflectionIssue[] = [];
  for (const item of verification.unverifiedRefs) {
    issues.push({
      kind: "unverified_citation",
      raw: item.raw,
      repo: item.repo,
      path: item.path,
      suggestion: `删除该未实读坐标或替换为证据账本中真实读取过的文件路径（原因：${item.reason}）`,
    });
  }
  for (const item of verification.abbreviatedRefs) {
    issues.push({
      kind: "abbreviated_citation",
      raw: item.raw,
      repo: item.repo,
      path: item.abbreviatedPath,
      suggestion: `将省略路径展开为完整路径 ${item.repo}:${item.resolvedPath}`,
    });
  }
  return issues;
}

/**
 * 构造 Critic Agent 的系统提示词。
 * 明确划定修订边界：只允许删除幻觉坐标与展开缩写路径，严禁删减已有实读支撑的业务分析内容或添加过场客套话。
 */
function buildCriticSystemPrompt(): string {
  return [
    "你是严格的代码证据核验与反思修订 Critic Agent（Evaluator-Refiner）。",
    "你的任务是根据确定性证据账本（EvidenceLedger）的核验反馈，精准修正初稿报告中的坐标幻觉与缩写路径问题。",
    "硬性要求：",
    "1. 严禁保留任何被标记为 unverified（未实读/不存在）的文件路径或代码坐标；若某结论缺乏实读源码支撑，必须删去伪造坐标并如实标注为「未在本轮实读源码中确认」。",
    "2. 将所有 abbreviated（省略中间路径）坐标严格替换为系统给出的完整 resolvedPath。",
    "3. 保留初稿中已被实读证实的业务分析、结构与结论，不要无故删减有效章节。",
    "4. 直接输出修订后的完整简体中文 Markdown 报告，不要输出「好的、以下为修订稿」等闲话。",
  ].join("\n");
}

/**
 * 构造 Critic Agent 的结构化 JSON 用户提示词，包含原始问题、待修问题清单、至多 60 条实读证据白名单及初稿正文。
 * 将实读账本裁剪在前 60 条，避免超大跨仓检索的完整账本本身撑爆 Critic 上下文。
 */
function buildCriticUserPrompt(input: {
  question: string;
  draftMarkdown: string;
  issues: ReflectionIssue[];
  ledger: EvidenceLedger;
}): string {
  const verifiedEntries = input.ledger
    .entries()
    .slice(0, 60)
    .map((entry) => ({
      repo: entry.repo,
      path: entry.path,
      source: entry.source,
      ...(entry.lineStart && entry.lineEnd
        ? { lines: `L${entry.lineStart}-L${entry.lineEnd}` }
        : {}),
    }));
  return JSON.stringify(
    {
      question: input.question,
      detectedIssues: input.issues,
      verifiedEvidenceLedger: verifiedEntries,
      draftMarkdown: input.draftMarkdown,
    },
    null,
    2,
  );
}

/**
 * 执行「确定性证据评估 + 有界 LLM Critic 反思修订」闭环（对应 `[P-21]`）。
 *
 * 完整执行步骤：
 * 1. **初始评估**：调用 `ledger.verifyMarkdownCitations()` 扫描初稿中的所有代码引用坐标；
 * 2. **准入门禁**：仅当同时满足「存在坐标问题」「`maxReflections > 0`」「距截止时间 `> 18s`」「Token 预算未耗尽」
 *    且「账本至少实读过 1 个文件（有据可改）」时，才启动 Critic 修订；否则直接零成本短路返回；
 * 3. **有界迭代（最多 2 轮，默认 1 轮）**：
 *    - 以 `temperature: 0` 调用 Critic 模型修订报告，超时时间动态受限于剩余墙钟预算；
 *    - 将实测/估算 Token 记回共享 `budget.tokens`；
 *    - 再次用 `EvidenceLedger` 复验修订稿，按单调不退化原则决定采纳或丢弃回退；
 *    - 问题清零即刻提前跳出循环；
 * 4. **全链路观测**：初始评估、每轮 Wire 报文、修订后复验及异常回退均向 `FlightRecorder` 写入 `reflection_eval` 事件。
 *
 * @param options - 初稿报告、证据账本、就绪仓库清单、Critic 模型配置、共享预算及观测句柄。
 * @returns 经过评估与（可选）反思修订后的最终报告与核验指标。
 */
export async function runGroundedReflection(options: {
  /** 协调器或主模型生成的 Markdown 报告初稿。 */
  draftMarkdown: string;
  /** 本次任务期间真实记录所有实读源码的确定性证据账本。 */
  ledger: EvidenceLedger;
  /** 当前参与检索且已在本机就绪的仓库元信息（用于判定引用文件是否真实存在）。 */
  readyRepos: SearchableRepo[];
  /** Critic 反思修订使用的模型配置（通常路由到 `worker` 或 `coordinator` 模型）。 */
  settings: AiSettings;
  /** 用户的原始调研问题（帮助 Critic 保留贴题的核心业务结论）。 */
  question: string;
  /** 与主任务共享的预算对象（本函数会原地累加 Critic 消耗的 `budget.tokens`）。 */
  budget: LoopBudget;
  /** 可选，最大反思修订轮次（硬夹逼在 `[0, 2]`，默认 `1` 轮以控制延迟与成本）。 */
  maxReflections?: number;
  /** 可选，X-Ray 飞行记录仪实例。 */
  recorder?: FlightRecorder;
  /** 可选，Critic 在透视台执行树中的 Agent 标识，默认 `"critic:reflection"`。 */
  agentId?: string;
  /** 可选，父级协调器 Agent 标识，用于挂接父子调用树。 */
  parentAgentId?: string;
  /** 可选，外部取消信号。 */
  signal?: AbortSignal;
}): Promise<GroundedReflectionResult> {
  // 反思上限硬夹逼在 [0, 2]，避免模型顽固复现幻觉时浪费多轮时间与 Token
  const maxReflections = Math.max(0, Math.min(2, options.maxReflections ?? 1));
  const agentId = options.agentId || "critic:reflection";
  const parentAgentId = options.parentAgentId;
  const evalSource = {
    file: "frontend/client/runtime/ai/reflection.ts",
    fn: "runGroundedReflection",
  };

  // 第 1 阶段：纯确定性证据核验（0 LLM 成本）
  let currentMarkdown = options.draftMarkdown.trim();
  let currentVerification = options.ledger.verifyMarkdownCitations(
    currentMarkdown,
    options.readyRepos,
  );
  let currentIssues = collectIssues(currentVerification);
  const initialUnverifiedCount = currentVerification.unverifiedRefs.length;
  const initialAbbreviatedCount = currentVerification.abbreviatedRefs.length;

  const passedInitial = currentIssues.length === 0;
  const remainingMs = options.budget.deadline - Date.now();
  const maxTokens = options.budget.maxTokens ?? 350_000;
  // 修订准入条件：必须有待修问题 + 剩余墙钟 > 18s（留足一次完整长报告生成时间）+ Token 未超支 + 账本非空
  const canRevise =
    !passedInitial &&
    maxReflections > 0 &&
    remainingMs > 18_000 &&
    options.budget.tokens < maxTokens &&
    options.ledger.touchedFilesCount() > 0;

  // 无论是否触发修订，均向透视台记录初始评估裁决（pass / revise / warn）
  options.recorder?.emit({
    agentId,
    ...(parentAgentId ? { parentAgentId } : {}),
    source: evalSource,
    kind: "reflection_eval",
    title: passedInitial
      ? `Critic 证据评估通过（${currentVerification.verifiedCount}/${currentVerification.totalRefsChecked} 条引用全部实读落地）`
      : canRevise
        ? `Critic 评估发现 ${currentIssues.length} 处坐标问题，触发自动反思修订`
        : `Critic 评估发现 ${currentIssues.length} 处坐标问题（预算不足，跳过反思修订）`,
    data: {
      role: "critic",
      phase: "evaluate",
      attempt: 1,
      verdict: passedInitial ? "pass" : canRevise ? "revise" : "warn",
      willRevise: canRevise,
      totalRefsChecked: currentVerification.totalRefsChecked,
      verifiedCount: currentVerification.verifiedCount,
      unverifiedCount: currentVerification.unverifiedRefs.length,
      abbreviatedCount: currentVerification.abbreviatedRefs.length,
      issues: currentIssues,
      remainingMs,
    },
  });

  if (!canRevise) {
    return {
      markdown: currentMarkdown,
      verification: currentVerification,
      reflectionsRun: 0,
      improved: false,
      initialUnverifiedCount,
      finalUnverifiedCount: currentVerification.unverifiedRefs.length,
      issues: currentIssues,
    };
  }

  let reflectionsRun = 0;
  let improved = false;

  // 第 2 阶段：有界 Critic 反思修订循环
  for (let attempt = 1; attempt <= maxReflections; attempt += 1) {
    if (options.signal?.aborted) break;
    const budgetLeftMs = options.budget.deadline - Date.now();
    // 剩余墙钟不足 15s 时不再开启新一轮修订，确保外层任务有余量收尾落盘
    if (budgetLeftMs < 15_000) break;

    reflectionsRun += 1;
    const started = Date.now();
    const systemPrompt = buildCriticSystemPrompt();
    const userPrompt = buildCriticUserPrompt({
      question: options.question,
      draftMarkdown: currentMarkdown,
      issues: currentIssues,
      ledger: options.ledger,
    });

    try {
      const completion = await completeChat(
        options.settings,
        [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
        // 单次 Critic 超时限制在 [15s, 60s] 且比总 deadline 提前 3s 截止
        Math.min(60_000, Math.max(15_000, budgetLeftMs - 3_000)),
        {
          // 强制确定性采样，降低 Critic 在修订过程中引入新幻觉的概率
          temperature: 0,
          signal: options.signal,
          onWireRequest: (req) =>
            emitLlmWireRequest(
              options.recorder,
              {
                agentId,
                ...(parentAgentId ? { parentAgentId } : {}),
                round: attempt,
                source: { file: "frontend/client/runtime/ai/llm-client.ts", fn: "completeChat" },
                title: `LLM 请求 · Critic 反思修订第 ${attempt} 轮`,
                extraData: { role: "critic", reflectionAttempt: attempt },
              },
              req,
            ),
          onWireResponse: (res) =>
            emitLlmWireResponse(
              options.recorder,
              {
                agentId,
                ...(parentAgentId ? { parentAgentId } : {}),
                round: attempt,
                source: { file: "frontend/client/runtime/ai/llm-client.ts", fn: "completeChat" },
                title: `LLM 响应 · Critic 反思修订第 ${attempt} 轮（HTTP ${res.status}）`,
              },
              res,
            ),
        },
      );
      // 将本轮 Critic 消耗的 Token 记入外层共享预算账本
      options.budget.tokens +=
        (completion.tokensIn ?? estimateTokens(systemPrompt + userPrompt)) +
        (completion.tokensOut ?? estimateTokens(completion.content));

      const revised = completion.content.trim();
      // 对修订稿重新运行确定性证据账本核验，绝不盲信 Critic 自称“已改好”
      const revisedVerification = revised
        ? options.ledger.verifyMarkdownCitations(revised, options.readyRepos)
        : currentVerification;
      const revisedIssues = collectIssues(revisedVerification);

      const beforeUnverified = currentVerification.unverifiedRefs.length;
      const afterUnverified = revisedVerification.unverifiedRefs.length;
      const beforeAbbrev = currentVerification.abbreviatedRefs.length;
      const afterAbbrev = revisedVerification.abbreviatedRefs.length;
      // 单调不退化判定（词典序优先压低未核验幻觉，其次压低缩写路径）：
      // 若修订稿为空，或未核验数反而增加，或未核验数没降且缩写数增加，则判定退化并丢弃修订稿
      const noRegression =
        Boolean(revised) &&
        afterUnverified <= beforeUnverified &&
        (afterUnverified < beforeUnverified || afterAbbrev <= beforeAbbrev);
      const stepImproved =
        noRegression && (afterUnverified < beforeUnverified || afterAbbrev < beforeAbbrev);

      if (noRegression) {
        currentMarkdown = revised;
        currentVerification = revisedVerification;
        currentIssues = revisedIssues;
        if (stepImproved) improved = true;
      }

      options.recorder?.emit({
        agentId,
        ...(parentAgentId ? { parentAgentId } : {}),
        durationMs: Math.max(1, Date.now() - started),
        source: evalSource,
        kind: "reflection_eval",
        title:
          currentIssues.length === 0
            ? `Critic 反思修订通过（未核验 ${beforeUnverified}→${afterUnverified}，缩写 ${beforeAbbrev}→${afterAbbrev}）`
            : `Critic 反思修订完成（未核验 ${beforeUnverified}→${afterUnverified}，${noRegression ? "已采纳" : "未优于初稿已回退"}）`,
        data: {
          role: "critic",
          phase: "post_revision",
          attempt,
          verdict: currentIssues.length === 0 ? "pass" : "warn",
          adopted: noRegression,
          improved: stepImproved,
          beforeUnverifiedCount: beforeUnverified,
          afterUnverifiedCount: afterUnverified,
          beforeAbbreviatedCount: beforeAbbrev,
          afterAbbreviatedCount: afterAbbrev,
          initialUnverifiedCount,
          initialAbbreviatedCount,
          remainingIssues: currentIssues,
        },
      });

      // 所有问题已清零，提前结束后续修订轮次
      if (currentIssues.length === 0) break;
    } catch (failure) {
      // Critic 属于增益质量保障层：模型超时或网关异常时保留原初稿并记录告警，绝不让整份报告功亏一篑
      const errorMsg = failure instanceof Error ? failure.message : "Critic 反思修订失败";
      options.recorder?.emit({
        agentId,
        ...(parentAgentId ? { parentAgentId } : {}),
        durationMs: Math.max(1, Date.now() - started),
        source: evalSource,
        kind: "reflection_eval",
        title: `Critic 反思修订异常，已保留原初稿（${errorMsg.slice(0, 60)}）`,
        data: {
          role: "critic",
          phase: "error",
          attempt,
          verdict: "warn",
          adopted: false,
          improved: false,
          error: errorMsg,
        },
      });
      break;
    }
  }

  return {
    markdown: currentMarkdown,
    verification: currentVerification,
    reflectionsRun,
    improved,
    initialUnverifiedCount,
    finalUnverifiedCount: currentVerification.unverifiedRefs.length,
    issues: currentIssues,
  };
}
