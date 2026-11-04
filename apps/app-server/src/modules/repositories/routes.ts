import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import type { WorkbenchContextManager } from "../../infrastructure/context.ts";
import { normalizeCommitCompareBranch } from "../commits/service.ts";
import { parseRemoteUrl } from "./validation.ts";

const SUMMARY_JSON_MAX = 200_000;

const LIST_SELECT =
  "SELECT id,alias,'' AS path,subpath,remote_url AS remoteUrl,review_enabled AS reviewEnabled,commit_compare_branch AS commitCompareBranch,ai_summary_enabled AS aiSummaryEnabled FROM repositories";

const DETAIL_SELECT = LIST_SELECT.replace(
  "ai_summary_enabled AS aiSummaryEnabled",
  "ai_summary_enabled AS aiSummaryEnabled,ai_summary_json,ai_summary_head,ai_summary_updated_at,ai_summary_error",
);

function attachSummary(row: Record<string, unknown>) {
  const json = row.ai_summary_json;
  const head = row.ai_summary_head;
  const updatedAt = row.ai_summary_updated_at;
  const error = row.ai_summary_error;
  delete row.ai_summary_json;
  delete row.ai_summary_head;
  delete row.ai_summary_updated_at;
  delete row.ai_summary_error;
  let aiSummary: unknown = null;
  if (typeof json === "string" && json) {
    try {
      aiSummary = JSON.parse(json);
    } catch {
      aiSummary = null;
    }
  }
  return {
    ...row,
    aiSummary,
    aiSummaryHead: typeof head === "string" && head ? head : null,
    aiSummaryUpdatedAt: typeof updatedAt === "string" && updatedAt ? updatedAt : null,
    aiSummaryError: typeof error === "string" && error ? error : null,
  };
}

/** Repository definitions are shared; local paths belong exclusively to an assistant. */
export function registerRepositoryRoutes(
  app: FastifyInstance,
  contexts: WorkbenchContextManager,
  _settingsFile: string,
) {
  app.get("/api/repositories", async () =>
    contexts
      .current()
      .db.prepare(LIST_SELECT + " ORDER BY alias")
      .all(),
  );
  app.get("/api/repositories/:id", async (request, reply) => {
    const db = contexts.current().db;
    const { id } = request.params as { id: string };
    const row = db.prepare(DETAIL_SELECT + " WHERE id=?").get(id) as
      Record<string, unknown> | undefined;
    if (!row) return reply.code(404).send({ error: "仓库不存在" });
    return {
      ...attachSummary(row),
      requirements: db
        .prepare(
          "SELECT DISTINCT r.id,r.key,r.title FROM requirements r JOIN effective_requirement_repositories er ON er.requirement_id=r.id WHERE er.repository_id=? ORDER BY r.key",
        )
        .all(id),
    };
  });
  async function save(request: any, reply: any, creating: boolean) {
    const db = contexts.forWrite().db;
    const id = creating ? randomUUID() : request.params.id;
    const old = creating
      ? ({} as Record<string, unknown>)
      : (db.prepare(LIST_SELECT + " WHERE id=?").get(id) as Record<string, unknown> | undefined);
    if (!old) return reply.code(404).send({ error: "仓库不存在" });
    const body = { ...old, ...request.body };
    const alias = typeof body.alias === "string" ? body.alias.trim() : "";
    const remote = typeof body.remoteUrl === "string" ? body.remoteUrl.trim() : "";
    const subpath = typeof body.subpath === "string" ? body.subpath.trim() : "";
    const branch = normalizeCommitCompareBranch(body.commitCompareBranch);
    if (
      !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(alias) ||
      !parseRemoteUrl(remote) ||
      !branch ||
      /^(\/|\\|[A-Za-z]:)/.test(subpath) ||
      subpath.split(/[\\/]/).includes("..") ||
      subpath.includes("\0")
    )
      return reply.code(400).send({ error: "仓库名称、远程地址、子目录或对比分支无效" });
    if (body.path) return reply.code(400).send({ error: "本机路径请登记到 Workspace 助手" });
    if (db.prepare("SELECT id FROM repositories WHERE alias=? AND id<>?").get(alias, id))
      return reply.code(409).send({ error: "仓库别名已存在" });
    const review = body.reviewEnabled === undefined ? 1 : Number(Boolean(body.reviewEnabled));
    const aiSummary =
      body.aiSummaryEnabled === undefined
        ? creating
          ? 0
          : Number(Boolean(old.aiSummaryEnabled))
        : Number(Boolean(body.aiSummaryEnabled));
    if (creating)
      db.prepare(
        "INSERT INTO repositories(id,alias,canonical_path,subpath,remote_url,source_hash,review_enabled,commit_compare_branch,ai_summary_enabled,updated_at) VALUES (?,?,'',?,?,'central',?,?,?,?)",
      ).run(
        id,
        alias,
        subpath,
        remote || null,
        review,
        branch,
        aiSummary,
        new Date().toISOString(),
      );
    else
      db.prepare(
        "UPDATE repositories SET alias=?,subpath=?,remote_url=?,review_enabled=?,commit_compare_branch=?,ai_summary_enabled=?,updated_at=? WHERE id=?",
      ).run(
        alias,
        subpath,
        remote || null,
        review,
        branch,
        aiSummary,
        new Date().toISOString(),
        id,
      );
    const saved = db.prepare(DETAIL_SELECT + " WHERE id=?").get(id) as Record<string, unknown>;
    return reply.code(creating ? 201 : 200).send(attachSummary(saved));
  }
  app.post("/api/repositories", (request, reply) => save(request, reply, true));
  app.patch("/api/repositories/:id", (request, reply) => save(request, reply, false));
  app.post("/api/repositories/:id/ai-summary", async (request, reply) => {
    const db = contexts.forWrite().db;
    const { id } = request.params as { id: string };
    const row = db.prepare("SELECT id FROM repositories WHERE id=?").get(id);
    if (!row) return reply.code(404).send({ error: "仓库不存在" });
    const body = (request.body ?? {}) as {
      skipped?: unknown;
      headSha?: unknown;
      summary?: unknown;
      error?: unknown;
      status?: unknown;
    };
    if (body.skipped) {
      return {
        saved: true,
        skipped: true,
        aiSummaryHead: String(body.headSha || "").slice(0, 64) || null,
      };
    }
    const status = body.status;
    if (status !== "complete" && status !== "incomplete" && status !== "failed")
      return reply.code(400).send({ error: "仓库摘要结果无效" });
    const headSha = String(body.headSha || "").slice(0, 64);
    const error = body.error ? String(body.error).slice(0, 500) : null;
    let payload = "";
    try {
      payload = JSON.stringify(body.summary ?? null);
    } catch {
      return reply.code(400).send({ error: "仓库摘要结果无效" });
    }
    if (Buffer.byteLength(payload) > SUMMARY_JSON_MAX)
      return reply.code(400).send({ error: "仓库摘要过大" });
    const updatedAt = new Date().toISOString();
    db.prepare(
      "UPDATE repositories SET ai_summary_json=?,ai_summary_head=?,ai_summary_updated_at=?,ai_summary_error=?,updated_at=? WHERE id=?",
    ).run(
      status === "failed" && !body.summary ? null : payload,
      headSha || null,
      updatedAt,
      error,
      updatedAt,
      id,
    );
    return {
      saved: true,
      aiSummary: body.summary ?? null,
      aiSummaryHead: headSha || null,
      aiSummaryUpdatedAt: updatedAt,
      aiSummaryError: error,
    };
  });
  app.delete("/api/repositories/:id", async (request, reply) => {
    const db = contexts.forWrite().db;
    const { id } = request.params as { id: string };
    if (
      db
        .prepare(
          "SELECT 1 FROM workspace_repositories WHERE repository_id=? UNION SELECT 1 FROM requirement_repositories WHERE repository_id=? LIMIT 1",
        )
        .get(id, id)
    )
      return reply.code(409).send({ error: "仓库仍有需求或 Workspace 关联，请先解除关联" });
    if (!db.prepare("DELETE FROM repositories WHERE id=?").run(id).changes)
      return reply.code(404).send({ error: "仓库不存在" });
    return { success: true };
  });
}
