import { isValidAiModelRole, type AiModelRole } from "../runtime/index.ts";
import type {
  SkillBudgetConfig,
  SkillManifest,
  SkillMode,
  SkillRunnerKind,
  SkillTargetEntity,
} from "./types.ts";

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const VALID_MODES = new Set<SkillMode>(["isolated", "inline"]);
const VALID_ENTITIES = new Set<SkillTargetEntity>([
  "release",
  "repository",
  "workspace",
  "requirement",
  "none",
]);

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseScalar(raw: string): string | number | boolean {
  const trimmed = raw.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  return unquote(trimmed);
}

/**
 * Parses a standard YAML frontmatter block (`---\n...\n---\nbody`) with strict manifest validation.
 * Supports top-level scalars, simple string lists, and one-level nested maps (e.g. `budget:`).
 */
export function parseSkillMarkdown(
  raw: string,
  fileHint = "SKILL.md",
): { manifest: SkillManifest; prompt: string } {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    throw new Error(`${fileHint} 缺少 YAML Frontmatter 起始标记 ---`);
  }
  const closingIndex = normalized.indexOf("\n---\n", 4);
  const closingAtEnd =
    closingIndex < 0 && normalized.endsWith("\n---") ? normalized.length - 4 : -1;
  const endIdx = closingIndex >= 0 ? closingIndex : closingAtEnd;
  if (endIdx < 0) {
    throw new Error(`${fileHint} 缺少 YAML Frontmatter 结束标记 ---`);
  }

  const frontmatterText = normalized.slice(4, endIdx);
  const prompt = (closingIndex >= 0 ? normalized.slice(closingIndex + 5) : "").trim();
  if (!prompt) {
    throw new Error(`${fileHint} 正文为空，请编写 Skill 提示词内容`);
  }

  const data: Record<string, unknown> = {};
  let currentKey = "";
  let currentBlockKind: "list" | "map" | "" = "";

  for (const rawLine of frontmatterText.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    if (/^\s+-\s+/.test(rawLine) && currentKey) {
      if (currentBlockKind !== "list") {
        data[currentKey] = [];
        currentBlockKind = "list";
      }
      const item = unquote(rawLine.replace(/^\s+-\s+/, ""));
      if (item) (data[currentKey] as string[]).push(item);
      continue;
    }

    if (/^\s+[a-zA-Z0-9_]+\s*:/.test(rawLine) && currentKey) {
      if (currentBlockKind !== "map") {
        data[currentKey] = {};
        currentBlockKind = "map";
      }
      const colon = trimmed.indexOf(":");
      const subKey = trimmed.slice(0, colon).trim();
      const subVal = trimmed.slice(colon + 1).trim();
      (data[currentKey] as Record<string, unknown>)[subKey] = parseScalar(subVal);
      continue;
    }

    const colon = trimmed.indexOf(":");
    if (colon <= 0) {
      throw new Error(`${fileHint} Frontmatter 语法错误：${trimmed}`);
    }
    const key = trimmed.slice(0, colon).trim();
    const rest = trimmed.slice(colon + 1).trim();
    currentKey = key;
    if (!rest) {
      currentBlockKind = "";
      data[key] = undefined;
    } else if (rest.startsWith("[") && rest.endsWith("]")) {
      currentBlockKind = "";
      const inner = rest.slice(1, -1).trim();
      data[key] = inner
        ? inner
            .split(",")
            .map((part) => unquote(part))
            .filter(Boolean)
        : [];
    } else {
      currentBlockKind = "";
      data[key] = parseScalar(rest);
    }
  }

  const id = typeof data.id === "string" ? data.id.trim() : "";
  if (!id || !ID_PATTERN.test(id)) {
    throw new Error(`${fileHint} 缺少合法字段 id（仅允许小写字母、数字和连字符）`);
  }
  const name = typeof data.name === "string" ? data.name.trim() : "";
  if (!name) throw new Error(`${fileHint} 缺少必填字段 name`);

  const description = typeof data.description === "string" ? data.description.trim() : "";
  if (!description) throw new Error(`${fileHint} 缺少必填字段 description`);

  const modeRaw = typeof data.mode === "string" ? data.mode.trim() : "";
  if (!VALID_MODES.has(modeRaw as SkillMode)) {
    throw new Error(`${fileHint} 字段 mode 必须为 isolated 或 inline`);
  }

  let runner: SkillRunnerKind | undefined;
  if (data.runner !== undefined) {
    const runnerRaw = typeof data.runner === "string" ? data.runner.trim() : "";
    if (runnerRaw !== "builtin" && runnerRaw !== "declarative") {
      throw new Error(`${fileHint} 字段 runner 必须为 builtin 或 declarative`);
    }
    runner = runnerRaw;
  }

  let modelRole: AiModelRole | undefined;
  if (data.modelRole !== undefined) {
    const roleRaw = typeof data.modelRole === "string" ? data.modelRole.trim() : "";
    if (!isValidAiModelRole(roleRaw)) {
      throw new Error(`${fileHint} 字段 modelRole 无效：${roleRaw}`);
    }
    modelRole = roleRaw;
  }

  const targetRaw =
    typeof data.targetEntity === "string" && data.targetEntity.trim()
      ? data.targetEntity.trim()
      : "none";
  if (!VALID_ENTITIES.has(targetRaw as SkillTargetEntity)) {
    throw new Error(`${fileHint} 字段 targetEntity 无效：${targetRaw}`);
  }

  const rawBudget =
    data.budget && typeof data.budget === "object" && !Array.isArray(data.budget)
      ? (data.budget as Record<string, unknown>)
      : {};
  const budget: SkillBudgetConfig = {};
  if (typeof rawBudget.maxRounds === "number" && rawBudget.maxRounds > 0) {
    budget.maxRounds = rawBudget.maxRounds;
  }
  if (typeof rawBudget.maxTokens === "number" && rawBudget.maxTokens > 0) {
    budget.maxTokens = rawBudget.maxTokens;
  }
  if (typeof rawBudget.timeoutMs === "number" && rawBudget.timeoutMs > 0) {
    budget.timeoutMs = rawBudget.timeoutMs;
  }

  const tools = Array.isArray(data.tools) ? data.tools.map(String).filter(Boolean) : [];
  const triggers = Array.isArray(data.triggers) ? data.triggers.map(String).filter(Boolean) : [];

  return {
    manifest: {
      id,
      name,
      description,
      mode: modeRaw as SkillMode,
      ...(runner ? { runner } : {}),
      ...(modelRole ? { modelRole } : {}),
      longRunning: Boolean(data.longRunning),
      ...(data.explicitOnly === true ? { explicitOnly: true } : {}),
      targetEntity: targetRaw as SkillTargetEntity,
      tools,
      triggers,
      budget,
    },
    prompt,
  };
}

function yamlScalar(value: string): string {
  const clean = value.replace(/\r?\n/g, " ").trim();
  if (/[:#[\]{}&*!|>'"%@`]/.test(clean) || clean.startsWith("-") || clean.startsWith(" ")) {
    return JSON.stringify(clean);
  }
  return clean;
}

/**
 * Serializes a SkillManifest + Markdown prompt back into a valid `SKILL.md` file.
 */
export function serializeSkillMarkdown(manifest: SkillManifest, prompt: string): string {
  const lines: string[] = [
    "---",
    `id: ${manifest.id}`,
    `name: ${yamlScalar(manifest.name)}`,
    `description: ${yamlScalar(manifest.description)}`,
    `mode: ${manifest.mode}`,
  ];
  if (manifest.runner) lines.push(`runner: ${manifest.runner}`);
  if (manifest.modelRole) lines.push(`modelRole: ${manifest.modelRole}`);
  lines.push(`longRunning: ${manifest.longRunning ? "true" : "false"}`);
  if (manifest.explicitOnly) lines.push("explicitOnly: true");
  lines.push(`targetEntity: ${manifest.targetEntity}`);
  if (manifest.tools.length > 0) {
    lines.push("tools:");
    for (const tool of manifest.tools) lines.push(`  - ${tool}`);
  }
  if (manifest.triggers.length > 0) {
    lines.push("triggers:");
    for (const trigger of manifest.triggers) lines.push(`  - ${yamlScalar(trigger)}`);
  }
  if (manifest.budget.maxRounds || manifest.budget.maxTokens || manifest.budget.timeoutMs) {
    lines.push("budget:");
    if (manifest.budget.maxRounds) lines.push(`  maxRounds: ${manifest.budget.maxRounds}`);
    if (manifest.budget.maxTokens) lines.push(`  maxTokens: ${manifest.budget.maxTokens}`);
    if (manifest.budget.timeoutMs) lines.push(`  timeoutMs: ${manifest.budget.timeoutMs}`);
  }
  lines.push("---", "", prompt.trim(), "");
  return lines.join("\n");
}
