import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { estimateTokens } from "../runtime/index.ts";
import { parseSkillMarkdown } from "./frontmatter.ts";
import type { LoadedSkillDocument, SkillPublicSummary } from "./types.ts";

const BUILTIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "builtin");

function readSkillsFromDir(
  dir: string,
  source: "builtin" | "user",
): Map<string, LoadedSkillDocument> {
  const result = new Map<string, LoadedSkillDocument>();
  if (!fs.existsSync(dir)) return result;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return result;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillFile = path.join(dir, entry.name, "SKILL.md");
    if (!fs.existsSync(skillFile)) continue;
    try {
      const raw = fs.readFileSync(skillFile, "utf8");
      const parsed = parseSkillMarkdown(raw, `${source}:${entry.name}/SKILL.md`);
      if (parsed.manifest.id !== entry.name) {
        throw new Error(
          `${skillFile} 中的 id (${parsed.manifest.id}) 与目录名 (${entry.name}) 不一致`,
        );
      }
      result.set(parsed.manifest.id, {
        manifest: parsed.manifest,
        prompt: parsed.prompt,
        raw,
        source,
        filePath: skillFile,
        promptTokens: estimateTokens(parsed.prompt),
      });
    } catch (failure) {
      if (source === "builtin") throw failure;
      console.warn(
        `[skills] 跳过无效的用户自定义 Skill（${skillFile}）：`,
        failure instanceof Error ? failure.message : failure,
      );
    }
  }
  return result;
}

export function loadSkillRegistry(userSkillsDir?: string): Map<string, LoadedSkillDocument> {
  const registry = readSkillsFromDir(BUILTIN_DIR, "builtin");
  if (userSkillsDir) {
    const overrides = readSkillsFromDir(userSkillsDir, "user");
    for (const [id, doc] of overrides.entries()) {
      registry.set(id, doc);
    }
  }
  return registry;
}

export function getBuiltinSkillDocument(id: string): LoadedSkillDocument {
  const file = path.join(BUILTIN_DIR, id, "SKILL.md");
  if (!fs.existsSync(file)) throw new Error(`内置 Skill 不存在：${id}`);
  const raw = fs.readFileSync(file, "utf8");
  const parsed = parseSkillMarkdown(raw, `builtin:${id}/SKILL.md`);
  return {
    manifest: parsed.manifest,
    prompt: parsed.prompt,
    raw,
    source: "builtin",
    filePath: file,
    promptTokens: estimateTokens(parsed.prompt),
  };
}

export function listSkillSummaries(userSkillsDir?: string): SkillPublicSummary[] {
  const registry = loadSkillRegistry(userSkillsDir);
  return [...registry.values()]
    .map((doc) => ({
      ...doc.manifest,
      source: doc.source,
      promptTokens: doc.promptTokens,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

export function buildSkillIndexPrompt(skills: SkillPublicSummary[]): string {
  const autoRoutable = skills.filter((skill) => !skill.explicitOnly);
  if (!autoRoutable.length) return "";
  const lines = [
    "可用应用内 Skills（用户可通过 /skill-id 显式调用，你也可在命中对应意图时通过 run_skill 或 load_skill 工具调用）：",
    ...autoRoutable.map(
      (skill) =>
        `- /${skill.id}（${skill.name}，${skill.mode === "isolated" ? "独立子执行" : "内联指导"}）：${skill.description}`,
    ),
  ];
  return lines.join("\n");
}
