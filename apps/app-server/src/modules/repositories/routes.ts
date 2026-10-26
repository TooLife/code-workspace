import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import type { WorkbenchContextManager } from "../../infrastructure/context.ts";
import { normalizeCommitCompareBranch } from "../commits/service.ts";
import { parseRemoteUrl } from "./validation.ts";

/** Repository definitions are shared; local paths belong exclusively to an assistant. */
export function registerRepositoryRoutes(
  app: FastifyInstance,
  contexts: WorkbenchContextManager,
  _settingsFile: string,
) {
  const select =
    "SELECT id,alias,'' AS path,subpath,remote_url AS remoteUrl,review_enabled AS reviewEnabled,commit_compare_branch AS commitCompareBranch FROM repositories";
  app.get("/api/repositories", async () =>
    contexts
      .current()
      .db.prepare(select + " ORDER BY alias")
      .all(),
  );
  app.get("/api/repositories/:id", async (request, reply) => {
    const db = contexts.current().db;
    const { id } = request.params as { id: string };
    const row = db.prepare(select + " WHERE id=?").get(id);
    if (!row) return reply.code(404).send({ error: "仓库不存在" });
    return {
      ...row,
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
    const old = creating ? {} : (db.prepare(select + " WHERE id=?").get(id) as any);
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
    if (creating)
      db.prepare(
        "INSERT INTO repositories(id,alias,canonical_path,subpath,remote_url,source_hash,review_enabled,commit_compare_branch,updated_at) VALUES (?,?,'',?,?,'central',?,?,?)",
      ).run(id, alias, subpath, remote || null, review, branch, new Date().toISOString());
    else
      db.prepare(
        "UPDATE repositories SET alias=?,subpath=?,remote_url=?,review_enabled=?,commit_compare_branch=?,updated_at=? WHERE id=?",
      ).run(alias, subpath, remote || null, review, branch, new Date().toISOString(), id);
    return reply.code(creating ? 201 : 200).send(db.prepare(select + " WHERE id=?").get(id));
  }
  app.post("/api/repositories", (request, reply) => save(request, reply, true));
  app.patch("/api/repositories/:id", (request, reply) => save(request, reply, false));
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
