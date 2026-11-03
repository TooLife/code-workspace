import { PUSH_PLAN_DEFAULT_PROJECT, PUSH_PLAN_DEFAULT_TYPE } from "@code-workspace/core";
import type { FastifyInstance } from "fastify";
import { getConfig, setConfig } from "../../infrastructure/config-store.ts";
import type { WorkbenchContextManager } from "../../infrastructure/context.ts";
import type { WorkbenchDatabase } from "../../infrastructure/database.ts";
import { now } from "../../shared/time.ts";
import { versionDetail } from "./queries.ts";

type PushPlanSettings = { projectName: string; versionType: string };
const SETTINGS_KEY = "push-plan";
const FIELDS = ["projectName", "versionType", "wiki", "scripts", "configs"] as const;
/** Requirement bodies are prompt material, not a document store; cap each one and the total. */
const MAX_REQUIREMENT_CHARS = 6000;
const MAX_SOURCE_CHARS = 60000;

function defaults(db: WorkbenchDatabase): PushPlanSettings {
  const stored = getConfig<Partial<PushPlanSettings>>(db, SETTINGS_KEY) || {};
  return {
    projectName: stored.projectName ?? PUSH_PLAN_DEFAULT_PROJECT,
    versionType: stored.versionType ?? PUSH_PLAN_DEFAULT_TYPE,
  };
}

function storedPlan(db: WorkbenchDatabase, versionId: string) {
  return db
    .prepare(
      "SELECT project_name AS projectName, version_type AS versionType, wiki, scripts, configs FROM push_plans WHERE version_id=?",
    )
    .get(versionId) as
    | { projectName: string; versionType: string; wiki: string; scripts: string; configs: string }
    | undefined;
}

export function pushPlanDraft(db: WorkbenchDatabase, versionId: string) {
  const detail = versionDetail(db, versionId);
  if (!detail) return undefined;
  const saved = storedPlan(db, versionId);
  const fallback = defaults(db);
  return {
    versionName: String(detail.name ?? ""),
    releaseDate: (detail.releaseDate as string | null) ?? null,
    projectName: saved?.projectName || fallback.projectName,
    versionType: saved?.versionType || fallback.versionType,
    wiki: saved?.wiki || "",
    scripts: saved?.scripts || "",
    configs: saved?.configs || "",
    requirements: ((detail.requirements as Array<{ key: string; title: string }>) || []).map(
      (item) => ({ key: item.key, title: item.title }),
    ),
    repositories: (
      (detail.repositories as Array<{
        id: string;
        alias: string;
        branches: string[];
        commitCompareBranch?: string;
      }>) || []
    ).map((repository) => ({
      repositoryId: repository.id,
      alias: repository.alias,
      branches: repository.branches || [],
      commitCompareBranch: repository.commitCompareBranch,
    })),
  };
}

export function registerPushPlans(app: FastifyInstance, contexts: WorkbenchContextManager) {
  app.get("/api/settings/push-plan", async () => defaults(contexts.current().db));
  app.patch("/api/settings/push-plan", async (request, reply) => {
    const body = (request.body ?? {}) as Partial<PushPlanSettings>;
    const current = defaults(contexts.current().db);
    for (const field of ["projectName", "versionType"] as const)
      if (body[field] !== undefined && typeof body[field] !== "string")
        return reply.code(400).send({ error: "配置格式无效" });
    const next: PushPlanSettings = {
      projectName: body.projectName?.trim() ?? current.projectName,
      versionType: body.versionType?.trim() ?? current.versionType,
    };
    setConfig(contexts.forWrite().db, SETTINGS_KEY, next);
    return next;
  });
  app.get("/api/versions/:id/push-plan", async (request, reply) => {
    const value = pushPlanDraft(contexts.current().db, (request.params as { id: string }).id);
    return value ?? reply.code(404).send({ error: "版本不存在" });
  });
  app.put("/api/versions/:id/push-plan", async (request, reply) => {
    const { db } = contexts.forWrite();
    const { id } = request.params as { id: string };
    if (!versionDetail(db, id)) return reply.code(404).send({ error: "版本不存在" });
    const body = (request.body ?? {}) as Partial<Record<(typeof FIELDS)[number], string>>;
    if (FIELDS.some((field) => body[field] !== undefined && typeof body[field] !== "string"))
      return reply.code(400).send({ error: "推送计划格式无效" });
    const fallback = defaults(db);
    db.prepare(
      `INSERT INTO push_plans(version_id,project_name,version_type,wiki,scripts,configs,updated_at)
       VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(version_id) DO UPDATE SET project_name=excluded.project_name,
         version_type=excluded.version_type, wiki=excluded.wiki, scripts=excluded.scripts,
         configs=excluded.configs, updated_at=excluded.updated_at`,
    ).run(
      id,
      body.projectName ?? fallback.projectName,
      body.versionType ?? fallback.versionType,
      body.wiki ?? "",
      body.scripts ?? "",
      body.configs ?? "",
      now(),
    );
    return pushPlanDraft(db, id);
  });
  /** Everything the assistant needs to write the plan; requirement bodies never leave this call. */
  app.get("/api/versions/:id/push-plan/ai-source", async (request, reply) => {
    const { db } = contexts.current();
    const { id } = request.params as { id: string };
    const value = pushPlanDraft(db, id);
    if (!value) return reply.code(404).send({ error: "版本不存在" });
    const bodies = db
      .prepare(
        `SELECT r.key, r.title, r.content_md AS contentMd FROM requirements r
         JOIN version_requirements vr ON vr.requirement_id = r.id
         WHERE vr.version_id=? AND r.cancelled_at IS NULL ORDER BY vr.sort_order, r.key`,
      )
      .all(id) as Array<{ key: string; title: string; contentMd: string }>;
    let budget = MAX_SOURCE_CHARS;
    return {
      ...value,
      requirements: bodies.map((item) => {
        const content = (item.contentMd || "").slice(0, Math.min(MAX_REQUIREMENT_CHARS, budget));
        budget = Math.max(0, budget - content.length);
        return { key: item.key, title: item.title, contentMd: content };
      }),
    };
  });
}
