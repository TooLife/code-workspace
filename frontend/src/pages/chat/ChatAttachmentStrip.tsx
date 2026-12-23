import { AlertCircle, ImageOff, Loader2, RotateCcw, X } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import type { ChatAttachment } from "../../api/chat.ts";
import { formatFileSize } from "../../lib/chat-image-upload.ts";

export type ComposerAttachmentItem =
  | {
      key: string;
      status: "uploading";
      previewUrl: string;
      filename: string;
    }
  | {
      key: string;
      status: "error";
      previewUrl: string;
      filename: string;
      error: string;
      file: File;
    }
  | {
      key: string;
      status: "ready";
      attachment: ChatAttachment;
    };

export function ComposerAttachmentStrip({
  items,
  visionWarningModel,
  onRemove,
  onRetry,
  onPreview,
}: {
  items: ComposerAttachmentItem[];
  visionWarningModel?: string;
  onRemove: (key: string) => void;
  onRetry: (key: string) => void;
  onPreview: (attachments: ChatAttachment[], index: number) => void;
}) {
  if (!items.length) return null;

  const readyAttachments = items
    .filter(
      (item): item is Extract<ComposerAttachmentItem, { status: "ready" }> =>
        item.status === "ready",
    )
    .map((item) => item.attachment);

  return (
    <div className="chat-composer-attachments-block">
      <div className="chat-composer-attachments" role="list" aria-label="待发送图片">
        {items.map((item) => {
          const filename = item.status === "ready" ? item.attachment.filename : item.filename;
          const thumbSrc = item.status === "ready" ? item.attachment.url : item.previewUrl;
          const readyIdx =
            item.status === "ready"
              ? readyAttachments.findIndex((att) => att.id === item.attachment.id)
              : -1;
          const metaTitle =
            item.status === "ready"
              ? `${filename}${item.attachment.width > 0 ? ` (${item.attachment.width}×${item.attachment.height})` : ""} · ${formatFileSize(item.attachment.size_bytes)}`
              : item.status === "error"
                ? `${filename} · ${item.error}`
                : `${filename} · 上传中…`;

          return (
            <div
              key={item.key}
              role="listitem"
              className={`chat-att-thumb is-${item.status}`}
              title={metaTitle}
            >
              {item.status === "ready" ? (
                <button
                  type="button"
                  className="chat-att-thumb-preview"
                  aria-label={`预览图片 ${filename}`}
                  onClick={() => onPreview(readyAttachments, Math.max(0, readyIdx))}
                >
                  <img src={thumbSrc} alt={filename} />
                </button>
              ) : (
                <div className="chat-att-thumb-preview">
                  {thumbSrc ? <img src={thumbSrc} alt={filename} /> : null}
                  {item.status === "uploading" ? (
                    <span className="chat-att-thumb-mask" aria-label="上传中">
                      <Loader2 size={16} className="chat-step-spin" />
                    </span>
                  ) : (
                    <span className="chat-att-thumb-mask is-error">
                      <button
                        type="button"
                        className="chat-att-retry-btn"
                        aria-label={`重试上传 ${filename}`}
                        title={item.error}
                        onClick={() => onRetry(item.key)}
                      >
                        <RotateCcw size={13} />
                        <span>重试</span>
                      </button>
                    </span>
                  )}
                </div>
              )}
              <button
                type="button"
                className="chat-att-remove"
                aria-label={`移除图片 ${filename}`}
                onClick={() => onRemove(item.key)}
              >
                <X size={11} />
              </button>
            </div>
          );
        })}
      </div>

      {items.some((item) => item.status === "error") ? (
        <p className="chat-att-error-note" role="alert">
          <AlertCircle size={12} />
          <span>
            {items.find((item) => item.status === "error")?.status === "error"
              ? (
                  items.find((item) => item.status === "error") as Extract<
                    ComposerAttachmentItem,
                    { status: "error" }
                  >
                ).error
              : "部分图片上传失败，请重试或移除后再发送"}
          </span>
        </p>
      ) : null}

      {visionWarningModel ? (
        <p className="chat-att-vision-hint" role="note">
          <AlertCircle size={12} />
          <span>
            当前主模型 <code>{visionWarningModel}</code> 可能不支持直接识图，可在{" "}
            <Link to="/settings">设置 → 多模型分级路由</Link> 单独配置「图片理解（vision）」模型。
          </span>
        </p>
      ) : null}
    </div>
  );
}

export function MessageAttachmentGallery({
  attachments,
  onPreview,
}: {
  attachments?: ChatAttachment[];
  onPreview: (attachments: ChatAttachment[], index: number) => void;
}) {
  const [failedMap, setFailedMap] = useState<Record<string, number>>({});
  const [retryTick, setRetryTick] = useState<Record<string, number>>({});

  if (!attachments || attachments.length === 0) return null;

  const isSingle = attachments.length === 1;

  return (
    <div
      className={"chat-msg-attachments" + (isSingle ? " is-single" : " is-grid")}
      aria-label={`关联图片（${attachments.length} 张）`}
    >
      {attachments.map((att, idx) => {
        const failed = Boolean(failedMap[att.id]);
        const tick = retryTick[att.id] || 0;
        const src = tick > 0 ? `${att.url}${att.url.includes("?") ? "&" : "?"}r=${tick}` : att.url;
        const title = `${att.filename}${att.width > 0 ? ` (${att.width}×${att.height})` : ""}`;

        if (failed) {
          return (
            <div key={att.id} className="chat-msg-att-fallback">
              <ImageOff size={16} />
              <span title={att.filename}>{att.filename}</span>
              <button
                type="button"
                onClick={() => {
                  setFailedMap((prev) => ({ ...prev, [att.id]: 0 }));
                  setRetryTick((prev) => ({ ...prev, [att.id]: (prev[att.id] || 0) + 1 }));
                }}
              >
                <RotateCcw size={11} />
                <span>重试</span>
              </button>
            </div>
          );
        }

        return (
          <button
            key={att.id}
            type="button"
            className="chat-msg-att-card"
            title={title}
            aria-label={`查看大图 ${att.filename}`}
            onClick={() => onPreview(attachments, idx)}
          >
            <img
              src={src}
              alt={att.filename}
              loading="lazy"
              onError={() => setFailedMap((prev) => ({ ...prev, [att.id]: 1 }))}
            />
          </button>
        );
      })}
    </div>
  );
}
