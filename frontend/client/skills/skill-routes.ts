import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { isValidAiModelRole, type AiModelRole } from "../runtime/index.ts";
import {
  isTeamModeEnabled,
  readState,
  resolveDisabledSkills,
  stateDirectory,
  writeState,
} from "../state.ts";
import { isDefaultDisabledSkill, isTeamOnlySkill } from "./defaults.ts";
import { DECLARATIVE_TOOL_CATALOG, isSupportedDeclarativeTool } from "./declarative-runner.ts";
import { parseSkillMarkdown, serializeSkillMarkdown } from "./frontmatter.ts";
import { loadSkillRegistry } from "./registry.ts";
import {
  getSkillDocument,
  getSkillJob,
  hasBuiltinSkillHandler,
  isSkillRunnableIsolated,
  listActiveSkillSummaries,
  userSkillsDirectory,
} from "./runner.ts";
import type { SkillManifest, SkillTargetEntity } from "./types.ts";

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const VALID_ENTITIES = new Set<SkillTargetEntity>([
  "release",
  "repository",
  "workspace",
  "requirement",
  "none",
]);

export function registerSkillRoutes(app: FastifyInstance, home = stateDirectory()) {
  app.get("/local/skills", async () => {
    const items = listActiveSkillSummaries(home);
    return { items };
  });

  app.get("/local/skills/catalog", async () => {
    const builtins = loadSkillRegistry();
    const merged = loadSkillRegistry(userSkillsDirectory(home));
    const state = readState(home);
    const teamEnabled = isTeamModeEnabled(state);
    const disabledSet = new Set(resolveDisabledSkills(state));
    const items = [...merged.values()]
      .filter((doc) => teamEnabled || !isTeamOnlySkill(doc.manifest.id))
      .map((doc) => {
        const isBuiltin = builtins.has(doc.manifest.id);
        const hasUserOverride = isBuiltin && doc.source === "user";
        const runnable = doc.manifest.mode === "inline" || isSkillRunnableIsolated(doc);
        const runnerKind =
          doc.manifest.mode === "inline"
            ? "inline"
            : hasBuiltinSkillHandler(doc.manifest.id)
              ? "builtin"
              : "declarative";
        return {
          ...doc.manifest,
          source: doc.source,
          isBuiltin,
          hasUserOverride,
          runnable,
          runnerKind,
          enabled: !disabledSet.has(doc.manifest.id),
          promptTokens: doc.promptTokens,
          prompt: doc.prompt,
        };
      })
      .sort((a, b) => a.id.localeCompare(b.id));
    const builtinCount = items.filter((item) => item.isBuiltin).length;
    const enabledCount = items.filter((item) => item.enabled).length;
    return {
      items,
      summary: {
        total: items.length,
        builtinCount,
        customCount: items.length - builtinCount,
        enabledCount,
      },
      declarativeTools: DECLARATIVE_TOOL_CATALOG,
      userSkillsDir: userSkillsDirectory(home),
    };
  });

  app.put("/local/skills/:id/enabled", async (request, reply) => {
    const id = (request.params as { id: string }).id.trim();
    const body = (request.body ?? {}) as { enabled?: boolean };
    const doc = getSkillDocument(id, home);
    if (!doc) {
      return reply.code(404).send({ code: "SKILL_NOT_FOUND", message: `未找到 Skill：${id}` });
    }
    const state = readState(home);
    if (isTeamOnlySkill(id) && !isTeamModeEnabled(state)) {
      return reply.code(400).send({
        code: "TEAM_MODE_DISABLED",
        message: `Skill「/${id}」属于团队协作模式，请先前往「设置 → 团队与共享」开启团队协作模式。`,
      });
    }
    const enabled = body.enabled !== false;
    const disabled = new Set(state.disabledSkills ?? []);
    const enabledOverrides = new Set(state.enabledSkills ?? []);
    if (enabled) {
      disabled.delete(id);
      if (isDefaultDisabledSkill(id)) enabledOverrides.add(id);
    } else {
      enabledOverrides.delete(id);
      if (!isDefaultDisabledSkill(id)) disabled.add(id);
    }
    writeState(
      {
        ...state,
        disabledSkills: [...disabled].sort(),
        enabledSkills: [...enabledOverrides].sort(),
      },
      home,
    );
    return { id, enabled, disabledSkills: resolveDisabledSkills(readState(home)) };
  });

  app.get("/local/skills/:id", async (request, reply) => {
    const id = (request.params as { id: string }).id;
    const doc = getSkillDocument(id, home);
    if (!doc) {
      return reply.code(404).send({ code: "SKILL_NOT_FOUND", message: `未找到 Skill：${id}` });
    }
    return {
      ...doc.manifest,
      source: doc.source,
      promptTokens: doc.promptTokens,
      prompt: doc.prompt,
    };
  });

  app.put("/local/skills/:id", async (request) => {
    const id = (request.params as { id: string }).id.trim();
    if (!ID_PATTERN.test(id)) {
      throw new Error("Skill ID 仅允许小写字母、数字和连字符（最多 64 字符）");
    }
    const body = (request.body ?? {}) as {
      name?: string;
      description?: string;
      mode?: string;
      modelRole?: string;
      longRunning?: boolean;
      targetEntity?: string;
      tools?: string[];
      triggers?: string[];
      budget?: { maxRounds?: number; maxTokens?: number; timeoutMs?: number };
      prompt?: string;
    };
    const isBuiltin = hasBuiltinSkillHandler(id);
    const mode = body.mode === "inline" ? "inline" : "isolated";
    const name = String(body.name || "").trim();
    const description = String(body.description || "").trim();
    const prompt = String(body.prompt || "").trim();
    if (!name) throw new Error("请填写 Skill 名称");
    if (!description) throw new Error("请填写 Skill 描述");
    if (!prompt) throw new Error("请填写 Skill 提示词正文");

    const targetEntity: SkillTargetEntity = VALID_ENTITIES.has(
      body.targetEntity as SkillTargetEntity,
    )
      ? (body.targetEntity as SkillTargetEntity)
      : "none";

    const tools = Array.isArray(body.tools)
      ? [...new Set(body.tools.map((item) => String(item).trim()).filter(Boolean))]
      : [];
    if (mode === "isolated" && !isBuiltin) {
      const invalid = tools.filter((t) => !isSupportedDeclarativeTool(t));
      if (invalid.length > 0) {
        throw new Error(`自定义隔离 Skill 包含不受支持的工具：${invalid.join("、")}`);
      }
    }

    const triggers = Array.isArray(body.triggers)
      ? [...new Set(body.triggers.map((item) => String(item).trim()).filter(Boolean))]
      : [];
    const modelRole: AiModelRole | undefined =
      body.modelRole && isValidAiModelRole(body.modelRole) ? body.modelRole : undefined;

    const budget: SkillManifest["budget"] = {};
    if (body.budget?.maxRounds && body.budget.maxRounds > 0) {
      budget.maxRounds = Math.min(40, Math.round(body.budget.maxRounds));
    }
    if (body.budget?.maxTokens && body.budget.maxTokens > 0) {
      budget.maxTokens = Math.min(280_000, Math.round(body.budget.maxTokens));
    }
    if (body.budget?.timeoutMs && body.budget.timeoutMs > 0) {
      budget.timeoutMs = Math.min(240_000, Math.round(body.budget.timeoutMs));
    }

    const manifest: SkillManifest = {
      id,
      name,
      description,
      mode,
      ...(mode === "isolated" && !isBuiltin ? { runner: "declarative" as const } : {}),
      ...(modelRole ? { modelRole } : {}),
      longRunning: Boolean(body.longRunning),
      targetEntity,
      tools,
      triggers,
      budget,
    };

    const markdown = serializeSkillMarkdown(manifest, prompt);
    // Validate round-trip before persisting to disk
    parseSkillMarkdown(markdown, `user:${id}/SKILL.md`);

    const dir = path.join(userSkillsDirectory(home), id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), markdown, "utf8");

    const saved = getSkillDocument(id, home);
    return {
      ...(saved?.manifest ?? manifest),
      source: "user" as const,
      promptTokens: saved?.promptTokens ?? 0,
      prompt: saved?.prompt ?? prompt,
    };
  });

  app.delete("/local/skills/:id", async (request, reply) => {
    const id = (request.params as { id: string }).id.trim();
    if (!ID_PATTERN.test(id)) {
      return reply.code(400).send({ code: "INVALID_SKILL_ID", message: "Skill ID 格式无效" });
    }
    const dir = path.join(userSkillsDirectory(home), id);
    if (!fs.existsSync(dir)) {
      if (hasBuiltinSkillHandler(id)) {
        return reply.code(400).send({
          code: "BUILTIN_SKILL_READONLY",
          message: `内置 Skill「/${id}」不可删除（仅可删除本机自定义或覆写副本）`,
        });
      }
      return reply
        .code(404)
        .send({ code: "SKILL_NOT_FOUND", message: `未找到自定义 Skill：${id}` });
    }
    fs.rmSync(dir, { recursive: true, force: true });
    return { deleted: true, revertedToBuiltin: hasBuiltinSkillHandler(id) };
  });

  app.get("/local/skill-runs/:jobId", async (request, reply) => {
    const jobId = (request.params as { jobId: string }).jobId;
    const job = getSkillJob(jobId);
    if (!job) {
      return reply.code(404).send({ code: "SKILL_JOB_NOT_FOUND", message: "未找到该 Skill 任务" });
    }
    return job;
  });
}
