import { type FastifyInstance } from "fastify";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  loadCatalog,
  loadWorkbenchSettings,
  saveCatalog,
} from "../../infrastructure/config-store.ts";
import { WorkbenchContextManager } from "../../infrastructure/context.ts";
import { type JsonObject } from "../../shared/json.ts";
import { now } from "../../shared/time.ts";
import { normalizeCommitCompareBranch } from "../commits/service.ts";
import { parseRemoteUrl, parseRepositoryWrite } from "./validation.ts";
export function registerRepositoryRoutes(
  app: FastifyInstance,
  contexts: WorkbenchContextManager,
  settingsFile: string,
) {
  app.get("/api/repositories", async () => {
    const { db } = contexts.current();
    return db
      .prepare(
        `
      SELECT id, alias, canonical_path AS path, subpath, remote_url AS remoteUrl, review_enabled AS reviewEnabled, commit_compare_branch AS commitCompareBranch, updated_at AS updatedAt
      FROM repositories ORDER BY alias
    `,
      )
      .all();
  });

  app.get("/api/repositories/:id", async (request, reply) => {
    const { db } = contexts.current();
    const { id } = request.params as { id: string };
    const repository = db
      .prepare(
        `
      SELECT id, alias, canonical_path AS path, subpath, remote_url AS remoteUrl, review_enabled AS reviewEnabled, commit_compare_branch AS commitCompareBranch
      FROM repositories WHERE id = ?
    `,
      )
      .get(id) as JsonObject | undefined;
    if (!repository) return reply.code(404).send({ error: "仓库不存在" });
    if (
      !String(repository.remoteUrl || "").trim() &&
      typeof repository.path === "string" &&
      repository.path
    ) {
      const cwd = repository.path;
      const readGit = (args: string[]) =>
        new Promise<string>((resolve) => {
          execFile(
            "git",
            ["-C", cwd, ...args],
            { timeout: 3000, maxBuffer: 65536 },
            (error, stdout) => resolve(error ? "" : stdout.trim()),
          );
        });
      const remotes = (await readGit(["remote"])).split(/\r?\n/).filter(Boolean);
      const remote = remotes.includes("origin") ? "origin" : remotes[0];
      if (remote) {
        const url = await readGit(["config", "--get", "remote." + remote + ".url"]);
        // Do not expose credentials embedded in HTTP remote URLs.
        repository.remoteUrl = url.replace(/(https?:\/\/)[^/@\s]+@/gi, "$1");
      }
    }
    const requirements = db
      .prepare(
        "SELECT DISTINCT r.id, r.key, r.title FROM requirements r JOIN effective_requirement_repositories er ON er.requirement_id = r.id WHERE er.repository_id = ? ORDER BY r.key",
      )
      .all(id);
    return { ...repository, requirements };
  });

  app.post("/api/repositories", async (request, reply) => {
    const context = contexts.forWrite();
    const { db, parent } = context;
    const parsed = parseRepositoryWrite(
      request.body as {
        alias?: string;
        path?: string;
        subpath?: string;
        remoteUrl?: string;
        reviewEnabled?: boolean;
        commitCompareBranch?: string;
      },
    );
    if ("error" in parsed) return reply.code(400).send({ error: parsed.error });
    const { alias, localPath, subpath, remoteUrl, reviewEnabled, commitCompareBranch } = parsed;
    if (db.prepare("SELECT id FROM jobs WHERE state IN ('pending','running') LIMIT 1").get())
      return reply.code(409).send({ error: "工作台有任务运行中，请完成后新增仓库" });
    const catalog = loadCatalog(db, parent);
    if (
      catalog.repos.some((repo) => repo.alias === alias) ||
      db.prepare("SELECT id FROM repositories WHERE alias=?").get(alias)
    )
      return reply.code(409).send({ error: "仓库别名已存在" });
    const original = structuredClone(catalog);
    try {
      if (localPath) {
        catalog.repos.push({
          alias,
          path: path.resolve(localPath),
          subpath,
          lastFormBranch: "",
          lastFromMode: "worktree",
        });
        saveCatalog(db, catalog);
        context.reindex();
        db.prepare(
          "UPDATE repositories SET remote_url=?,review_enabled=?,commit_compare_branch=?,updated_at=? WHERE alias=?",
        ).run(remoteUrl || null, reviewEnabled, commitCompareBranch, now(), alias);
      } else {
        db.prepare(
          "INSERT INTO repositories(id, alias, canonical_path, subpath, remote_url, source_hash, review_enabled, commit_compare_branch, updated_at) VALUES (?, ?, '', ?, ?, 'manual', ?, ?, ?)",
        ).run(randomUUID(), alias, subpath, remoteUrl, reviewEnabled, commitCompareBranch, now());
      }
    } catch {
      if (localPath) saveCatalog(db, original);
      return reply.code(500).send({ error: "保存失败，已恢复仓库目录配置" });
    }
    return reply
      .code(201)
      .send(
        db
          .prepare(
            "SELECT id,alias,canonical_path AS path,subpath,remote_url AS remoteUrl,review_enabled AS reviewEnabled, commit_compare_branch AS commitCompareBranch FROM repositories WHERE alias=?",
          )
          .get(alias),
      );
  });

  app.patch("/api/repositories/:id", async (request, reply) => {
    const context = contexts.forWrite();
    const { db, parent } = context;
    const { id } = request.params as { id: string };
    const row = db
      .prepare(
        "SELECT alias,remote_url,review_enabled,commit_compare_branch FROM repositories WHERE id = ?",
      )
      .get(id) as
      | {
          alias: string;
          remote_url: string | null;
          review_enabled: number;
          commit_compare_branch: string;
        }
      | undefined;
    if (!row) return reply.code(404).send({ error: "仓库不存在" });
    const body = request.body as {
      path?: string;
      subpath?: string;
      remoteUrl?: string;
      reviewEnabled?: boolean;
      commitCompareBranch?: string;
    };
    if (
      !body ||
      typeof body.path !== "string" ||
      typeof body.subpath !== "string" ||
      (body.remoteUrl !== undefined && typeof body.remoteUrl !== "string")
    )
      return reply.code(400).send({ error: "仓库配置格式无效" });
    if (body.reviewEnabled !== undefined && typeof body.reviewEnabled !== "boolean")
      return reply.code(400).send({ error: "审查开关格式无效" });
    const commitCompareBranch = normalizeCommitCompareBranch(
      body.commitCompareBranch === undefined ? row.commit_compare_branch : body.commitCompareBranch,
    );
    if (!commitCompareBranch)
      return reply
        .code(400)
        .send({ error: "Commit 对比分支无效，请填写远端分支名，如 production 或 origin/main" });
    const localPath = body.path.trim(),
      subpath = body.subpath.trim(),
      remoteUrl = (body.remoteUrl ?? row.remote_url ?? "").trim();
    if (!localPath && !remoteUrl)
      return reply.code(400).send({ error: "请配置本地路径或远程仓库地址" });
    if (!parseRemoteUrl(remoteUrl))
      return reply
        .code(400)
        .send({ error: "请填写 HTTPS 或 SSH 仓库地址，不要在地址中包含密码或令牌" });
    if (
      (localPath && !path.isAbsolute(localPath)) ||
      path.isAbsolute(subpath) ||
      subpath.split(/[\\/]/).includes("..")
    )
      return reply.code(400).send({ error: "请填写绝对本地路径和有效相对子目录" });
    if (localPath)
      try {
        if (!fs.statSync(localPath).isDirectory()) throw new Error();
      } catch {
        return reply.code(400).send({ error: "本地仓库路径不存在或不是目录" });
      }
    if (db.prepare("SELECT id FROM jobs WHERE state IN ('pending','running') LIMIT 1").get())
      return reply.code(409).send({ error: "工作台有任务运行中，请完成后修改仓库配置" });
    loadWorkbenchSettings(settingsFile, parent);
    const catalog = loadCatalog(db, parent);
    const original = structuredClone(catalog);
    if (localPath) {
      let target = catalog.repos.find((repo) => repo.alias === row.alias);
      if (!target) {
        target = {
          alias: row.alias,
          path: localPath,
          subpath: "",
          lastFormBranch: "",
          lastFromMode: "worktree",
        };
        catalog.repos.push(target);
      }
      target.path = path.resolve(localPath);
      target.subpath = subpath;
    } else catalog.repos = catalog.repos.filter((repo) => repo.alias !== row.alias);
    try {
      saveCatalog(db, catalog);
      context.reindex();
      db.prepare(
        "UPDATE repositories SET canonical_path=?,subpath=?,remote_url=?,review_enabled=?,commit_compare_branch=?,updated_at=? WHERE id=?",
      ).run(
        localPath ? path.resolve(localPath) : "",
        subpath,
        remoteUrl || null,
        body.reviewEnabled === undefined ? row.review_enabled : Number(body.reviewEnabled),
        commitCompareBranch,
        new Date().toISOString(),
        id,
      );
    } catch {
      saveCatalog(db, original);
      return reply.code(500).send({ error: "保存失败，已恢复仓库目录配置" });
    }
    return db
      .prepare(
        "SELECT id,alias,canonical_path AS path,subpath,remote_url AS remoteUrl, review_enabled AS reviewEnabled, commit_compare_branch AS commitCompareBranch FROM repositories WHERE id=?",
      )
      .get(id);
  });

  app.delete("/api/repositories/:id", async (request, reply) => {
    const context = contexts.forWrite();
    const { db, parent } = context;
    const { id } = request.params as { id: string };
    if (db.prepare("SELECT id FROM jobs WHERE state IN ('pending','running') LIMIT 1").get())
      return reply.code(409).send({ error: "工作台有任务运行中，请完成后删除" });
    context.reindex();
    const repository = db.prepare("SELECT alias FROM repositories WHERE id=?").get(id) as
      { alias: string } | undefined;
    if (!repository) return reply.code(404).send({ error: "仓库不存在" });
    const requirements = db
      .prepare("SELECT COUNT(*) AS count FROM requirement_repositories WHERE repository_id=?")
      .get(id) as { count: number };
    const workspaces = db
      .prepare("SELECT COUNT(*) AS count FROM workspace_repositories WHERE repository_id=?")
      .get(id) as { count: number };
    if (requirements.count || workspaces.count)
      return reply
        .code(409)
        .send({ error: "仓库仍有需求映射或 Workspace 挂载（包括归档数据），请先解除关联后删除" });
    loadWorkbenchSettings(settingsFile, parent);
    const catalog = loadCatalog(db, parent),
      original = structuredClone(catalog);
    catalog.repos = catalog.repos.filter((repo) => repo.alias !== repository.alias);
    try {
      db.transaction(() => {
        saveCatalog(db, catalog);
        db.prepare("DELETE FROM repositories WHERE id=?").run(id);
      })();
    } catch {
      saveCatalog(db, original);
      return reply.code(409).send({ error: "删除失败，仓库登记已保留" });
    }
    return { success: true };
  });
}
