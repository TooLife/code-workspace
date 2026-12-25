/**
 * Plan vs 实际多仓 Diff 对账引擎。
 * 从 Plan 正文中提取目标改动文件，与多仓真实 Git 变更交叉比对，识别已覆盖、待落地与计划外改动。
 */
import { normalizeGitPath } from "../git/diff.ts";
import { extractCodeAnchorsFromMarkdown } from "../workspaces/predev-analysis.ts";
import type { DiffFileArtifact, PlanReconciliation } from "./types.ts";

const BACKTICK_PATH_RE =
  /`([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+\.[A-Za-z0-9]{1,12})(?::L?\d+(?:-L?\d+)?)?`/g;

const LINK_PATH_RE =
  /\[[^\]]+\]\((?:file:\/\/\/?)?([^)#?\s]+\.[A-Za-z0-9]{1,12})(?:#L\d+(?:-L?\d+)?)?\)/g;

function cleanCandidatePath(raw: string): string {
  const stripped = raw
    .trim()
    .replace(/^`+|`+$/g, "")
    .replace(/:L?\d+(?:-L?\d+)?$/i, "")
    .replace(/^\.\//, "");
  return normalizeGitPath(stripped);
}

/** 从 Plan Markdown 中提取所有疑似目标文件路径（支持 `repo:path` 与普通相对路径）。 */
export function extractPlannedFilesFromMarkdown(
  markdown: string,
  repoAliases: string[],
  maxItems = 50,
): string[] {
  if (!markdown || !markdown.trim()) return [];
  const out: string[] = [];
  const seen = new Set<string>();

  const push = (val: string) => {
    const cleaned = cleanCandidatePath(val);
    if (!cleaned || cleaned.includes("..") || /^https?:\/\//i.test(cleaned)) return;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    if (out.length < maxItems) out.push(cleaned);
  };

  for (const anchor of extractCodeAnchorsFromMarkdown(markdown, repoAliases, maxItems)) {
    push(anchor);
  }
  for (const match of markdown.matchAll(BACKTICK_PATH_RE)) {
    if (match[1]) push(match[1]);
  }
  for (const match of markdown.matchAll(LINK_PATH_RE)) {
    const raw = match[1] || "";
    if (!raw || /^https?:\/\//i.test(raw)) continue;
    // Strip leading absolute path prefixes if matching a known repo alias segment
    let rel = normalizeGitPath(raw);
    for (const alias of repoAliases) {
      const marker = `/${alias}/`;
      const idx = rel.toLowerCase().lastIndexOf(marker.toLowerCase());
      if (idx >= 0) {
        rel = `${alias}:${rel.slice(idx + marker.length)}`;
        break;
      }
    }
    if (!rel.startsWith("/") && !/^[A-Za-z]:\//.test(rel)) {
      push(rel);
    }
  }
  return out;
}

function diffMatchesPlanned(planned: string, diff: DiffFileArtifact): boolean {
  const normPlanned = planned.toLowerCase();
  const normRepoPath = `${diff.repoAlias}/${diff.path}`.toLowerCase();
  const normColonPath = `${diff.repoAlias}:${diff.path}`.toLowerCase();
  const normRelPath = diff.path.toLowerCase();
  if (
    normPlanned === normColonPath ||
    normPlanned === normRepoPath ||
    normPlanned === normRelPath
  ) {
    return true;
  }
  if (normRelPath.endsWith(`/${normPlanned}`) || normPlanned.endsWith(`/${normRelPath}`)) {
    return true;
  }
  return false;
}

/** 对比 Plan 提及的文件清单与当前多仓真实 Git 变更，生成三栏对账结果。 */
export function reconcilePlanAgainstDiffs(
  markdown: string,
  repoAliases: string[],
  diffs: DiffFileArtifact[],
): PlanReconciliation | undefined {
  const plannedFiles = extractPlannedFilesFromMarkdown(markdown, repoAliases);
  if (plannedFiles.length === 0) return undefined;

  const matchedChanged: string[] = [];
  const untouchedPlanned: string[] = [];
  const matchedDiffKeys = new Set<string>();

  for (const planned of plannedFiles) {
    const hits = diffs.filter((diff) => diffMatchesPlanned(planned, diff));
    if (hits.length > 0) {
      matchedChanged.push(planned);
      for (const hit of hits) {
        matchedDiffKeys.add(`${hit.repoAlias}:${hit.path}`);
      }
    } else {
      untouchedPlanned.push(planned);
    }
  }

  const unplannedChanged = diffs
    .filter((diff) => !matchedDiffKeys.has(`${diff.repoAlias}:${diff.path}`))
    .map((diff) => `${diff.repoAlias}:${diff.path}`)
    .slice(0, 40);

  return {
    plannedFiles,
    matchedChanged,
    untouchedPlanned,
    unplannedChanged,
  };
}
