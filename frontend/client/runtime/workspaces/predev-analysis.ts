export type PredevRepoHint = {
  alias: string;
  reason: string;
};

export type PredevCollisionWarning = {
  requirement_id: string;
  requirement_key: string;
  requirement_title: string;
  shared_repository_aliases: string[];
  workspace_slugs?: string[];
  release_name?: string | null;
  release_date?: string | null;
  has_predev_analysis?: boolean;
  overlapping_code_anchors?: string[];
};

export type PredevVerificationSummary = {
  touched_repos: number;
  touched_files: number;
  verified_refs: number;
  total_refs: number;
};

export type PredevAnalysisStructured = {
  version: 1;
  mode: "anchored" | "discovery";
  specified_repos: string[];
  impacted_repos: string[];
  suggested_extra_repos: PredevRepoHint[];
  unneeded_repos: PredevRepoHint[];
  clarification_questions: string[];
  acceptance_drafts: string[];
  code_anchors: string[];
  contracts_and_order: string[];
  risk_alerts: string[];
  collision_warnings: PredevCollisionWarning[];
  verification?: PredevVerificationSummary;
};

function cleanStringList(input: unknown, maxItems = 24, maxLen = 300): string[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of input) {
    const text = String(raw ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, maxLen);
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= maxItems) break;
  }
  return out;
}

function cleanRepoHints(input: unknown, maxItems = 12): PredevRepoHint[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: PredevRepoHint[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const alias = String(rec.alias ?? "").trim();
    const reason = String(rec.reason ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 240);
    if (!alias) continue;
    const key = alias.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ alias, reason: reason || "结合跨仓契约识别" });
    if (out.length >= maxItems) break;
  }
  return out;
}

export function normalizeCollisionWarnings(input: unknown): PredevCollisionWarning[] {
  if (!Array.isArray(input)) return [];
  const out: PredevCollisionWarning[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const requirementId = typeof rec.requirement_id === "string" ? rec.requirement_id.trim() : "";
    const requirementKey =
      typeof rec.requirement_key === "string" ? rec.requirement_key.trim() : "";
    const requirementTitle =
      typeof rec.requirement_title === "string" ? rec.requirement_title.trim() : "";
    if (!requirementKey || !Array.isArray(rec.shared_repository_aliases)) continue;
    const sharedAliases = cleanStringList(rec.shared_repository_aliases, 16, 120);
    if (sharedAliases.length === 0) continue;
    out.push({
      requirement_id: requirementId,
      requirement_key: requirementKey,
      requirement_title: requirementTitle,
      shared_repository_aliases: sharedAliases,
      workspace_slugs: cleanStringList(rec.workspace_slugs, 8, 120),
      release_name: typeof rec.release_name === "string" ? rec.release_name : null,
      release_date: typeof rec.release_date === "string" ? rec.release_date : null,
      has_predev_analysis: Boolean(rec.has_predev_analysis),
      overlapping_code_anchors: cleanStringList(rec.overlapping_code_anchors, 16, 240),
    });
  }
  return out;
}

export function parsePredevAnalysisJson(raw: string | undefined): PredevAnalysisStructured | null {
  if (!raw || !raw.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  const verificationRaw =
    rec.verification && typeof rec.verification === "object"
      ? (rec.verification as Record<string, unknown>)
      : null;

  return {
    version: 1,
    mode: rec.mode === "anchored" ? "anchored" : "discovery",
    specified_repos: cleanStringList(rec.specified_repos, 20, 120),
    impacted_repos: cleanStringList(rec.impacted_repos, 20, 120),
    suggested_extra_repos: cleanRepoHints(rec.suggested_extra_repos ?? rec.suggestedExtraRepos, 12),
    unneeded_repos: cleanRepoHints(rec.unneeded_repos ?? rec.unneededRepos, 12),
    clarification_questions: cleanStringList(
      rec.clarification_questions ?? rec.clarificationQuestions,
      20,
      300,
    ),
    acceptance_drafts: cleanStringList(rec.acceptance_drafts ?? rec.acceptanceDrafts, 20, 300),
    code_anchors: cleanStringList(rec.code_anchors ?? rec.codeAnchors, 40, 260),
    contracts_and_order: cleanStringList(rec.contracts_and_order ?? rec.contractsAndOrder, 16, 300),
    risk_alerts: cleanStringList(rec.risk_alerts ?? rec.riskAlerts, 16, 300),
    collision_warnings: normalizeCollisionWarnings(rec.collision_warnings ?? rec.collisionWarnings),
    ...(verificationRaw
      ? {
          verification: {
            touched_repos: Number(verificationRaw.touched_repos ?? 0) || 0,
            touched_files: Number(verificationRaw.touched_files ?? 0) || 0,
            verified_refs: Number(verificationRaw.verified_refs ?? 0) || 0,
            total_refs: Number(verificationRaw.total_refs ?? 0) || 0,
          },
        }
      : {}),
  };
}

function extractSectionBullets(markdown: string, headingPattern: RegExp, maxItems = 12): string[] {
  const lines = markdown.split(/\r?\n/);
  let inSection = false;
  const bullets: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^##\s+/.test(trimmed)) {
      if (inSection) break;
      if (headingPattern.test(trimmed)) {
        inSection = true;
      }
      continue;
    }
    if (!inSection) continue;
    const match = trimmed.match(/^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+)$/);
    if (!match?.[1]) continue;
    const text = match[1]
      .replace(/\*\*(.+?)\*\*/g, "$1")
      .replace(/\s+/g, " ")
      .trim();
    if (text && text.length >= 4 && !/^(无|暂无|暂无明显|无需)/.test(text)) {
      bullets.push(text.slice(0, 280));
      if (bullets.length >= maxItems) break;
    }
  }
  return cleanStringList(bullets, maxItems, 280);
}

const CODE_ANCHOR_RE = /`?([A-Za-z0-9._-]+:[A-Za-z0-9._/-]+\.[A-Za-z0-9]+(?::L\d+(?:-L?\d+)?)?)`?/g;
const PLANNED_NEW_SUFFIX_RE = /^\s*[（(]\s*(?:预计新增|拟新增|新增文件|新建|planned|new)\s*[)）]/i;

export function extractCodeAnchorsFromMarkdown(
  markdown: string,
  allowedRepos: string[],
  maxItems = 30,
): string[] {
  const allowedLower = new Set(allowedRepos.map((item) => item.toLowerCase()));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of markdown.matchAll(CODE_ANCHOR_RE)) {
    const candidate = match[1]?.trim();
    if (!candidate) continue;
    const after = markdown.slice(
      (match.index ?? 0) + match[0].length,
      (match.index ?? 0) + match[0].length + 24,
    );
    if (!/:L\d+/i.test(candidate) && PLANNED_NEW_SUFFIX_RE.test(after)) continue;
    const colonIdx = candidate.indexOf(":");
    if (colonIdx <= 0) continue;
    const repo = candidate.slice(0, colonIdx).toLowerCase();
    if (allowedLower.size > 0 && !allowedLower.has(repo)) continue;
    const key = candidate.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(candidate);
    if (out.length >= maxItems) break;
  }
  return out;
}

export function extractPredevAnalysisFromMarkdown(options: {
  markdown: string;
  mode: "anchored" | "discovery";
  specifiedRepos: string[];
  impactedRepos: string[];
  knownRepoAliases: string[];
  verifiedCodeAnchors: string[];
  collisions: PredevCollisionWarning[];
  verification?: PredevVerificationSummary;
}): {
  cleanedMarkdown: string;
  structured: PredevAnalysisStructured;
} {
  const metaMatch = options.markdown.match(/<!--\s*predev-meta:\s*(\{[\s\S]*?\})\s*-->/i);
  let parsedMeta: Record<string, unknown> = {};
  if (metaMatch?.[1]) {
    try {
      const candidate = JSON.parse(metaMatch[1]);
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        parsedMeta = candidate as Record<string, unknown>;
      }
    } catch {
      parsedMeta = {};
    }
  }

  const cleanedMarkdown = options.markdown
    .replace(/<!--\s*impacted-repos:[^>]*-->/gi, "")
    .replace(/<!--\s*predev-meta:\s*\{[\s\S]*?\}\s*-->/gi, "")
    .trim();

  const knownLower = new Set(options.knownRepoAliases.map((a) => a.toLowerCase()));
  const specifiedLower = new Set(options.specifiedRepos.map((a) => a.toLowerCase()));

  const suggestedExtra = cleanRepoHints(
    parsedMeta.suggestedExtraRepos ?? parsedMeta.suggested_extra_repos,
  ).filter(
    (item) =>
      (knownLower.size === 0 || knownLower.has(item.alias.toLowerCase())) &&
      !specifiedLower.has(item.alias.toLowerCase()),
  );

  const unneeded = cleanRepoHints(parsedMeta.unneededRepos ?? parsedMeta.unneeded_repos).filter(
    (item) => specifiedLower.size === 0 || specifiedLower.has(item.alias.toLowerCase()),
  );

  const metaQuestions = cleanStringList(
    parsedMeta.clarificationQuestions ?? parsedMeta.clarification_questions,
  );
  const clarificationQuestions =
    metaQuestions.length > 0
      ? metaQuestions
      : extractSectionBullets(cleanedMarkdown, /歧义|澄清|待确认/);

  const metaAcceptances = cleanStringList(
    parsedMeta.acceptanceDrafts ?? parsedMeta.acceptance_drafts,
  );
  const acceptanceDrafts =
    metaAcceptances.length > 0
      ? metaAcceptances
      : extractSectionBullets(cleanedMarkdown, /验收项|验收草案|自测/);

  const metaContracts = cleanStringList(
    parsedMeta.contractsAndOrder ?? parsedMeta.contracts_and_order,
  );
  const contractsAndOrder =
    metaContracts.length > 0
      ? metaContracts
      : extractSectionBullets(cleanedMarkdown, /开发顺序|实施顺序|跨模块契约/, 8);

  const metaRisks = cleanStringList(parsedMeta.riskAlerts ?? parsedMeta.risk_alerts);
  const riskAlerts =
    metaRisks.length > 0
      ? metaRisks
      : extractSectionBullets(cleanedMarkdown, /数据模型|兼容性风险|风险/, 8);

  const markdownAnchors = extractCodeAnchorsFromMarkdown(cleanedMarkdown, options.knownRepoAliases);
  const codeAnchors = cleanStringList(
    [...options.verifiedCodeAnchors, ...markdownAnchors],
    36,
    260,
  );

  return {
    cleanedMarkdown,
    structured: {
      version: 1,
      mode: options.mode,
      specified_repos: cleanStringList(options.specifiedRepos, 20, 120),
      impacted_repos: cleanStringList(options.impactedRepos, 20, 120),
      suggested_extra_repos: suggestedExtra,
      unneeded_repos: unneeded,
      clarification_questions: clarificationQuestions,
      acceptance_drafts: acceptanceDrafts,
      code_anchors: codeAnchors,
      contracts_and_order: contractsAndOrder,
      risk_alerts: riskAlerts,
      collision_warnings: options.collisions,
      ...(options.verification ? { verification: options.verification } : {}),
    },
  };
}

export type RequirementDraftExtracted = {
  title: string;
  key: string;
  requirementContentMd: string;
  acceptanceItems: string[];
  cleanedMarkdown: string;
  impactedRepos: string[];
  structured: PredevAnalysisStructured;
};

function stripTrailingSectionsFromContent(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const kept: string[] = [];
  let skipping = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^##\s+/.test(trimmed)) {
      // 验收标准单独进 acceptance_items；待澄清/碰撞/证据校准保留在报告正文与前置分析面板
      if (/验收标准|验收项|待澄清|歧义|影响面覆盖|证据校验/.test(trimmed)) {
        skipping = true;
        continue;
      }
      skipping = false;
    }
    if (!skipping) kept.push(line);
  }
  const result = kept
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return result || markdown.trim();
}

export function deriveFallbackDraftTitle(rawInput: string): string {
  const firstLine = rawInput
    .replace(/^\/requirement-draft\b/i, "")
    .replace(/@[A-Za-z0-9._-]+/g, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return "待命名需求";
  const cleaned = firstLine
    .replace(
      /^(?:请帮我|帮我|麻烦)?(?:录入需求|新建需求|创建需求|起草需求|整理需求)\s*[:：]?\s*/i,
      "",
    )
    .replace(/[，,;；]\s*(?:关联仓库|涉及仓库|仓库|代码仓)\s*[:：]?.*$/i, "")
    .replace(/\s*(?:关联仓库|涉及仓库|仓库|代码仓)\s*[:：].*$/i, "")
    .replace(/^#\d+\s*/, "")
    .trim();
  return (cleaned || firstLine).slice(0, 120);
}

export function extractRequirementDraftFromMarkdown(options: {
  markdown: string;
  fallbackTitle: string;
  fallbackKey?: string;
  mode: "anchored" | "discovery";
  specifiedRepos: string[];
  knownRepoAliases: string[];
  verifiedCodeAnchors: string[];
  collisions: PredevCollisionWarning[];
  verification?: PredevVerificationSummary;
}): RequirementDraftExtracted {
  const metaMatch = options.markdown.match(/<!--\s*requirement-draft:\s*(\{[\s\S]*?\})\s*-->/i);
  let parsedMeta: Record<string, unknown> = {};
  if (metaMatch?.[1]) {
    try {
      const candidate = JSON.parse(metaMatch[1]);
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        parsedMeta = candidate as Record<string, unknown>;
      }
    } catch {
      parsedMeta = {};
    }
  }

  const cleanedMarkdown = options.markdown
    .replace(/<!--\s*requirement-draft:\s*\{[\s\S]*?\}\s*-->/gi, "")
    .replace(/<!--\s*impacted-repos:[^>]*-->/gi, "")
    .replace(/<!--\s*predev-meta:\s*\{[\s\S]*?\}\s*-->/gi, "")
    .trim();

  const knownLower = new Set(options.knownRepoAliases.map((a) => a.toLowerCase()));
  const specifiedLower = new Set(options.specifiedRepos.map((a) => a.toLowerCase()));

  const titleFromMeta =
    typeof parsedMeta.title === "string"
      ? parsedMeta.title.replace(/\s+/g, " ").trim().slice(0, 180)
      : "";
  const title = titleFromMeta || options.fallbackTitle.trim() || "待命名需求";

  const keyFromMeta = typeof parsedMeta.key === "string" ? parsedMeta.key.trim() : "";
  const key = keyFromMeta || (options.fallbackKey || "").trim();

  const metaAcceptance = cleanStringList(
    parsedMeta.acceptanceItems ?? parsedMeta.acceptance_items ?? parsedMeta.acceptanceDrafts,
    20,
    450,
  );
  const acceptanceItems =
    metaAcceptance.length > 0
      ? metaAcceptance
      : extractSectionBullets(cleanedMarkdown, /验收标准|验收项/, 16);

  const metaImpacted = cleanStringList(
    parsedMeta.impactedRepos ?? parsedMeta.impacted_repos,
    12,
    120,
  ).filter((alias) => knownLower.size === 0 || knownLower.has(alias.toLowerCase()));
  const impactedRepos =
    metaImpacted.length > 0 ? metaImpacted : cleanStringList(options.specifiedRepos, 12, 120);

  const suggestedExtra = cleanRepoHints(
    parsedMeta.suggestedExtraRepos ?? parsedMeta.suggested_extra_repos,
  ).filter(
    (item) =>
      (knownLower.size === 0 || knownLower.has(item.alias.toLowerCase())) &&
      !specifiedLower.has(item.alias.toLowerCase()),
  );
  const unneeded = cleanRepoHints(parsedMeta.unneededRepos ?? parsedMeta.unneeded_repos).filter(
    (item) => specifiedLower.size === 0 || specifiedLower.has(item.alias.toLowerCase()),
  );

  const metaClarifications = cleanStringList(
    parsedMeta.clarificationQuestions ?? parsedMeta.clarification_questions,
    16,
    300,
  );
  const clarificationQuestions =
    metaClarifications.length > 0
      ? metaClarifications
      : extractSectionBullets(cleanedMarkdown, /待澄清|歧义|待确认/, 10);

  const contractsAndOrder = cleanStringList(
    parsedMeta.contractsAndOrder ?? parsedMeta.contracts_and_order,
    16,
    300,
  );
  const riskAlerts = cleanStringList(parsedMeta.riskAlerts ?? parsedMeta.risk_alerts, 16, 300);

  const markdownAnchors = extractCodeAnchorsFromMarkdown(cleanedMarkdown, options.knownRepoAliases);
  const codeAnchors = cleanStringList(
    [...options.verifiedCodeAnchors, ...markdownAnchors],
    36,
    260,
  );

  const requirementContentMd = stripTrailingSectionsFromContent(cleanedMarkdown);

  return {
    title,
    key,
    requirementContentMd,
    acceptanceItems,
    cleanedMarkdown,
    impactedRepos,
    structured: {
      version: 1,
      mode: options.mode,
      specified_repos: cleanStringList(options.specifiedRepos, 20, 120),
      impacted_repos: impactedRepos,
      suggested_extra_repos: suggestedExtra,
      unneeded_repos: unneeded,
      clarification_questions: clarificationQuestions,
      acceptance_drafts: acceptanceItems,
      code_anchors: codeAnchors,
      contracts_and_order: contractsAndOrder,
      risk_alerts: riskAlerts,
      collision_warnings: options.collisions,
      ...(options.verification ? { verification: options.verification } : {}),
    },
  };
}
