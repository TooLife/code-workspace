/**
 * @module runtime/ai/vision-analyzer
 * @description 一次性视觉模型图片解析器（Vision-to-Text Bridge），产出持久化可复用的 `vision_summary`。
 */
import {
  MAX_VISION_SUMMARY_CHARS,
  registerImageMetaForDataUrl,
  type HydratedImageAttachment,
} from "./attachments.ts";
import type { FlightRecorder } from "./flight-recorder.ts";
import { completeChat, type AiSettings, type ChatMessage } from "./llm-client.ts";
import { emitLlmWireRequest, emitLlmWireResponse } from "./wire-helpers.ts";

const VISION_EXTRACT_SYSTEM_PROMPT = [
  "你是研发协作助手的「图片视觉解析器」。请将用户上传的截图或图片忠实提取为紧凑、高保真的简体中文结构化文字描述，供后续多轮对话、代码排查、需求起草与历史记忆复用。",
  "严格遵守：",
  "1. 忠实客观提取图面可见事实，严禁编造或脑补图中不存在的路径、代码或业务结论。",
  "2. 完整保留关键原文：报错类名/异常栈/错误码、接口 URL、SQL/表字段名、代码文件名/符号名、页面标题/按钮/表单字段、数字与状态标识。",
  "3. 去掉客套话，总长度控制在 800 字以内，按以下紧凑结构输出：",
  "   - **图片类型与主体**：一句话概括这是什么截图（报错日志 / 页面 UI / 原型图 / 架构图 / 数据库等）",
  "   - **关键文字与代码原文**：逐字摘录核心文本、报错栈、接口/字段或配置信息",
  "   - **界面结构与重点标注**：描述布局层级、高亮红框、状态异常或关键流程关系",
].join("\n");

/**
 * 调用视觉模型对单张图片进行一次性结构化解析，产出可持久化复用的 `vision_summary`。
 */
export async function analyzeImageAttachment(options: {
  settings: AiSettings;
  attachment: HydratedImageAttachment;
  signal?: AbortSignal;
  recorder?: FlightRecorder;
  agentId?: string;
  round?: number;
}): Promise<{ summary: string; model: string; tokensIn?: number; tokensOut?: number }> {
  const { settings, attachment, signal, recorder } = options;
  const agentId = options.agentId || "vision";
  const round = options.round ?? 1;
  registerImageMetaForDataUrl(attachment.dataUrl, attachment);
  const dims =
    attachment.width > 0 && attachment.height > 0
      ? `${attachment.width}×${attachment.height}`
      : attachment.mime_type;
  const messages: ChatMessage[] = [
    { role: "system", content: VISION_EXTRACT_SYSTEM_PROMPT },
    {
      role: "user",
      content: [
        {
          type: "text",
          text: `请客观提取图片「${attachment.filename}」（${dims}）中的全部关键信息。`,
        },
        {
          type: "image_url",
          image_url: {
            url: attachment.dataUrl,
            detail: attachment.detail || "auto",
          },
        },
      ],
    },
  ];
  const source = {
    file: "frontend/client/runtime/ai/vision-analyzer.ts",
    fn: "analyzeImageAttachment",
  };
  const completion = await completeChat(settings, messages, 45_000, {
    temperature: 0.1,
    max_tokens: 1200,
    signal,
    onWireRequest: (req) =>
      emitLlmWireRequest(
        recorder,
        {
          agentId,
          round,
          source,
          title: `视觉解析图片 · ${attachment.filename}`,
          extraData: { attachmentId: attachment.id, role: "vision" },
        },
        req,
      ),
    onWireResponse: (res) =>
      emitLlmWireResponse(
        recorder,
        {
          agentId,
          round,
          source,
          title: `视觉解析响应 · ${attachment.filename}（HTTP ${res.status}）`,
        },
        res,
      ),
  });
  return {
    summary: completion.content.trim().slice(0, MAX_VISION_SUMMARY_CHARS),
    model: settings.model,
    ...(completion.tokensIn !== undefined ? { tokensIn: completion.tokensIn } : {}),
    ...(completion.tokensOut !== undefined ? { tokensOut: completion.tokensOut } : {}),
  };
}
