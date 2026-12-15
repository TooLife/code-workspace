/**
 * @module runtime/ai/compaction
 * @description 长对话滚动上下文压缩引擎（Rolling Conversation Compaction）。
 *
 * 对应《Agent 工程风险与踩坑台账》中的：
 * - `[P-02]`（主对话窗口受限于 `CHAT_HISTORY_WINDOW = 16`，超窗旧消息滚动压缩为摘要块而不是裸截断丢弃）；
 * - `[P-18]`（自动压缩模型故障或超时绝不可阻断主对话，必须平滑降级为确定性摘录并打点 `P-18_compaction_fallback`）。
 *
 * 在主对话链路中的工作流：
 * ```
 * 读取会话全部消息（附既有 summary_md 与 summary_upto_seq）
 *   → evaluateCompactionNeed() 判断是否需要折叠早期未压缩消息
 *   ├─ shouldCompact === false → 直接原样取窗口内消息
 *   └─ shouldCompact === true  → compactConversationHistory()（通常路由至 compact 角色模型）
 *        ├─ 成功 → 生成 4 段式结构化 Markdown 摘要并推进 summary_upto_seq
 *        └─ 异常/空回复 → 降级为 buildExtractiveFallbackSummary() 确定性摘录
 *   → 上层将摘要持久化到后端 session，并在本轮主模型 Prompt 中以 formatCompactedMemoryBlock() 注入，
 *     同时调用 long-term-memory.ts 的 extractDurableMemoriesFromCompaction() 沉淀跨会话长期记忆。
 * ```
 */
import { CHAT_HISTORY_WINDOW, estimateTokens } from "./context-usage.ts";
import type { FlightRecorder } from "./flight-recorder.ts";
import { completeChat, type AiSettings } from "./llm-client.ts";

/** 自动压缩后，保留在活跃原始消息窗口末尾不被折叠的最近消息条数（约 4 轮完整问答）。 */
export const COMPACTION_KEEP_RECENT = 8;
/** 用户显式点击「立即压缩」时，保留的最近原始消息条数（更激进地释放上下文）。 */
export const COMPACTION_MANUAL_KEEP_RECENT = 4;
/** 触发 `window_overflow` 自动压缩所需的最小超窗消息数（防抖：避免每多 1 条消息就频繁调用摘要模型）。 */
export const COMPACTION_MIN_OVERFLOW = 2;
/** 触发 `token_threshold` 自动压缩的上下文水位比例阈值（70%，留出 30% 给本轮多步工具调用与输出）。 */
export const COMPACTION_TRIGGER_RATIO = 0.7;
/** 送入摘要压缩模型的单次对话文本字符上限（约 36KB），避免超长历史本身撑爆 `compact` 模型上下文。 */
const MAX_COMPACT_INPUT_CHARS = 36_000;
/** 压缩产出的滚动摘要字符硬上限（约 4KB），保证摘要自身保持紧凑，不反客为主占满上下文。 */
const MAX_SUMMARY_CHARS = 4_000;

/**
 * 参与压缩评估与折叠的精简消息结构（按 `seq` 单调递增排列）。
 */
export type CompactableMessage = {
  /** 后端数据库消息 ID。 */
  id: string;
  /** 会话内单调递增的消息序号，用于与 `summary_upto_seq` 水位游标精确对齐。 */
  seq: number;
  /** 消息角色（仅含已持久化的 `"user"` 与 `"assistant"` 消息，不含中间临时 `tool` 报文）。 */
  role: "user" | "assistant";
  /** 消息文本内容（上层通常会已将关联动作卡片摘要拼接进 assistant 正文）。 */
  content: string;
};

/**
 * `evaluateCompactionNeed()` 的压缩触发评估结果与消息切分方案。
 */
export type CompactionDecision = {
  /** 本次是否应当执行历史压缩。 */
  shouldCompact: boolean;
  /**
   * 触发原因分类：
   * - `"window_overflow"`：未压缩消息条数超出 `historyWindow` 至少 `COMPACTION_MIN_OVERFLOW` 条；
   * - `"token_threshold"`：虽然条数尚未超窗，但估算总 Token 已达到模型上下文上限的 `70%`；
   * - `"manual"`：用户显式触发手动压缩（`force: true`）；
   * - `"none"`：不满足压缩条件或待折叠消息不足 2 条。
   */
  reason: "window_overflow" | "token_threshold" | "manual" | "none";
  /** 需要合并压缩进 `summary_md` 的较早消息切片（连续前缀）。 */
  messagesToFold: CompactableMessage[];
  /** 压缩后继续以原始全文形式保留在活跃窗口中的最近消息切片（连续后缀）。 */
  remainingMessages: CompactableMessage[];
  /** 若本次压缩执行成功，应当更新持久化的新水位线（等于 `messagesToFold` 最后一条的 `seq`）。 */
  newUptoSeq: number;
  /** 待折叠消息切片的估算 Token 数。 */
  estimatedFoldTokens: number;
  /** 当前活跃窗口（基础开销 + 全部未压缩消息）的估算总 Token 数。 */
  estimatedWindowTokens: number;
};

/**
 * `compactConversationHistory()` 执行完成后的产物与观测指标。
 */
export type CompactionResult = {
  /** 合并既有摘要与新折叠消息后的最新 Markdown 摘要正文（已裁剪至 `MAX_SUMMARY_CHARS`）。 */
  summaryMd: string;
  /** 本次压缩覆盖到的最新消息序号（供持久化写入 `session.summary_upto_seq`）。 */
  uptoSeq: number;
  /** 本次新折叠的消息条数。 */
  foldedCount: number;
  /** 是否因 LLM 调用异常或返回空正文而降级为了确定性摘录（对应 `[P-18]`）。 */
  usedFallback: boolean;
  /** 估算净节省的 Token 数（`max(0, 压缩前摘要+折叠消息Token - 压缩后新摘要Token)`）。 */
  savedTokens: number;
  /** 可选，摘要模型网关实测输入 Token 数（降级路径无此值）。 */
  tokensIn?: number;
  /** 可选，摘要模型网关实测输出 Token 数（降级路径无此值）。 */
  tokensOut?: number;
};

/**
 * 评估当前对话会话是否需要触发滚动历史压缩，并计算出精确的「待折叠 / 待保留」切分边界。
 *
 * 3 种触发条件（按优先级依次评估）：
 * 1. **手动强制压缩**（`force: true`）：只要未压缩消息 `>= 3` 条且可折叠 `>= 2` 条即触发，
 *    保留末尾至多 `min(4, floor(n/2))` 条原始消息；
 * 2. **滑动窗口条数溢出**（`window_overflow`）：未压缩消息数超过 `historyWindow` 达到 `COMPACTION_MIN_OVERFLOW`（2 条）；
 * 3. **Token 水位预警**（`token_threshold`）：`(baseOverheadTokens + uncompactedTokens) / contextLimit >= 0.7`，
 *    且未压缩消息至少有 `COMPACTION_KEEP_RECENT + 2` 条（避免消息本身很短但单条超长时把最近刚说完的话压掉）。
 *
 * @param options - 会话消息列表、已有压缩游标、模型上下文上限及可选参数。
 * @returns 包含是否压缩、触发原因及切分切片的决策对象。
 */
export function evaluateCompactionNeed(options: {
  /** 会话中按时间顺序排列的全部历史消息。 */
  messages: CompactableMessage[];
  /** 已完成压缩的历史水位游标（`seq <= existingSummaryUptoSeq` 的消息不再重复压缩）。 */
  existingSummaryUptoSeq?: number;
  /** 当前主对话模型的最大上下文 Token 上限。 */
  contextLimit: number;
  /** 可选，固定提示词基础开销估算（System Prompt + Tools Schema + Skill 索引 + 已有摘要 Token）。 */
  baseOverheadTokens?: number;
  /** 可选，活跃原始消息窗口上限，默认取 `CHAT_HISTORY_WINDOW`（16）。 */
  historyWindow?: number;
  /** 可选，是否为用户主动点击触发的手动压缩。 */
  force?: boolean;
}): CompactionDecision {
  const historyWindow = options.historyWindow ?? CHAT_HISTORY_WINDOW;
  const uptoSeq = Math.max(0, options.existingSummaryUptoSeq ?? 0);
  // 仅考察尚未被压缩游标覆盖的活跃消息
  const uncompacted = options.messages.filter((item) => item.seq > uptoSeq);
  const baseOverhead = Math.max(0, options.baseOverheadTokens ?? 0);
  const uncompactedTokens = uncompacted.reduce(
    (sum, item) => sum + estimateTokens(item.content),
    0,
  );
  const estimatedWindowTokens = baseOverhead + uncompactedTokens;

  // 路径 A：用户显式触发手动压缩（更积极地折叠早期消息，只保留最近至多 4 条）
  if (options.force) {
    const keepCount = Math.min(COMPACTION_MANUAL_KEEP_RECENT, Math.floor(uncompacted.length / 2));
    // 至少要有 3 条未压缩消息且至少折出 2 条（1 轮完整对话）才有压缩意义
    if (uncompacted.length < 3 || uncompacted.length - keepCount < 2) {
      return {
        shouldCompact: false,
        reason: "none",
        messagesToFold: [],
        remainingMessages: uncompacted,
        newUptoSeq: uptoSeq,
        estimatedFoldTokens: 0,
        estimatedWindowTokens,
      };
    }
    const messagesToFold = uncompacted.slice(0, uncompacted.length - keepCount);
    const remainingMessages = uncompacted.slice(uncompacted.length - keepCount);
    const estimatedFoldTokens = messagesToFold.reduce(
      (sum, item) => sum + estimateTokens(item.content),
      0,
    );
    return {
      shouldCompact: true,
      reason: "manual",
      messagesToFold,
      remainingMessages,
      newUptoSeq: messagesToFold[messagesToFold.length - 1]?.seq ?? uptoSeq,
      estimatedFoldTokens,
      estimatedWindowTokens,
    };
  }

  // 路径 B：自动压缩双条件评估（条数超窗 OR Token 占比 >= 70%）
  const overflowCount = Math.max(0, uncompacted.length - historyWindow);
  const tokenRatio = options.contextLimit > 0 ? estimatedWindowTokens / options.contextLimit : 0;

  let reason: CompactionDecision["reason"] = "none";
  if (overflowCount >= COMPACTION_MIN_OVERFLOW) {
    reason = "window_overflow";
  } else if (
    tokenRatio >= COMPACTION_TRIGGER_RATIO &&
    uncompacted.length >= COMPACTION_KEEP_RECENT + 2
  ) {
    reason = "token_threshold";
  }

  if (reason === "none") {
    return {
      shouldCompact: false,
      reason: "none",
      messagesToFold: [],
      remainingMessages: uncompacted,
      newUptoSeq: uptoSeq,
      estimatedFoldTokens: 0,
      estimatedWindowTokens,
    };
  }

  // 计算保留尾部条数：通常保留 8 条；若调用方配了很小的 historyWindow，动态缩窄但不少于 4 条
  const keepRecent = Math.min(COMPACTION_KEEP_RECENT, Math.max(4, historyWindow - 4));
  const foldEnd = Math.max(0, uncompacted.length - keepRecent);
  // 防抖保护：如果切分后待折叠不足 2 条，放弃本次压缩避免无谓调用模型
  if (foldEnd < 2) {
    return {
      shouldCompact: false,
      reason: "none",
      messagesToFold: [],
      remainingMessages: uncompacted,
      newUptoSeq: uptoSeq,
      estimatedFoldTokens: 0,
      estimatedWindowTokens,
    };
  }

  const messagesToFold = uncompacted.slice(0, foldEnd);
  const remainingMessages = uncompacted.slice(foldEnd);
  const estimatedFoldTokens = messagesToFold.reduce(
    (sum, item) => sum + estimateTokens(item.content),
    0,
  );
  return {
    shouldCompact: true,
    reason,
    messagesToFold,
    remainingMessages,
    newUptoSeq: messagesToFold[messagesToFold.length - 1]?.seq ?? uptoSeq,
    estimatedFoldTokens,
    estimatedWindowTokens,
  };
}

/**
 * 滚动摘要压缩专用的系统提示词。
 *
 * 工程意图：
 * 1. 强制原样保留不可模糊化的业务实体标识（需求编号、UUID、仓库别名、分支、代码坐标），避免压缩后模型开始编造 ID；
 * 2. 强制保留动作卡片执行终态，防止后续对话重复提议已创建好的实体；
 * 3. 固定 4 个 `###` 标题，不仅提升可读性，也与 `long-term-memory.ts` 中的 `extractDurableMemoriesFromCompaction()` 标题解析规则对齐。
 */
const COMPACTION_SYSTEM_PROMPT = [
  "你是研发协作助手的「会话上下文压缩器」。请将既有历史摘要与新滑出窗口的对话记录，合并压缩为一份紧凑、高保真的简体中文结构化记忆（Markdown），供后续对话无缝续接。",
  "严格遵守：",
  "1. 保留所有真实业务标识原样（需求编号如 #35001 / D-001、Workspace slug、仓库别名、分支名、版本号、发布日期、UUID、文件路径与代码行号坐标）。",
  "2. 保留已确认或已执行的操作卡片状态（成功/失败/取消及产出 ID），严禁遗漏已经创建或修改的实体。",
  "3. 去掉客套话、重复试探和冗长过程，总字数控制在 900 字以内。",
  "4. 固定按以下 4 节输出（无内容的小节可写「无」）：",
  "   - `### 核心实体与上下文`",
  "   - `### 已完成决策与操作`",
  "   - `### 关键代码/审查结论`",
  "   - `### 待跟进事项`",
].join("\n");

/**
 * 确定性降级摘录生成器（对应 `[P-18]`）。
 *
 * 当 `compact` 模型超时、鉴权失败、限流或返回空正文时调用：
 * - 截断保留既有摘要前 `1400` 字符；
 * - 将待折叠消息的末尾至多 12 条压平为单行（每条截断至 220 字符）附加为摘录列表；
 * - 整体硬裁剪在 `MAX_SUMMARY_CHARS` 以内，保证无 LLM 依赖即可 100% 产出可用摘要且不阻断主对话。
 *
 * @param previousSummary - 此前已持久化的历史摘要文本。
 * @param messagesToFold - 本次滑出窗口需要折叠的消息列表。
 * @returns 降级拼接生成的 Markdown 摘要文本。
 */
export function buildExtractiveFallbackSummary(
  previousSummary: string,
  messagesToFold: CompactableMessage[],
): string {
  const lines: string[] = [];
  if (previousSummary.trim()) {
    lines.push(previousSummary.trim().slice(0, 1400), "");
  }
  lines.push("### 早期对话摘录（降级提取）");
  for (const msg of messagesToFold.slice(-12)) {
    const roleLabel = msg.role === "user" ? "用户" : "助手";
    const compact = msg.content.replace(/\s+/g, " ").trim().slice(0, 220);
    if (compact) lines.push(`- [#${msg.seq} ${roleLabel}] ${compact}`);
  }
  return lines.join("\n").slice(0, MAX_SUMMARY_CHARS);
}

/**
 * 执行一轮带确定性降级兜底的滚动历史压缩（对应 `[P-18]`）。
 *
 * 核心保障：
 * - 输入拼接受到 `MAX_COMPACT_INPUT_CHARS`（36KB）与单条消息 `2400` 字符的双重上限保护，防止极端长贴撑爆压缩模型；
 * - 使用低温度 `temperature: 0.1` 与 `45_000ms` 超时保证事实保真与响应收敛；
 * - 若模型调用抛错或返回空串，自动切换至 `buildExtractiveFallbackSummary()` 并向 X-Ray 透视台发送 `P-18_compaction_fallback` 护栏事件，
 *   确保主对话回合永远不会因后台压缩失败而中断。
 *
 * @param options - 摘要模型配置、历史摘要、待折叠消息、可选取消信号与飞行记录仪。
 * @returns 包含新摘要文本、最新 `uptoSeq` 水位、降级标记与节省 Token 数的压缩结果。
 */
export async function compactConversationHistory(options: {
  /** 负责摘要任务的 LLM 配置（通常由 `model-router.ts` 解析 `"compact"` 角色得到）。 */
  settings: AiSettings;
  /** 此前已保存的滚动摘要（首次压缩时为空串）。 */
  previousSummary: string;
  /** 本次需要合并进摘要的新滑出消息切片（按 `seq` 升序）。 */
  messagesToFold: CompactableMessage[];
  /** 可选，外部取消信号。 */
  signal?: AbortSignal;
  /** 可选，X-Ray 飞行记录仪，用于在降级时写入 `P-18_compaction_fallback` 护栏事件。 */
  recorder?: FlightRecorder;
  /** 可选，关联的 Agent 标识，默认 `"main"`。 */
  agentId?: string;
}): Promise<CompactionResult> {
  const uptoSeq = options.messagesToFold[options.messagesToFold.length - 1]?.seq ?? 0;
  // 计算压缩前原始占用（旧摘要 + 待折叠全部原始消息），用于后续衡量压缩收益 `savedTokens`
  const beforeTokens =
    estimateTokens(options.previousSummary) +
    options.messagesToFold.reduce((sum, item) => sum + estimateTokens(item.content), 0);

  // 组装送入摘要模型的合并上下文：先放旧摘要，再顺序拼接待折叠消息直至触达 36KB 上限
  const transcriptParts: string[] = [];
  if (options.previousSummary.trim()) {
    transcriptParts.push("【既有历史压缩记忆】", options.previousSummary.trim(), "");
  }
  transcriptParts.push("【待合并压缩的新增早期消息】");
  let usedChars = transcriptParts.join("\n").length;
  for (const msg of options.messagesToFold) {
    // 单条消息截断至 2400 字符，避免单篇大代码块/长报告挤占掉其余消息的输入预算
    const chunk = `[#${msg.seq} ${msg.role === "user" ? "User" : "Assistant"}]\n${msg.content.slice(0, 2400)}\n`;
    if (usedChars + chunk.length > MAX_COMPACT_INPUT_CHARS) break;
    transcriptParts.push(chunk);
    usedChars += chunk.length;
  }

  let summaryMd = "";
  let usedFallback = false;
  let tokensIn: number | undefined;
  let tokensOut: number | undefined;

  try {
    const completion = await completeChat(
      options.settings,
      [
        { role: "system", content: COMPACTION_SYSTEM_PROMPT },
        { role: "user", content: transcriptParts.join("\n") },
      ],
      45_000,
      { temperature: 0.1, signal: options.signal },
    );
    summaryMd = completion.content.trim().slice(0, MAX_SUMMARY_CHARS);
    tokensIn = completion.tokensIn;
    tokensOut = completion.tokensOut;
    // 防御模型仅输出 reasoning_content 或空正文导致摘要被清空
    if (!summaryMd) {
      usedFallback = true;
      summaryMd = buildExtractiveFallbackSummary(options.previousSummary, options.messagesToFold);
    }
  } catch (failure) {
    // 遵循 [P-18]：吞下压缩模型瞬态/配置异常并切到确定性摘录，同时落盘透视台护栏事件留痕
    usedFallback = true;
    summaryMd = buildExtractiveFallbackSummary(options.previousSummary, options.messagesToFold);
    options.recorder?.emit({
      agentId: options.agentId || "main",
      source: {
        file: "frontend/client/runtime/ai/compaction.ts",
        fn: "compactConversationHistory",
      },
      kind: "guardrail_event",
      title: "会话自动压缩模型调用失败，已降级为确定性摘录",
      data: {
        rule: "P-18_compaction_fallback",
        error: failure instanceof Error ? failure.message : String(failure),
        foldedCount: options.messagesToFold.length,
        uptoSeq,
      },
    });
  }

  const afterTokens = estimateTokens(summaryMd);
  const savedTokens = Math.max(0, beforeTokens - afterTokens);
  return {
    summaryMd,
    uptoSeq,
    foldedCount: options.messagesToFold.length,
    usedFallback,
    savedTokens,
    ...(tokensIn !== undefined ? { tokensIn } : {}),
    ...(tokensOut !== undefined ? { tokensOut } : {}),
  };
}

/**
 * 将压缩摘要包装为带权威优先级声明的上下文注入块，供拼入主对话 System/History Prompt。
 *
 * 显式声明「若与后续最新消息冲突，以最新消息为准」，防止旧摘要中已过期的状态（例如需求后续被修改或排期变更）
 * 覆盖掉用户最近几轮刚刚下达的新指令。
 *
 * @param summaryMd - 压缩后的 Markdown 摘要正文。
 * @param uptoSeq - 摘要已覆盖到的消息序号上限。
 * @returns 格式化后的注入文本块；摘要为空时返回空串。
 */
export function formatCompactedMemoryBlock(summaryMd: string, uptoSeq: number): string {
  const trimmed = summaryMd.trim();
  if (!trimmed) return "";
  return [
    `[早期会话压缩记忆（已覆盖第 1～${uptoSeq} 条历史消息；若与后续最新消息冲突，以最新消息为准）]`,
    trimmed,
  ].join("\n");
}
