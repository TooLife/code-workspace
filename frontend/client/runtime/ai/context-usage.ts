/**
 * @module runtime/ai/context-usage
 * @description AI Agent 上下文窗口与 Token 预算基础工具模块。
 *
 * 在 `runtime/ai/` 架构中的定位：
 * - 为主对话（`chat-agent.ts`）、子循环（`agent-loop.ts`）、上下文压缩（`compaction.ts`）、
 *   飞行记录仪（`wire-helpers.ts`）以及 `/local/agent/context-meta` 接口提供统一的上下文容量识别与离线 Token 估算能力。
 * - 对应《Agent 工程风险与踩坑台账》中的 `[P-02]`（多仓重型分析上下文隔离与 Token 可观测性）。
 *
 * 设计约束：
 * - 零外部原生依赖（不引入 tiktoken/wasm 等原生绑定），保证 macOS 与 Windows 双端客户端均可开箱即用。
 * - 当 LLM 网关返回真实 `usage` 时由调用方优先采用实测值；缺失 `usage` 或请求发送前预估时统一回退到本模块的 `estimateTokens()`。
 */

import type { ChatImageDetail, ChatMessageContent } from "./llm-client.ts";

/**
 * 主对话最近保留的原始消息滑动窗口条数（单位：消息条数，包含 user 与 assistant 消息）。
 *
 * 工程权衡（对应 `[P-02]`）：
 * - 限制主对话直接送入模型的原始历史长度，防止多轮对话后 Prompt 无限膨胀挤爆上下文窗口；
 * - 超过窗口的更早历史由 `compaction.ts` 压缩为结构化摘要块（`summary_md`）接续注入，而非直接丢弃。
 */
export const CHAT_HISTORY_WINDOW = 16;

/**
 * 模型上下文窗口上限的解析结果。
 */
export type ContextLimitInfo = {
  /** 解析得到的模型最大上下文 Token 上限（例如 `128_000`、`200_000`、`1_000_000`）。 */
  limit: number;
  /**
   * 上限来源标记：
   * - `"known_model"`：命中内置主流模型正则表，或从模型名称中的 `NNN k` 后缀解析得到；
   * - `"default"`：未识别到具体模型规格，回退至保守默认值 `128_000`。
   */
  source: "known_model" | "default";
};

/**
 * 主流模型家族与上下文窗口上限（Token 数）的有序正则映射表。
 *
 * 注意匹配顺序极其关键（从更具体的版本前缀到宽泛的家族名依次匹配）：
 * - 例如 `qwen3`（256k）必须排在通用 `qwen`（128k）之前；
 * - `glm-5`（200k）必须排在 `glm-4`（128k）之前；
 * - `gpt-4.1`（1M）与 `gpt-5`（256k）必须排在 `gpt-4o` / `gpt-4-turbo`（128k）之前；
 * 否则宽泛正则会抢先命中，导致高容量模型被低估并过早触发自动 Compaction。
 */
const MODEL_CONTEXT_LIMITS: Array<{ match: RegExp; limit: number }> = [
  { match: /\bgemini[-_ ]?(?:2\.5|2\.0|1\.5)\b/i, limit: 1_000_000 },
  { match: /\bgpt[-_ ]?4\.1\b/i, limit: 1_000_000 },
  { match: /\bqwen3\b/i, limit: 256_000 },
  { match: /\bkimi\b|moonshot[-_ ]?v1[-_ ]?256k/i, limit: 256_000 },
  { match: /\bglm[-_ ]?5/i, limit: 200_000 },
  { match: /\bclaude\b/i, limit: 200_000 },
  { match: /\bo[134](?:[-_ ]mini|[-_ ]pro)?\b/i, limit: 200_000 },
  { match: /\bgpt[-_ ]?5/i, limit: 256_000 },
  { match: /\bgpt[-_ ]?4o\b/i, limit: 128_000 },
  { match: /\bgpt[-_ ]?4[-_ ]?turbo\b/i, limit: 128_000 },
  { match: /\bglm[-_ ]?4/i, limit: 128_000 },
  { match: /\bdeepseek\b/i, limit: 128_000 },
  { match: /\bqwen/i, limit: 128_000 },
  { match: /\bdoubao\b/i, limit: 128_000 },
  { match: /\bllama[-_ ]?3\.[123]/i, limit: 128_000 },
];

/**
 * 根据模型标识字符串推断其最大上下文窗口 Token 上限。
 *
 * 解析优先级：
 * 1. 空字符串：直接回退到 `128_000`（`source: "default"`）；
 * 2. 内置正则表 `MODEL_CONTEXT_LIMITS` 顺序匹配（命中即返回 `source: "known_model"`）；
 * 3. 兜底提取模型名中显式标注的容量后缀（如 `custom-model-32k`、`foo-64k`，限定在 `4k ~ 2048k` 合理区间，避免把无关数字误判为上下文）；
 * 4. 仍无法识别时回退到现代主流模型的通用基线 `128_000`（`source: "default"`）。
 *
 * 注：若用户在自定义模型配置（`AiModelProfile.contextLimit`）里手动覆写了上下文上限，
 * 由上层路由层优先使用覆写值，不再覆盖本函数的通用推断逻辑。
 *
 * @param model - 模型 ID 或名称（如 `"gpt-4o"`、`"deepseek-chat"`、`"moonshot-v1-32k"`）。
 * @returns 上下文上限及来源标记。
 */
export function resolveModelContextLimit(model: string): ContextLimitInfo {
  const normalized = (model || "").trim();
  if (!normalized) return { limit: 128_000, source: "default" };

  // 优先按有序模型家族正则表匹配（具体版本号在前，宽泛家族名在后）
  for (const entry of MODEL_CONTEXT_LIMITS) {
    if (entry.match.test(normalized)) {
      return { limit: entry.limit, source: "known_model" };
    }
  }

  // 次选：识别模型名称中自带的 `XXk` 容量标识（如 `32k`、`64k`、`128k`），
  // 通过 `[4, 2048]` 范围过滤防止把版本号或参数规模（如 `7b`、`2025`）误识别。
  const explicitK = normalized.match(/\b(\d{2,4})k\b/i);
  if (explicitK) {
    const parsed = Number(explicitK[1]);
    if (Number.isFinite(parsed) && parsed >= 4 && parsed <= 2048) {
      return { limit: parsed * 1000, source: "known_model" };
    }
  }

  // 无法识别时回退到 128k 默认窗口
  return { limit: 128_000, source: "default" };
}

/**
 * 对中英文混排、JSON 结构化报文与源代码文本进行轻量级近似 BPE Token 数量估算。
 *
 * 估算模型与误差特征：
 * - 不依赖原生分词器绑定（如 tiktoken/WASM），在 OpenAI / GLM / Claude / DeepSeek 等主流 BPE 分词器下
 *   与真实 Token 数的偏差通常控制在 ~10% 以内，足以满足预算熔断、Compaction 触发阈值与前端进度条展示。
 * - 按字符类别分桶加权：
 *   1. CJK 统一表意文字（`0x4e00~0x9fff`、扩展 A `0x3400~0x4dbf`）、中日韩标点（`0x3000~0x303f`）及全角字符（`0xff00~0xffef`）：
 *      现代多语种 BPE 中平均约 `0.85 token / 字符`（常见双字词常合并为单 token，生僻字拆分为 1~2 token）；
 *   2. 空白符（空格 `32`、LF `10`、CR `13`、Tab `9`）：
 *      在缩进代码和格式化 JSON 中常被 BPE 合并为长空白 token，折算系数 `1 / 4.5`；
 *   3. 其余 ASCII/拉丁字母、数字、代码符号与 JSON 标点：
 *      英文单词约 4 字符/token，但代码符号与 JSON 引号较密，综合取保守折算系数 `1 / 3.7`。
 *
 * @param text - 待估算的原始字符串。
 * @returns 估算的 Token 数量；空串返回 `0`，非空串至少返回 `1`。
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let whitespace = 0;
  let other = 0;
  // 使用单趟 charCodeAt 扫描而非正则全局匹配，避免大报文（数十 KB）产生临时匹配数组与 GC 压力
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    } else if (code === 32 || code === 10 || code === 13 || code === 9) {
      whitespace += 1;
    } else {
      other += 1;
    }
  }
  // 向上取整并保证任何非空文本至少计 1 token，防止短文本被估算为 0 干扰预算累计
  return Math.max(1, Math.ceil(cjk * 0.85 + other / 3.7 + whitespace / 4.5));
}

/**
 * 按 OpenAI Vision 分片计费模型估算单张图片消耗的 Token 数（对应 `[P-23]`，避免误把 base64 字符串当文本算成数十万 Token）。
 *
 * 规则：
 * - `detail === "low"`：固定 `85` tokens；
 * - `detail === "auto" | "high"`：若提供有效宽高，先等比缩放到 `2048×2048` 内、再将短边缩至 `<= 768`，
 *   按 `512×512` tile 计 `tiles * 170 + 85`；未知尺寸保守估算 `765` tokens（约 2×2 tile）。
 */
export function estimateImageTokens(
  width?: number,
  height?: number,
  detail: ChatImageDetail = "auto",
): number {
  if (detail === "low") return 85;
  const w = typeof width === "number" && Number.isFinite(width) && width > 0 ? width : 0;
  const h = typeof height === "number" && Number.isFinite(height) && height > 0 ? height : 0;
  if (!w || !h) return 765;
  let scaledW = w;
  let scaledH = h;
  if (scaledW > 2048 || scaledH > 2048) {
    const ratio = 2048 / Math.max(scaledW, scaledH);
    scaledW *= ratio;
    scaledH *= ratio;
  }
  const shortSide = Math.min(scaledW, scaledH);
  if (shortSide > 768) {
    const ratio = 768 / shortSide;
    scaledW *= ratio;
    scaledH *= ratio;
  }
  const tiles = Math.max(1, Math.ceil(scaledW / 512) * Math.ceil(scaledH / 512));
  return tiles * 170 + 85;
}

/**
 * 估算单条消息 `content`（纯文本或多模态 `ChatMessageContentPart[]`）消耗的近似 Token 数。
 */
export function estimateChatMessageContentTokens(
  content: ChatMessageContent,
  metaLookup?: (url: string) => { width?: number; height?: number } | undefined,
): number {
  if (typeof content === "string") return estimateTokens(content);
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const part of content) {
    if (part.type === "text") {
      total += estimateTokens(part.text);
    } else if (part.type === "image_url") {
      const detail = part.image_url?.detail ?? "auto";
      const meta =
        (part.image_url as { _meta?: { width?: number; height?: number } })._meta ??
        metaLookup?.(part.image_url?.url || "");
      total += estimateImageTokens(meta?.width, meta?.height, detail);
    }
  }
  return total;
}

/**
 * 估算发往 `/v1/chat/completions` 的完整请求体 Token 数（含 `tools` 与多模态图片），
 * 防止把 `data:image/...;base64,...` 误当成普通字符统计。
 */
export function estimateChatRequestBodyTokens(
  body: Record<string, unknown>,
  metaLookup?: (url: string) => { width?: number; height?: number } | undefined,
): number {
  const { messages, ...rest } = body;
  let total = estimateTokens(JSON.stringify(rest));
  if (Array.isArray(messages)) {
    for (const rawMsg of messages) {
      if (!rawMsg || typeof rawMsg !== "object") continue;
      const msg = rawMsg as { content?: unknown; [k: string]: unknown };
      const { content, ...msgRest } = msg;
      total += estimateTokens(JSON.stringify(msgRest));
      if (typeof content === "string" || Array.isArray(content)) {
        total += estimateChatMessageContentTokens(content as ChatMessageContent, metaLookup);
      }
    }
  }
  return total;
}
