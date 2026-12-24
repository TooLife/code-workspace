import { apiJson } from "./agent-action-executor.ts";
import { clientBackendFetch } from "./api-client.ts";
import {
  analyzeImageAttachment,
  buildUserMultimodalContent,
  formatAttachmentVisionText,
  registerImageMetaForDataUrl,
  type AiSettings,
  type ChatAgentStep,
  type ChatAttachmentMeta,
  type ChatImageDetail,
  type ChatMessageContent,
  type FlightRecorder,
  type HydratedImageAttachment,
  type ResolvedAiRoute,
} from "./runtime/index.ts";

export const MAX_TURN_ATTACHMENTS = 5;
const INFLIGHT_VISION_WAIT_MS = 3_000;
const FALLBACK_HISTORY_IMAGE_LIMIT = 3;

export function sanitizeAttachmentIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const cleaned: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const id = item.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    cleaned.push(id);
    if (cleaned.length >= MAX_TURN_ATTACHMENTS) break;
  }
  return cleaned;
}

export function isDistinctVisionRoute(
  visionRoute: ResolvedAiRoute,
  targetRoute: ResolvedAiRoute,
): boolean {
  if (!visionRoute.isExplicit) return false;
  if (
    !visionRoute.settings.baseUrl ||
    !visionRoute.settings.model ||
    !visionRoute.settings.apiKey
  ) {
    return false;
  }
  const sameBase =
    visionRoute.settings.baseUrl.trim().replace(/\/+$/, "") ===
    targetRoute.settings.baseUrl.trim().replace(/\/+$/, "");
  const sameModel = visionRoute.settings.model.trim() === targetRoute.settings.model.trim();
  return !(sameBase && sameModel);
}

export async function fetchAttachmentAsDataUrl(
  apiOrigin: string,
  attachment: ChatAttachmentMeta,
  detail: ChatImageDetail = "auto",
  signal?: AbortSignal,
): Promise<HydratedImageAttachment | null> {
  const route = `/api/chats/attachments/${encodeURIComponent(attachment.id)}`;
  try {
    const response = await clientBackendFetch(apiOrigin, route, { method: "GET", signal });
    if (!response.ok) return null;
    const contentType = response.headers.get("content-type") || attachment.mime_type || "image/png";
    const mimeType = contentType.split(";")[0]?.trim() || attachment.mime_type || "image/png";
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!bytes.length) return null;
    const dataUrl = `data:${mimeType};base64,${bytes.toString("base64")}`;
    const hydrated: HydratedImageAttachment = {
      ...attachment,
      mime_type: mimeType,
      size_bytes: attachment.size_bytes || bytes.length,
      dataUrl,
      detail,
    };
    registerImageMetaForDataUrl(dataUrl, hydrated);
    return hydrated;
  } catch {
    return null;
  }
}

export async function fetchAttachmentByIdAsDataUrl(
  apiOrigin: string,
  attachmentId: string,
  detail: ChatImageDetail = "auto",
  metaById?: Map<string, ChatAttachmentMeta>,
  signal?: AbortSignal,
): Promise<HydratedImageAttachment | null> {
  const cachedMeta = metaById?.get(attachmentId);
  const baseMeta: ChatAttachmentMeta = cachedMeta ?? {
    id: attachmentId,
    filename: `${attachmentId.slice(0, 8)}.png`,
    mime_type: "image/png",
    size_bytes: 0,
    width: 0,
    height: 0,
    url: `/api/chats/attachments/${encodeURIComponent(attachmentId)}`,
  };
  return fetchAttachmentAsDataUrl(apiOrigin, baseMeta, detail, signal);
}

export async function persistAttachmentVisionSummary(
  apiOrigin: string,
  attachmentId: string,
  visionSummary: string,
  visionModel: string,
): Promise<ChatAttachmentMeta | null> {
  const trimmed = visionSummary.trim();
  if (!trimmed) return null;
  try {
    const res = await apiJson<ChatAttachmentMeta>(
      apiOrigin,
      `/api/chats/attachments/${encodeURIComponent(attachmentId)}`,
      {
        method: "PATCH",
        body: JSON.stringify({
          vision_summary: trimmed,
          vision_model: visionModel.trim(),
        }),
      },
    );
    return res.ok ? res.body : null;
  } catch {
    return null;
  }
}

export type HistoryAttachmentMode =
  | "none"
  | "vision_summary_reused"
  | "vision_backfilled"
  | "image_low_fallback"
  | "placeholder_only";

export type PreparedHistoryMessage = {
  role: "user" | "assistant";
  content: ChatMessageContent;
  attachmentMode: HistoryAttachmentMode;
  reusedSummaryCount: number;
  fallbackImageCount: number;
};

/**
 * 进程级图片视觉解析协调器：
 * - 通过 `inFlight` 按 `attachmentId` 去重，确保同一张图绝不并发重复调用视觉模型；
 * - 支持独立 `vision` 角色前置同步解析落库，与原生多模态主模型回合后后台静默解析落库；
 * - 历史窗口优先直接复用已落库 `vision_summary`（零重复解析、零字节重传）。
 */
export class AttachmentVisionCoordinator {
  private readonly apiOrigin: string;
  private readonly inFlight = new Map<string, Promise<{ summary: string; model: string } | null>>();

  constructor(apiOrigin: string) {
    this.apiOrigin = apiOrigin;
  }

  private runDedupedVisionAnalysis(options: {
    attachment: ChatAttachmentMeta;
    settings: AiSettings;
    signal?: AbortSignal;
    recorder?: FlightRecorder;
    agentId?: string;
    round?: number;
  }): Promise<{ summary: string; model: string } | null> {
    const { attachment, settings, signal, recorder, agentId, round } = options;
    if (attachment.vision_summary?.trim()) {
      return Promise.resolve({
        summary: attachment.vision_summary.trim(),
        model: attachment.vision_model || settings.model,
      });
    }
    const existing = this.inFlight.get(attachment.id);
    if (existing) return existing;

    const promise = (async () => {
      const hydrated = await fetchAttachmentAsDataUrl(this.apiOrigin, attachment, "auto", signal);
      if (!hydrated) return null;
      const analyzed = await analyzeImageAttachment({
        settings,
        attachment: hydrated,
        signal,
        recorder,
        agentId,
        round,
      });
      if (!analyzed.summary.trim()) return null;
      await persistAttachmentVisionSummary(
        this.apiOrigin,
        attachment.id,
        analyzed.summary,
        analyzed.model,
      );
      return { summary: analyzed.summary.trim(), model: analyzed.model };
    })().finally(() => {
      if (this.inFlight.get(attachment.id) === promise) {
        this.inFlight.delete(attachment.id);
      }
    });

    this.inFlight.set(attachment.id, promise);
    return promise;
  }

  async waitInFlightSummary(
    attachmentId: string,
    maxWaitMs = INFLIGHT_VISION_WAIT_MS,
  ): Promise<{ summary: string; model: string } | null> {
    const pending = this.inFlight.get(attachmentId);
    if (!pending) return null;
    try {
      const result = await Promise.race([
        pending.catch(() => null),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), maxWaitMs)),
      ]);
      return result;
    } catch {
      return null;
    }
  }

  /**
   * 同步前置解析图片（用于显式配置了独立 `vision` 模型角色的场景），实时推送步骤条并持久化 `vision_summary`。
   */
  async analyzeAndPersistSync(options: {
    attachments: ChatAttachmentMeta[];
    settings: AiSettings;
    signal?: AbortSignal;
    recorder?: FlightRecorder;
    emitStep?: (type: "step_start" | "step_done", step: ChatAgentStep) => void;
    agentId?: string;
  }): Promise<ChatAttachmentMeta[]> {
    const { attachments, settings, signal, recorder, emitStep } = options;
    if (!attachments.length) return [];
    const needAnalyze = attachments.filter((item) => !item.vision_summary?.trim());
    if (!needAnalyze.length) return attachments;

    const started = Date.now();
    const step: ChatAgentStep = {
      id: "step-vision-analyze",
      kind: "tool",
      title: `视觉解析图片（${needAnalyze.length} 张）`,
      subtitle: `Vision · ${settings.model}`,
      tool_name: "analyze_images",
      duration_ms: 0,
      status: "running",
      summary: `正在调用 ${settings.model} 提取图片文字与结构信息…`,
      detail: "",
    };
    emitStep?.("step_start", step);

    try {
      const resolvedList = await Promise.all(
        attachments.map(async (att, index): Promise<ChatAttachmentMeta> => {
          if (att.vision_summary?.trim()) return att;
          const analyzed = await this.runDedupedVisionAnalysis({
            attachment: att,
            settings,
            signal,
            recorder,
            agentId: options.agentId || "vision",
            round: index + 1,
          });
          if (!analyzed) {
            throw new Error(`无法读取或解析图片「${att.filename}」`);
          }
          return {
            ...att,
            vision_summary: analyzed.summary,
            vision_model: analyzed.model,
            vision_analyzed_at: new Date().toISOString(),
          };
        }),
      );
      const summaryDetail = formatAttachmentVisionText(resolvedList, {
        label: "用户附带图片",
        maxCharsPerImage: 1200,
      });
      emitStep?.("step_done", {
        ...step,
        duration_ms: Math.max(1, Date.now() - started),
        status: "completed",
        summary: `已完成 ${needAnalyze.length} 张图片解析并落库，后续追问将直接复用`,
        detail: summaryDetail.slice(0, 3500),
      });
      return resolvedList;
    } catch (failure) {
      const errMsg = failure instanceof Error ? failure.message : "图片视觉解析失败";
      emitStep?.("step_done", {
        ...step,
        duration_ms: Math.max(1, Date.now() - started),
        status: "error",
        summary: errMsg,
        detail: errMsg,
      });
      throw failure;
    }
  }

  /**
   * 后台静默沉淀 `vision_summary`（用于主模型原生多模态直连成功之后，0 阻塞首轮、故障完全隔离）。
   */
  scheduleBackgroundAnalysis(options: {
    attachments: ChatAttachmentMeta[];
    settings: AiSettings;
  }): void {
    const { attachments, settings } = options;
    if (!attachments.length || !settings.baseUrl || !settings.model || !settings.apiKey) return;
    for (const att of attachments) {
      if (att.vision_summary?.trim() || this.inFlight.has(att.id)) continue;
      void this.runDedupedVisionAnalysis({
        attachment: att,
        settings,
      }).catch(() => undefined);
    }
  }

  /**
   * 组装历史窗口消息（结合 `vision_summary` 复用优先策略）：
   * 1. 若历史附件已有 `vision_summary`（常态），直接展开文字块，零重复解析、零字节重传；
   * 2. 若仍为空且有在途后台任务，最多等待 3s；
   * 3. 极少数仍为空的场景，仅对最近 1 条含图历史（最多 3 张）做补解析（有独立 vision 时）或 `detail: "low"` 兜底，
   *    其余历史降级为文件名/分辨率占位。
   */
  async prepareHistoryMessages(options: {
    messages: Array<{
      id: string;
      role: "user" | "assistant";
      content: string;
      attachments?: ChatAttachmentMeta[];
    }>;
    visionRoute: ResolvedAiRoute;
    chatRoute: ResolvedAiRoute;
    metaById: Map<string, ChatAttachmentMeta>;
    signal?: AbortSignal;
    recorder?: FlightRecorder;
  }): Promise<PreparedHistoryMessage[]> {
    const { messages, visionRoute, chatRoute, metaById, signal, recorder } = options;
    const useExplicitVision = isDistinctVisionRoute(visionRoute, chatRoute);

    // 找出末尾最后一条含未解析图片的历史消息索引，只允许这 1 条触发极少数竞态兜底
    let latestUnanalyzedIdx = -1;
    const resolvedAttachmentsByIdx = new Map<number, ChatAttachmentMeta[]>();

    for (let i = 0; i < messages.length; i += 1) {
      const msg = messages[i]!;
      const atts = msg.attachments ?? [];
      if (!atts.length) continue;
      const hydratedList: ChatAttachmentMeta[] = [];
      for (const att of atts) {
        metaById.set(att.id, att);
        if (att.vision_summary?.trim()) {
          hydratedList.push(att);
          continue;
        }
        const waited = await this.waitInFlightSummary(att.id);
        if (waited?.summary) {
          const next = {
            ...att,
            vision_summary: waited.summary,
            vision_model: waited.model,
          };
          metaById.set(att.id, next);
          hydratedList.push(next);
        } else {
          hydratedList.push(att);
        }
      }
      resolvedAttachmentsByIdx.set(i, hydratedList);
      if (hydratedList.some((att) => !att.vision_summary?.trim())) {
        latestUnanalyzedIdx = i;
      }
    }

    const prepared: PreparedHistoryMessage[] = [];
    for (let i = 0; i < messages.length; i += 1) {
      const msg = messages[i]!;
      const atts = resolvedAttachmentsByIdx.get(i) ?? [];
      if (!atts.length) {
        prepared.push({
          role: msg.role,
          content: msg.content,
          attachmentMode: "none",
          reusedSummaryCount: 0,
          fallbackImageCount: 0,
        });
        continue;
      }

      const summarized = atts.filter((att) => Boolean(att.vision_summary?.trim()));
      const unanalyzed = atts.filter((att) => !att.vision_summary?.trim());

      // 常态路径：全部历史图已有持久化 vision_summary，直接纯文本复用（0 重复解析、0 字节拉取）
      if (unanalyzed.length === 0) {
        const visionBlock = formatAttachmentVisionText(atts, { label: "历史图片" });
        const merged = [msg.content.trim(), visionBlock].filter(Boolean).join("\n\n");
        prepared.push({
          role: msg.role,
          content: merged,
          attachmentMode: "vision_summary_reused",
          reusedSummaryCount: summarized.length,
          fallbackImageCount: 0,
        });
        continue;
      }

      // 竞态兜底路径：仅对最近 1 条含未解析图的历史消息做最小化兜底
      if (i === latestUnanalyzedIdx) {
        if (useExplicitVision) {
          const updatedAtts: ChatAttachmentMeta[] = [];
          for (const att of atts) {
            if (att.vision_summary?.trim()) {
              updatedAtts.push(att);
              continue;
            }
            const analyzed = await this.runDedupedVisionAnalysis({
              attachment: att,
              settings: visionRoute.settings,
              signal,
              recorder,
              agentId: "vision-backfill",
            }).catch(() => null);
            if (analyzed?.summary) {
              const next = {
                ...att,
                vision_summary: analyzed.summary,
                vision_model: analyzed.model,
              };
              metaById.set(att.id, next);
              updatedAtts.push(next);
            } else {
              updatedAtts.push(att);
            }
          }
          const visionBlock = formatAttachmentVisionText(updatedAtts, { label: "历史图片" });
          const merged = [msg.content.trim(), visionBlock].filter(Boolean).join("\n\n");
          prepared.push({
            role: msg.role,
            content: merged,
            attachmentMode: "vision_backfilled",
            reusedSummaryCount: summarized.length,
            fallbackImageCount: 0,
          });
          continue;
        }

        // 无独立 vision 模型且直连多模态：仅本次对未解析图（最多 3 张）发 detail: "low" 折叠引用兜底
        const fallbackCandidates = unanalyzed.slice(0, FALLBACK_HISTORY_IMAGE_LIMIT);
        const fallbackImages: HydratedImageAttachment[] = [];
        for (const att of fallbackCandidates) {
          const loaded = await fetchAttachmentAsDataUrl(this.apiOrigin, att, "low", signal);
          if (loaded) fallbackImages.push(loaded);
        }
        const alreadySummarizedBlock = summarized.length
          ? formatAttachmentVisionText(summarized, { label: "历史图片" })
          : "";
        const mergedText = [msg.content.trim(), alreadySummarizedBlock]
          .filter(Boolean)
          .join("\n\n");
        if (fallbackImages.length > 0) {
          prepared.push({
            role: msg.role,
            content: buildUserMultimodalContent(mergedText, fallbackImages, {
              foldToAttachmentRef: true,
            }),
            attachmentMode: "image_low_fallback",
            reusedSummaryCount: summarized.length,
            fallbackImageCount: fallbackImages.length,
          });
          continue;
        }
      }

      // 更早的历史图或不可读兜底：按已有摘要 + 元信息占位纯文本注入
      const visionBlock = formatAttachmentVisionText(atts, { label: "历史图片" });
      const merged = [msg.content.trim(), visionBlock].filter(Boolean).join("\n\n");
      prepared.push({
        role: msg.role,
        content: merged,
        attachmentMode: summarized.length > 0 ? "vision_summary_reused" : "placeholder_only",
        reusedSummaryCount: summarized.length,
        fallbackImageCount: 0,
      });
    }

    return prepared;
  }
}
