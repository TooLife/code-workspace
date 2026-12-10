export const CHAT_HISTORY_WINDOW = 16;

export type ContextLimitInfo = {
  limit: number;
  source: "known_model" | "default";
};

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

export function resolveModelContextLimit(model: string): ContextLimitInfo {
  const normalized = (model || "").trim();
  if (!normalized) return { limit: 128_000, source: "default" };
  for (const entry of MODEL_CONTEXT_LIMITS) {
    if (entry.match.test(normalized)) {
      return { limit: entry.limit, source: "known_model" };
    }
  }
  const explicitK = normalized.match(/\b(\d{2,4})k\b/i);
  if (explicitK) {
    const parsed = Number(explicitK[1]);
    if (Number.isFinite(parsed) && parsed >= 4 && parsed <= 2048) {
      return { limit: parsed * 1000, source: "known_model" };
    }
  }
  return { limit: 128_000, source: "default" };
}

/**
 * Estimates BPE token count for mixed CJK, Latin, JSON and code content.
 * Matches typical OpenAI/GLM/Claude tokenizers within ~10% without native tokenizer bindings.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let whitespace = 0;
  let other = 0;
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
  return Math.max(1, Math.ceil(cjk * 0.85 + other / 3.7 + whitespace / 4.5));
}
