import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type ClipboardEvent,
  type FocusEvent,
  type KeyboardEvent,
  type RefObject,
  type SyntheticEvent,
} from "react";
import type { ChatMention } from "../api/chat.ts";
import { tokenizeTextWithMentions } from "../lib/inline-mentions.ts";

export type InlineTextareaAutoResize = {
  minHeight: number;
  maxHeight: number;
  onScrollableChange?: (scrollable: boolean) => void;
};

/**
 * 零光标偏移的行内 `@mention` 高亮输入框：
 * - 底层镜像层与上层透明 `<textarea>` 共享完全一致的排版、字号、行高与内边距；
 * - `<mark>` 仅用 `box-shadow` 扩展柔和胶囊底色，不增加水平占位，彻底避免光标偏移与中文 IME 错位；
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
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const onScrollableChangeRef = useRef(autoResize?.onScrollableChange);
  onScrollableChangeRef.current = autoResize?.onScrollableChange;

  const segments = useMemo(() => tokenizeTextWithMentions(value, mentions), [value, mentions]);
  const hasInlineMention = segments.some((seg) => seg.kind === "mention");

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
              <mark key={idx} className="composer-inline-mention">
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
        onFocus={onFocus}
        onScroll={(event) => {
          if (backdropRef.current) {
            backdropRef.current.scrollTop = event.currentTarget.scrollTop;
          }
        }}
        onChange={(event) =>
          onChange(event.target.value, event.target.selectionStart ?? event.target.value.length)
        }
        onSelect={onSelect}
        onPaste={onPaste}
        onKeyDown={onKeyDown}
      />
    </div>
  );
}
