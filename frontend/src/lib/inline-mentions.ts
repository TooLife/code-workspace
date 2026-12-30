import type { ChatMention } from "../api/chat.ts";

export type InlineTextSegment =
  { kind: "text"; text: string } | { kind: "mention"; mention: ChatMention };

export function mentionTokenText(mention: Pick<ChatMention, "label">): string {
  return `@${mention.label}`;
}

function endsWithKnownMention(text: string, mentions: ChatMention[]): boolean {
  const trimmed = text.replace(/[ \t]+$/, "");
  if (!trimmed) return false;
  return mentions.some((m) => {
    const token = mentionTokenText(m);
    return token.length > 1 && trimmed.endsWith(token);
  });
}

function startsWithKnownMention(text: string, mentions: ChatMention[]): boolean {
  const trimmed = text.replace(/^[ \t]+/, "");
  if (!trimmed) return false;
  return mentions.some((m) => {
    const token = mentionTokenText(m);
    return token.length > 1 && trimmed.startsWith(token);
  });
}

/**
 * 在指定光标/选区位置插入行内 `@<label>` 引用：
 * - 若未提供光标位置，默认追加到文本末尾（而非强行插到最前面）；
 * - 若相邻位置已是引用 pill，使用双空格留出视觉间距（零光标/IME 偏移）。
 */
export function insertMentionAtCursor(
  text: string,
  mention: ChatMention,
  options?: {
    cursorStart?: number | null;
    cursorEnd?: number | null;
    existingMentions?: ChatMention[];
  },
): { nextText: string; nextCursor: number } {
  const token = mentionTokenText(mention);
  const len = text.length;
  const rawStart =
    typeof options?.cursorStart === "number" && Number.isFinite(options.cursorStart)
      ? options.cursorStart
      : len;
  const rawEnd =
    typeof options?.cursorEnd === "number" && Number.isFinite(options.cursorEnd)
      ? options.cursorEnd
      : rawStart;
  const start = Math.max(0, Math.min(rawStart, len));
  const end = Math.max(start, Math.min(rawEnd, len));

  if (token.length <= 1 || text.includes(token)) {
    return { nextText: text, nextCursor: end };
  }

  const knownMentions = options?.existingMentions ?? [];
  const rawBefore = text.slice(0, start);
  const rawAfter = text.slice(end);
  const beforeEndsWithMention = endsWithKnownMention(rawBefore, knownMentions);
  const afterStartsWithMention = startsWithKnownMention(rawAfter, knownMentions);

  let before = rawBefore;
  let leadingSpace = "";
  if (beforeEndsWithMention) {
    before = rawBefore.replace(/[ \t]+$/, "");
    leadingSpace = "  ";
  } else if (rawBefore.length > 0 && !/\s$/.test(rawBefore)) {
    leadingSpace = " ";
  }

  let after = rawAfter;
  let trailingSpace = "";
  if (afterStartsWithMention) {
    after = rawAfter.replace(/^[ \t]+/, "");
    trailingSpace = "  ";
  } else if (rawAfter.length === 0) {
    trailingSpace = " ";
  } else if (!/^\s/.test(rawAfter)) {
    trailingSpace = " ";
  }

  const nextText = `${before}${leadingSpace}${token}${trailingSpace}${after}`;
  const cursorAfterToken = before.length + leadingSpace.length + token.length;
  const cursorAdvance = afterStartsWithMention ? 0 : trailingSpace ? 1 : 0;
  return { nextText, nextCursor: cursorAfterToken + cursorAdvance };
}

/** 确保每个已选中的 mention 在输入框文本中以 `@<label>` 形式内联呈现（单一事实源）。 */
export function ensureMentionsInText(text: string, mentions: ChatMention[]): string {
  if (!mentions.length) return text;
  const missingTokens = mentions
    .map((m) => mentionTokenText(m))
    .filter((token) => Boolean(token.length > 1) && !text.includes(token));
  if (!missingTokens.length) return text;
  const prefix = `${missingTokens.join("  ")} `;
  if (!text) return prefix;
  return `${prefix}${text.replace(/^\s+/, "")}`;
}

/** 根据当前输入框文本剪枝 mentions：文本中已删除或改坏的 `@<label>` 自动从引用元数据移除。 */
export function reconcileMentionsWithText(text: string, mentions: ChatMention[]): ChatMention[] {
  if (!mentions.length) return mentions;
  if (!text) return [];
  const next = mentions.filter((item) => text.includes(mentionTokenText(item)));
  return next.length === mentions.length ? mentions : next;
}

/** 光标紧贴 `@<label>` 或 `@<label> ` / `@<label>  ` 末尾按 Backspace 时，整块原子删除该引用。 */
export function findAtomicBackspaceMention(
  text: string,
  cursorStart: number,
  cursorEnd: number,
  mentions: ChatMention[],
): { nextText: string; nextCursor: number; nextMentions: ChatMention[] } | null {
  if (cursorStart !== cursorEnd || cursorStart <= 0 || !mentions.length) return null;
  const before = text.slice(0, cursorStart);
  const after = text.slice(cursorEnd);
  const sorted = [...mentions].sort((a, b) => b.label.length - a.label.length);
  for (const item of sorted) {
    const token = mentionTokenText(item);
    const matched = before.endsWith(`${token}  `)
      ? `${token}  `
      : before.endsWith(`${token} `)
        ? `${token} `
        : before.endsWith(token)
          ? token
          : "";
    if (!matched) continue;
    const prefix = before.slice(0, before.length - matched.length);
    const nextText = prefix + after;
    return {
      nextText,
      nextCursor: prefix.length,
      nextMentions: reconcileMentionsWithText(nextText, mentions),
    };
  }
  return null;
}

/** 将输入文本按最长匹配优先拆分为普通文本与行内 `@mention` 高亮段。 */
export function tokenizeTextWithMentions(
  text: string,
  mentions: ChatMention[],
): InlineTextSegment[] {
  if (!text) return [];
  const valid = [...mentions]
    .filter((m) => m.label.trim().length > 0)
    .sort((a, b) => b.label.length - a.label.length);
  if (!valid.length) return [{ kind: "text", text }];

  const segments: InlineTextSegment[] = [];
  let cursor = 0;
  let plainStart = 0;

  while (cursor < text.length) {
    let hit: ChatMention | null = null;
    if (text[cursor] === "@") {
      for (const m of valid) {
        const token = mentionTokenText(m);
        if (text.startsWith(token, cursor)) {
          hit = m;
          break;
        }
      }
    }
    if (hit) {
      if (cursor > plainStart) {
        segments.push({ kind: "text", text: text.slice(plainStart, cursor) });
      }
      segments.push({ kind: "mention", mention: hit });
      cursor += mentionTokenText(hit).length;
      plainStart = cursor;
    } else {
      cursor += 1;
    }
  }
  if (plainStart < text.length) {
    segments.push({ kind: "text", text: text.slice(plainStart) });
  }
  return segments;
}

export function hasPromptTextBeyondMentions(text: string, mentions: ChatMention[]): boolean {
  let remaining = text;
  for (const item of mentions) {
    if (!item.label) continue;
    remaining = remaining.split(mentionTokenText(item)).join("");
  }
  return remaining.trim().length > 0;
}
