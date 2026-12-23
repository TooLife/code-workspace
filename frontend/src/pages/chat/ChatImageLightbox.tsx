import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Copy,
  Download,
  ExternalLink,
  Sparkles,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useEffect, useState } from "react";
import type { ChatAttachment } from "../../api/chat.ts";
import { ModalPortal } from "../../components/Ui.tsx";
import { formatFileSize } from "../../lib/chat-image-upload.ts";

export function ChatImageLightbox({
  images,
  activeIndex,
  onClose,
  onNavigate,
}: {
  images: ChatAttachment[];
  activeIndex: number;
  onClose: () => void;
  onNavigate: (nextIndex: number) => void;
}) {
  const [actualSize, setActualSize] = useState(false);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [copiedSummary, setCopiedSummary] = useState(false);

  const safeIndex = Math.max(0, Math.min(activeIndex, images.length - 1));
  const current = images[safeIndex];
  const hasMultiple = images.length > 1;

  useEffect(() => {
    setActualSize(false);
    setSummaryOpen(false);
    setCopiedSummary(false);
  }, [safeIndex, current?.id]);

  useEffect(() => {
    if (!current) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      } else if (hasMultiple && event.key === "ArrowLeft") {
        event.preventDefault();
        onNavigate((safeIndex - 1 + images.length) % images.length);
      } else if (hasMultiple && event.key === "ArrowRight") {
        event.preventDefault();
        onNavigate((safeIndex + 1) % images.length);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [current, hasMultiple, images.length, onClose, onNavigate, safeIndex]);

  if (!current) return null;

  const dimsLabel =
    current.width > 0 && current.height > 0 ? `${current.width}×${current.height}` : "";
  const sizeLabel = current.size_bytes > 0 ? formatFileSize(current.size_bytes) : "";
  const metaText = [dimsLabel, sizeLabel].filter(Boolean).join(" · ");
  const visionSummary = (current.vision_summary || "").trim();

  return (
    <ModalPortal>
      <div
        className="chat-lightbox-backdrop"
        role="dialog"
        aria-modal="true"
        aria-label={`预览图片 ${current.filename}`}
        onClick={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
      >
        <header className="chat-lightbox-topbar">
          <div className="chat-lightbox-meta">
            <strong title={current.filename}>{current.filename}</strong>
            {metaText ? <span>{metaText}</span> : null}
            {hasMultiple ? (
              <span className="chat-lightbox-counter">
                {safeIndex + 1} / {images.length}
              </span>
            ) : null}
          </div>
          <div className="chat-lightbox-actions">
            <button
              type="button"
              className="chat-lightbox-btn"
              aria-label={actualSize ? "适应窗口大小" : "查看原始比例"}
              title={actualSize ? "适应窗口" : "原始大小"}
              onClick={() => setActualSize((prev) => !prev)}
            >
              {actualSize ? <ZoomOut size={15} /> : <ZoomIn size={15} />}
              <span>{actualSize ? "适应窗口" : "原图比例"}</span>
            </button>
            <a
              className="chat-lightbox-btn"
              href={current.url}
              download={current.filename}
              title="下载原图"
            >
              <Download size={15} />
              <span>下载</span>
            </a>
            <a
              className="chat-lightbox-btn"
              href={current.url}
              target="_blank"
              rel="noreferrer"
              title="在新标签页打开原图"
            >
              <ExternalLink size={15} />
            </a>
            <button
              type="button"
              className="chat-lightbox-btn is-close"
              aria-label="关闭图片预览"
              onClick={onClose}
            >
              <X size={16} />
            </button>
          </div>
        </header>

        <div
          className={"chat-lightbox-stage" + (actualSize ? " is-actual" : "")}
          onClick={(event) => {
            if (event.target === event.currentTarget) onClose();
          }}
        >
          {hasMultiple ? (
            <button
              type="button"
              className="chat-lightbox-nav is-prev"
              aria-label="上一张图片"
              onClick={(event) => {
                event.stopPropagation();
                onNavigate((safeIndex - 1 + images.length) % images.length);
              }}
            >
              <ChevronLeft size={20} />
            </button>
          ) : null}

          <img
            src={current.url}
            alt={current.filename}
            className={"chat-lightbox-img" + (actualSize ? " is-actual" : "")}
            onClick={(event) => {
              event.stopPropagation();
              setActualSize((prev) => !prev);
            }}
          />

          {hasMultiple ? (
            <button
              type="button"
              className="chat-lightbox-nav is-next"
              aria-label="下一张图片"
              onClick={(event) => {
                event.stopPropagation();
                onNavigate((safeIndex + 1) % images.length);
              }}
            >
              <ChevronRight size={20} />
            </button>
          ) : null}
        </div>

        {visionSummary ? (
          <section className={"chat-lightbox-vision" + (summaryOpen ? " is-open" : "")}>
            <div className="chat-lightbox-vision-head">
              <button
                type="button"
                className="chat-lightbox-vision-toggle"
                aria-expanded={summaryOpen}
                onClick={() => setSummaryOpen((prev) => !prev)}
              >
                <Sparkles size={13} />
                <span>
                  AI 图片解析
                  {current.vision_model ? `（${current.vision_model}）` : ""}
                </span>
                {summaryOpen ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
              </button>
              {summaryOpen ? (
                <button
                  type="button"
                  className="chat-lightbox-copy"
                  onClick={() => {
                    if (!navigator.clipboard?.writeText) return;
                    void navigator.clipboard.writeText(visionSummary).then(() => {
                      setCopiedSummary(true);
                      window.setTimeout(() => setCopiedSummary(false), 1600);
                    });
                  }}
                >
                  {copiedSummary ? <Check size={12} /> : <Copy size={12} />}
                  <span>{copiedSummary ? "已复制" : "复制解析"}</span>
                </button>
              ) : null}
            </div>
            {summaryOpen ? <pre className="chat-lightbox-vision-body">{visionSummary}</pre> : null}
          </section>
        ) : null}
      </div>
    </ModalPortal>
  );
}
