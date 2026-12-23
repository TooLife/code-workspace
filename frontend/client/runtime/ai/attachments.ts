/**
 * @module runtime/ai/attachments
 * @description 多模态对话图片附件纯数据结构、历史文本格式化与持久化折叠/水合工具（纯底层叶模块，无上层或 wire-helpers 依赖）。
 *
 * 对应《Agent 工程风险与踩坑台账》中的 `[P-23]`：
 * - 通过 dataUrl 元信息映射 + 落盘折叠为 `attachment://<id>`，保证发往 LLM 的 JSON 100% 符合标准 OpenAI 协议，
 *   同时避免 FlightRecorder JSONL 与 StateGraph Checkpointer 重复落盘兆字节 base64 字符串或被 64KB 截断损坏；
 * - 视觉解析结果持久化到 `chat_attachments.vision_summary`，同一张图只解析一次，历史旧图与 Compaction 直接复用文字描述。
 */
import {
  type ChatImageDetail,
  type ChatMessage,
  type ChatMessageContent,
  type ChatMessageContentPart,
} from "./llm-client.ts";

export const ATTACHMENT_URL_PREFIX = "attachment://";
export const MAX_VISION_SUMMARY_CHARS = 3_000;
export const DEFAULT_IMAGE_ONLY_PROMPT = "请结合附带的图片内容进行分析与回答。";

export type ChatAttachmentMeta = {
  id: string;
  session_id?: string | null;
  message_id?: string | null;
  filename: string;
  mime_type: string;
  size_bytes: number;
  width: number;
  height: number;
  vision_summary?: string;
  vision_model?: string;
  vision_analyzed_at?: string | null;
  url: string;
  created_at?: string;
};

export type HydratedImageAttachment = ChatAttachmentMeta & {
  dataUrl: string;
  detail: ChatImageDetail;
};

export type FoldedImageMeta = {
  attachmentId?: string;
  filename?: string;
  mimeType?: string;
  width?: number;
  height?: number;
  sizeBytes?: number;
  base64Chars?: number;
};

type ImageUrlPartWithMeta = {
  type: "image_url";
  image_url: {
    url: string;
    detail?: ChatImageDetail;
    _meta?: FoldedImageMeta;
  };
};

const imageMetaByDataUrl = new Map<string, ChatAttachmentMeta>();
const MAX_IMAGE_META_CACHE = 256;

export function registerImageMetaForDataUrl(dataUrl: string, meta: ChatAttachmentMeta): void {
  if (!dataUrl || !meta?.id) return;
  if (imageMetaByDataUrl.size >= MAX_IMAGE_META_CACHE) {
    const oldest = imageMetaByDataUrl.keys().next().value;
    if (oldest) imageMetaByDataUrl.delete(oldest);
  }
  imageMetaByDataUrl.set(dataUrl, meta);
}

export function lookupImageMetaByUrl(url: string): ChatAttachmentMeta | undefined {
  return imageMetaByDataUrl.get(url);
}

export function extractFoldedAttachmentId(url: string): string | null {
  if (!url || !url.startsWith(ATTACHMENT_URL_PREFIX)) return null;
  const id = url.slice(ATTACHMENT_URL_PREFIX.length).trim();
  return id || null;
}

/**
 * 构造发往 OpenAI 兼容网关的用户消息内容：
 * - 无图片时严格返回纯 `string`（确保不支持数组形态的精简网关 100% 兼容）；
 * - 有图片时返回 `[text, image_url...]` 多模态数组，纯图无文字时仅在模型入参补默认指令，不污染落库正文。
 */
export function buildUserMultimodalContent(
  text: string,
  images: HydratedImageAttachment[],
  options?: { foldToAttachmentRef?: boolean },
): ChatMessageContent {
  if (!images.length) return text;
  const effectiveText = text.trim() ? text : DEFAULT_IMAGE_ONLY_PROMPT;
  const parts: ChatMessageContentPart[] = [{ type: "text", text: effectiveText }];
  for (const img of images) {
    if (img.dataUrl) {
      registerImageMetaForDataUrl(img.dataUrl, img);
    }
    if (options?.foldToAttachmentRef && img.id) {
      parts.push({
        type: "image_url",
        image_url: {
          url: `${ATTACHMENT_URL_PREFIX}${img.id}`,
          detail: img.detail,
        },
      });
    } else {
      parts.push({
        type: "image_url",
        image_url: {
          url: img.dataUrl,
          detail: img.detail,
        },
      });
    }
  }
  return parts;
}

function formatAttachmentDimensionLabel(
  att: Pick<ChatAttachmentMeta, "filename" | "width" | "height">,
): string {
  const dims = att.width > 0 && att.height > 0 ? ` (${att.width}×${att.height})` : "";
  return `${att.filename || "image"}${dims}`;
}

/**
 * 将附件列表格式化为轻量占位文本（用于缺失 vision_summary 的早期历史图兜底）。
 */
export function formatAttachmentPlaceholder(attachments: ChatAttachmentMeta[]): string {
  if (!attachments.length) return "";
  return attachments.map((att) => `[历史图片：${formatAttachmentDimensionLabel(att)}]`).join("\n");
}

/**
 * 将历史或前置解析得到的 `vision_summary` 格式化为高保真结构化文本块，
 * 供历史窗口复用、独立 `vision` 角色桥接与滚动压缩（Compaction）直接消费，零重复解析。
 */
export function formatAttachmentVisionText(
  attachments: ChatAttachmentMeta[],
  options?: { maxCharsPerImage?: number; label?: "历史图片" | "用户附带图片" },
): string {
  if (!attachments.length) return "";
  const label = options?.label ?? "历史图片";
  const maxChars = options?.maxCharsPerImage ?? MAX_VISION_SUMMARY_CHARS;
  const blocks: string[] = [];
  for (const att of attachments) {
    const header = formatAttachmentDimensionLabel(att);
    const summary = (att.vision_summary || "").trim();
    if (summary) {
      const clipped = summary.length > maxChars ? `${summary.slice(0, maxChars)}…` : summary;
      const modelTag = att.vision_model ? ` · ${att.vision_model}` : "";
      blocks.push(`[${label}：${header} · 视觉解析${modelTag}]\n${clipped}`);
    } else {
      blocks.push(`[${label}：${header}]`);
    }
  }
  return blocks.join("\n\n");
}

/**
 * 将消息数组中的 `data:image/...;base64,...` 折叠为轻引用 `attachment://<id>`（附 `_meta` 元信息），
 * 用于 FlightRecorder JSONL 落盘与 StateGraph Checkpointer 持久化，避免磁盘膨胀与 64KB 截断损坏。
 */
export function foldMessagesImagesForPersistence(
  messages: ChatMessage[],
  metaById?: Map<string, ChatAttachmentMeta>,
): ChatMessage[] {
  return messages.map((msg) => {
    if (!Array.isArray(msg.content)) return msg;
    const foldedParts: ChatMessageContentPart[] = msg.content.map((part) => {
      if (part.type !== "image_url") return part;
      const rawUrl = part.image_url?.url || "";
      const detail = part.image_url?.detail ?? "auto";
      const foldedId = extractFoldedAttachmentId(rawUrl);
      if (foldedId) {
        const meta = metaById?.get(foldedId);
        const existingMeta = (part as ImageUrlPartWithMeta).image_url._meta;
        const resolvedMeta: FoldedImageMeta = {
          attachmentId: foldedId,
          ...(meta
            ? {
                filename: meta.filename,
                mimeType: meta.mime_type,
                width: meta.width,
                height: meta.height,
                sizeBytes: meta.size_bytes,
              }
            : existingMeta),
        };
        const foldedPart: ImageUrlPartWithMeta = {
          type: "image_url",
          image_url: {
            url: `${ATTACHMENT_URL_PREFIX}${foldedId}`,
            detail,
            _meta: resolvedMeta,
          },
        };
        return foldedPart;
      }
      if (rawUrl.startsWith("data:")) {
        const meta = lookupImageMetaByUrl(rawUrl);
        const mimeMatch = /^data:([^;,]+);base64,/i.exec(rawUrl);
        const mimeType = meta?.mime_type || mimeMatch?.[1] || "image/png";
        const commaIdx = rawUrl.indexOf(",");
        const base64Chars = commaIdx >= 0 ? rawUrl.length - commaIdx - 1 : rawUrl.length;
        const targetUrl = meta?.id
          ? `${ATTACHMENT_URL_PREFIX}${meta.id}`
          : `inline-image://${mimeType};base64_omitted`;
        const foldedMeta: FoldedImageMeta = {
          ...(meta?.id ? { attachmentId: meta.id } : {}),
          ...(meta?.filename ? { filename: meta.filename } : {}),
          mimeType,
          ...(meta?.width ? { width: meta.width } : {}),
          ...(meta?.height ? { height: meta.height } : {}),
          ...(meta?.size_bytes ? { sizeBytes: meta.size_bytes } : {}),
          base64Chars,
        };
        const foldedPart: ImageUrlPartWithMeta = {
          type: "image_url",
          image_url: {
            url: targetUrl,
            detail,
            _meta: foldedMeta,
          },
        };
        return foldedPart;
      }
      return part;
    });
    return { ...msg, content: foldedParts };
  });
}

/**
 * 将折叠态 `attachment://<id>` 还原为发往 LLM 网关的标准 `data:image/...;base64,...`（且剥离内部 `_meta` 字段），
 * 若某附件已不可读则平滑降级为文本占位，避免阻塞断点续跑。
 */
export async function hydrateFoldedMessages(
  messages: ChatMessage[],
  loader: (
    attachmentId: string,
    detail: ChatImageDetail,
  ) => Promise<HydratedImageAttachment | null>,
): Promise<ChatMessage[]> {
  const result: ChatMessage[] = [];
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) {
      result.push(msg);
      continue;
    }
    const nextParts: ChatMessageContentPart[] = [];
    for (const part of msg.content) {
      if (part.type !== "image_url") {
        nextParts.push(part);
        continue;
      }
      const rawUrl = part.image_url?.url || "";
      const detail = part.image_url?.detail ?? "auto";
      const attId = extractFoldedAttachmentId(rawUrl);
      if (!attId) {
        nextParts.push({
          type: "image_url",
          image_url: { url: rawUrl, ...(detail ? { detail } : {}) },
        });
        continue;
      }
      const hydrated = await loader(attId, detail);
      if (hydrated && hydrated.dataUrl) {
        registerImageMetaForDataUrl(hydrated.dataUrl, hydrated);
        nextParts.push({
          type: "image_url",
          image_url: {
            url: hydrated.dataUrl,
            detail: hydrated.detail,
          },
        });
      } else {
        const meta = (part as ImageUrlPartWithMeta).image_url._meta;
        const name = meta?.filename || attId;
        nextParts.push({
          type: "text",
          text: `[图片未能读取：${name}]`,
        });
      }
    }
    const hasImages = nextParts.some((p) => p.type === "image_url");
    if (!hasImages) {
      const mergedText = nextParts
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join("\n");
      result.push({ ...msg, content: mergedText });
    } else {
      result.push({ ...msg, content: nextParts });
    }
  }
  return result;
}

const KNOWN_TEXT_ONLY_MODEL_RE =
  /^(?:deepseek-(?:chat|reasoner|coder)|qwen(?:\d+(?:\.\d+)?)?-coder|codestral|starcoder|gpt-3\.5)/i;

/**
 * 温和识别明显属于纯文本代码/推理家族的模型名（仅用于前端非阻断轻提示，不用于硬拦截请求）。
 */
export function isLikelyTextOnlyModel(model: string): boolean {
  const trimmed = (model || "").trim();
  if (!trimmed) return false;
  if (/vl|vision|omni|gpt-4o|gpt-4\.1|gpt-5|claude|gemini|glm-4v|glm-4\.5v/i.test(trimmed)) {
    return false;
  }
  return KNOWN_TEXT_ONLY_MODEL_RE.test(trimmed);
}
