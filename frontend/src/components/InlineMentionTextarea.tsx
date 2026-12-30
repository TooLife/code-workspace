import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
  type SyntheticEvent,
} from "react";
import { useNavigate } from "react-router-dom";
import type { ChatMention } from "../api/chat.ts";
import { tokenizeTextWithMentions } from "../lib/inline-mentions.ts";
import { MentionHoverCard, mentionHref } from "./MentionEntityChip.tsx";

export type InlineTextareaAutoResize = {
  minHeight: number;
  maxHeight: number;
  onScrollableChange?: (scrollable: boolean) => void;
};

type HoveredMentionState = {
  segIdx: number;
  mention: ChatMention;
  rect: DOMRect;
};

/**
 * 零光标偏移的行内 `@mention` 高亮输入框：
 * - 底层镜像层与上层透明 `<textarea>` 共享完全一致的排版、字号、行高与内边距；
 * - `<mark>` 仅用 `box-shadow` 扩展柔和胶囊底色，不增加水平占位，彻底避免光标偏移与中文 IME 错位；
 * - 通过对镜像层 `<mark>` 的 `getClientRects()` 做实时命中检测，在保持原生编辑零干扰的前提下支持悬浮预览与点击跳转详情；
 * - 删除输入框内 `@label` 文本即同步清理引用，不再在上方固定孤立芯片栏；
 * - 支持按内容自动弹高（`autoResize`），并在未超上限前隐藏滚动条，同时保持镜像层 `scrollTop` 同步。
 */
export function InlineMentionTextarea({
  textareaRef,
  value,
  mentions,
  ariaLabel,
  placeholder,
  rows = 1,
  disabled = false,
  className,
  autoResize,
  onFocus,
  onChange,
  onSelect,
  onPaste,
  onKeyDown,
}: {
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  value: string;
  mentions: ChatMention[];
  ariaLabel: string;
  placeholder: string;
  rows?: number;
  disabled?: boolean;
  className?: string;
  autoResize?: InlineTextareaAutoResize;
  onFocus?: (event: FocusEvent<HTMLTextAreaElement>) => void;
  onChange: (value: string, selectionStart: number) => void;
  onSelect?: (event: SyntheticEvent<HTMLTextAreaElement>) => void;
  onPaste?: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
}) {
  const navigate = useNavigate();
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const hoveredSegRef = useRef<number | null>(null);
  const [hovered, setHovered] = useState<HoveredMentionState | null>(null);
  const [pointerOnMention, setPointerOnMention] = useState(false);

  const onScrollableChangeRef = useRef(autoResize?.onScrollableChange);
  onScrollableChangeRef.current = autoResize?.onScrollableChange;

  const segments = useMemo(() => tokenizeTextWithMentions(value, mentions), [value, mentions]);
  const hasInlineMention = segments.some((seg) => seg.kind === "mention");

  const clearHoverTimers = useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => clearHoverTimers(), [clearHoverTimers]);

  const hitTestMention = useCallback(
    (clientX: number, clientY: number): HoveredMentionState | null => {
      const container = backdropRef.current;
      if (!container) return null;
      const marks = container.querySelectorAll<HTMLElement>("mark[data-mention-seg]");
      for (const mark of marks) {
        const rects = mark.getClientRects();
        for (const rect of rects) {
          if (
            clientX >= rect.left - 2 &&
            clientX <= rect.right + 2 &&
            clientY >= rect.top - 2 &&
            clientY <= rect.bottom + 2
          ) {
            const segIdx = Number(mark.dataset.mentionSeg);
            const seg = segments[segIdx];
            if (seg && seg.kind === "mention") {
              return { segIdx, mention: seg.mention, rect };
            }
          }
        }
      }
      return null;
    },
    [segments],
  );

  const scheduleClose = useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    closeTimerRef.current = window.setTimeout(() => {
      hoveredSegRef.current = null;
      setHovered(null);
    }, 120);
  }, []);

  const handleMouseMove = useCallback(
    (event: ReactMouseEvent<HTMLTextAreaElement>) => {
      if (!hasInlineMention) {
        if (pointerOnMention) setPointerOnMention(false);
        return;
      }
      const hit = hitTestMention(event.clientX, event.clientY);
      setPointerOnMention(Boolean(hit && mentionHref(hit.mention)));
      if (!hit) {
        if (hoveredSegRef.current !== null) {
          scheduleClose();
        }
        return;
      }
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      if (hoveredSegRef.current === hit.segIdx) return;
      hoveredSegRef.current = hit.segIdx;
      if (openTimerRef.current !== null) {
        window.clearTimeout(openTimerRef.current);
      }
      openTimerRef.current = window.setTimeout(() => {
        setHovered(hit);
      }, 140);
    },
    [hasInlineMention, hitTestMention, pointerOnMention, scheduleClose],
  );

  const handleMouseLeave = useCallback(() => {
    setPointerOnMention(false);
    scheduleClose();
  }, [scheduleClose]);

  const handleClick = useCallback(
    (event: ReactMouseEvent<HTMLTextAreaElement>) => {
      if (!hasInlineMention) return;
      const el = event.currentTarget;
      // 仅在非拖选文本时触发跳转，保留正常文本选区交互
      if (el.selectionStart !== el.selectionEnd) return;
      const hit = hitTestMention(event.clientX, event.clientY);
      if (!hit) return;
      const href = mentionHref(hit.mention);
      if (!href) return;
      clearHoverTimers();
      hoveredSegRef.current = null;
      setHovered(null);
      navigate(href);
    },
    [clearHoverTimers, hasInlineMention, hitTestMention, navigate],
  );

  const autoResizeEnabled = Boolean(autoResize);
  const minHeight = autoResize?.minHeight ?? 0;
  const maxHeight = autoResize?.maxHeight ?? 0;

  const syncTextareaHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el || !autoResizeEnabled) return;
    const prevScrollTop = el.scrollTop;
    el.style.height = "0px";
    const measured = el.scrollHeight;
    const nextHeight = Math.min(Math.max(measured, minHeight), maxHeight);
    const shouldScroll = measured > maxHeight;
    el.style.height = `${nextHeight}px`;
    el.style.overflowY = shouldScroll ? "auto" : "hidden";
    if (shouldScroll) {
      const maxScrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
      el.scrollTop = Math.min(prevScrollTop, maxScrollTop);
    } else {
      el.scrollTop = 0;
    }
    if (backdropRef.current) {
      backdropRef.current.scrollTop = el.scrollTop;
    }
    onScrollableChangeRef.current?.(shouldScroll);
  }, [textareaRef, autoResizeEnabled, minHeight, maxHeight]);

  useLayoutEffect(() => {
    syncTextareaHeight();
  }, [value, hasInlineMention, syncTextareaHeight]);

  useEffect(() => {
    if (!autoResizeEnabled) return;
    const el = textareaRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let lastWidth = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth !== lastWidth) {
        lastWidth = el.clientWidth;
        syncTextareaHeight();
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [textareaRef, autoResizeEnabled, syncTextareaHeight]);

  return (
    <div className={"composer-inline-field" + (className ? ` ${className}` : "")}>
      {hasInlineMention ? (
        <div ref={backdropRef} className="composer-inline-backdrop" aria-hidden="true">
          {segments.map((seg, idx) =>
            seg.kind === "mention" ? (
              <mark
                key={idx}
                data-mention-seg={idx}
                className={
                  "composer-inline-mention" +
                  (hovered?.segIdx === idx ? " is-hovered" : "")
                }
              >
                <span>@</span>
                <span>{seg.mention.label}</span>
              </mark>
            ) : (
              <span key={idx}>{seg.text}</span>
            ),
          )}
          {value.endsWith("\n") ? "\n" : null}
        </div>
      ) : null}
      <textarea
        ref={textareaRef}
        rows={rows}
        aria-label={ariaLabel}
        placeholder={placeholder}
        value={value}
        disabled={disabled}
        style={pointerOnMention ? { cursor: "pointer" } : undefined}
        onFocus={onFocus}
        onMouseMove={handleMouseMove}
        onMouseLeave={handleMouseLeave}
        onClick={handleClick}
        onScroll={(event) => {
          if (backdropRef.current) {
            backdropRef.current.scrollTop = event.currentTarget.scrollTop;
          }
          if (hovered) {
            hoveredSegRef.current = null;
            setHovered(null);
          }
        }}
        onChange={(event) => {
          if (hovered) {
            hoveredSegRef.current = null;
            setHovered(null);
          }
          onChange(event.target.value, event.target.selectionStart ?? event.target.value.length);
        }}
        onSelect={onSelect}
        onPaste={onPaste}
        onKeyDown={onKeyDown}
      />
      {hovered ? (
        <MentionHoverCard
          mention={hovered.mention}
          anchorRect={hovered.rect}
          href={mentionHref(hovered.mention)}
          onMouseEnter={() => {
            if (closeTimerRef.current !== null) {
              window.clearTimeout(closeTimerRef.current);
              closeTimerRef.current = null;
            }
          }}
          onMouseLeave={scheduleClose}
        />
      ) : null}
    </div>
  );
}
