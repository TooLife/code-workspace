import { loadWorkbenchSettings, saveWorkbenchSettings, loadCatalog, saveCatalog } from "./config-store.ts";
import { registerReleasePlanning, applyPlan } from "./release-planning.ts";
import { registerReleaseIntegrity } from "./release-integrity.ts";
import { registerNotifications } from "./notifications.ts";
import { registerAiSettings } from "./ai-settings.ts";
import { registerRequirementScheduling } from "./requirement-schedule.ts";
import { registerVersionSplitting } from "./version-split.ts";
import { archiveState, registerArchives } from "./archive.ts";
import { ensureRepositorySource } from "./repository-source.ts";
import { registerWorkspaceEditing } from "./workspace-edit.ts";
import { registerWorkspaceCommits, normalizeCommitCompareBranch } from "./workspace-commits.ts";
import { registerWorkspaceDeletion } from "./workspace-delete.ts";
import { randomBytes, randomUUID } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { agentSessionTarget, listAgentSessions, openAgentSession, type AgentSessionRecord } from "./agent-sessions.ts";
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import { auditVersion, validateWorkspaceSlug } from "@code-workspace/core";
import {
  isForeignAbsolutePath,
  launchIde,
  localWorkspaceMounted,
  openDirectoryPicker,
  createWorkspace,
} from "@code-workspace/runtime";
import type { Agent, Ide, RepositoryMode } from "@code-workspace/contracts";
import type { WorkbenchDatabase } from "./database.ts";
import {
  createWorkbenchContext,
  WorkbenchContextManager,
  WorkbenchSwitchingError,
  type WorkbenchContext,
  type WorkbenchContextSettings,
} from "./context.ts";

export interface ServerOptions {
  parent: string;
  projectRoot: string;
  token?: string;
  auth?: boolean;
  watch?: boolean;
  settingsFile?: string;
  shared?: boolean;
  configure?: (app: FastifyInstance, contexts: WorkbenchContextManager) => Promise<void>;
  pickDirectory?: (initialPath: string) => Promise<string | null>;
}

type JsonObject = Record<string, unknown>;

function now(): string {
  return new Date().toISOString();
}

function validGitRef(value: string): boolean {
  try {
    execFileSync("git", ["check-ref-format", "--branch", value], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function parseRemoteUrl(value: string) {
  if (!value) return true;
  if (/[\s\x00-\x1f\x7f]/.test(value)) return false;
  if (/^[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+:[^/].+/.test(value) && !value.includes("::")) return true;
  try {
    const url = new URL(value);
    return ["https:", "ssh:"].includes(url.protocol) && Boolean(url.hostname) && url.pathname.length > 1 && !url.password && !url.search && !url.hash && (url.protocol === "ssh:" || !url.username);
  } catch { return false; }
}

function parseJson<T>(value: unknown, fallback: T): T {
  try { return value ? JSON.parse(String(value)) as T : fallback; } catch { return fallback; }
}

function parseRepositoryWrite(body: { alias?: string; path?: string; subpath?: string; remoteUrl?: string; reviewEnabled?: boolean; commitCompareBranch?: string }) {
  const commitCompareBranch = normalizeCommitCompareBranch(body.commitCompareBranch);
  if (!commitCompareBranch) return { error: "Commit 对比分支无效，请填写远端分支名，如 production 或 origin/main" };
  const alias = typeof body.alias === "string" ? body.alias.trim() : "";
  const localPath = typeof body.path === "string" ? body.path.trim() : "";
  const subpath = typeof body.subpath === "string" ? body.subpath.trim() : "";
  const remoteUrl = typeof body.remoteUrl === "string" ? body.remoteUrl.trim() : "";
  if (!/^[A-Za-z0-9._-]+$/.test(alias)) return { error: "仓库别名无效，仅支持字母、数字、点、下划线和短横线" };
  if (body.reviewEnabled !== undefined && typeof body.reviewEnabled !== "boolean") return { error: "审查开关格式无效" };
  if (!localPath && !remoteUrl) return { error: "请配置本地路径或远程仓库地址" };
  if (!parseRemoteUrl(remoteUrl)) return { error: "请填写 HTTPS 或 SSH 仓库地址，不要在地址中包含密码或令牌" };
  if ((localPath && !path.isAbsolute(localPath)) || path.isAbsolute(subpath) || subpath.split(/[\\/]/).includes("..")) return { error: "请填写绝对本地路径和有效相对子目录" };
  if (localPath) try { if (!fs.statSync(localPath).isDirectory()) throw new Error(); } catch { return { error: "本地仓库路径不存在或不是目录" }; }
  return { alias, localPath, subpath, remoteUrl, reviewEnabled: body.reviewEnabled === false ? 0 : 1, commitCompareBranch };
}

function parseSelectedRepositories(db: WorkbenchDatabase, selected: Array<{ repositoryId?: string; branch?: string; fromRef?: string; mode?: RepositoryMode; subpath?: string }> | undefined) {
  if (!Array.isArray(selected) || !selected.length || new Set(selected.map((row) => row.repositoryId)).size !== selected.length) return { error: "仓库选择无效或重复" };
  const repositories: Array<JsonObject> = [];
  for (const item of selected) {
    const repo = db.prepare("SELECT id, alias, canonical_path AS path, remote_url AS remoteUrl FROM repositories WHERE id = ?").get(item.repositoryId ?? "") as JsonObject | undefined;
    const mode = item.mode ?? "worktree";
    const branch = (item.branch || (mode === "checkout" ? item.fromRef : "") || "").trim();
    const fromRef = (item.fromRef || "").trim();
    const subpath = (item.subpath || "").trim();
    if (!repo || !validGitRef(branch) || (fromRef && !validGitRef(fromRef)) || !["worktree", "checkout"].includes(mode) || subpath.split(/[\\/]/).includes("..") || path.isAbsolute(subpath) || path.win32.isAbsolute(subpath) || subpath.includes("\0")) return { error: "请选择有效仓库、分支、From 和相对 Subpath" };
    const repoPath = String(repo.path || "");
    if ((!repoPath || isForeignAbsolutePath(repoPath) || !fs.existsSync(repoPath)) && !String(repo.remoteUrl || "").trim()) return { error: "部分仓库在当前系统没有本地目录，也没有远程地址。请先在仓库管理中填写本机路径或远程地址" };
    repositories.push({ ...repo, repositoryId: item.repositoryId, branch, fromRef, mode, subpath });
  }
  return { repositories };
}

function requirementBindError(db: WorkbenchDatabase, requirementId: string) {
  if (!db.prepare("SELECT id FROM requirements WHERE id=?").get(requirementId)) return { status: 404, error: "需求不存在" };
  if (archiveState(db, "requirements", requirementId)) return { status: 409, error: "已归档需求不能关联" };
}

function presentedWorkspace(kind: string, workspaceFile: string): { kind: "local" | "virtual"; filePath: string } {
  const mounted = kind === "local" && localWorkspaceMounted(workspaceFile);
  return { kind: mounted ? "local" : "virtual", filePath: mounted ? workspaceFile : "" };
}

function requirementWorkspaceList(db: WorkbenchDatabase, requirementId: string) {
  return (db.prepare("SELECT * FROM workspaces WHERE requirement_id = ? ORDER BY kind = 'virtual', slug").all(requirementId) as JsonObject[]).map((workspace) => ({
    id: workspace.id,
    archivedAt: archiveState(db, "workspaces", String(workspace.id)),
    slug: workspace.slug,
    description: String(workspace.description || ""),
    ...presentedWorkspace(String(workspace.kind), String(workspace.workspace_file || "")),
    repositories: workspaceRepositories(db, String(workspace.id)),
  }));
}

function attachRequirementWorkspaces<T extends JsonObject>(db: WorkbenchDatabase, rows: T[]) {
  const grouped = new Map<string, Array<{ id: string; slug: string; kind: string }>>();
  for (const link of db.prepare("SELECT id, requirement_id AS requirementId, slug, kind, workspace_file AS workspaceFile FROM workspaces WHERE requirement_id IS NOT NULL ORDER BY kind = 'virtual', slug").all() as Array<{ id: string; requirementId: string; slug: string; kind: string; workspaceFile: string }>) {
    const links = grouped.get(link.requirementId) ?? [];
    links.push({ id: link.id, slug: link.slug, kind: presentedWorkspace(link.kind, link.workspaceFile).kind });
    grouped.set(link.requirementId, links);
  }
  return rows.map((row) => {
    const workspaces = grouped.get(String(row.id)) ?? [];
    const primary = workspaces.find((item) => item.kind === "local") || workspaces[0];
    return { ...row, workspaces, workspaceId: primary?.id ?? null, workspaceSlug: workspaces.map((item) => item.slug).join("、"), workspaceKind: primary?.kind ?? null };
  });
}

function requirementDetail(db: WorkbenchDatabase, id: string): JsonObject | undefined {
  const requirement = db.prepare("SELECT * FROM requirements WHERE id = ?").get(id) as JsonObject | undefined;
  if (!requirement) return undefined;
  const repositories = db.prepare(`
    SELECT rr.*, r.alias, r.canonical_path AS path, r.remote_url AS remoteUrl
    FROM requirement_repositories rr
    JOIN repositories r ON r.id = rr.repository_id
    WHERE rr.requirement_id = ? ORDER BY r.alias
  `).all(id) as JsonObject[];
  const acceptanceItems = db.prepare(
    "SELECT * FROM acceptance_items WHERE requirement_id = ? ORDER BY sort_order, id",
  ).all(id) as JsonObject[];
  const workspaces = requirementWorkspaceList(db, id);
  return {
    id: requirement.id,
    archivedAt: archiveState(db, "requirements", id),
    key: requirement.key,
    title: requirement.title,
    contentMd: requirement.content_md,
    versions: requirementVersions(db, id),
    createdAt: requirement.created_at,
    updatedAt: requirement.updated_at,
    repositories: repositories.map((repo) => ({
      repositoryId: repo.repository_id,
      alias: repo.alias,
      path: repo.path,
      remoteUrl: repo.remoteUrl,
      branch: repo.branch,
      fromRef: repo.from_ref,
      mode: repo.mode,
      subpath: repo.subpath,
    })),
    acceptanceItems: acceptanceItems.map((item) => ({
      id: item.id,
      content: item.content,
      checkedAt: item.checked_at,
      checkedBy: item.checked_by,
    })),
    workspaces,
    workspace: workspaces[0] ?? null,
  };
}

function workspaceAgentSessions(db: WorkbenchDatabase, id: string): { linked: boolean; sessions: AgentSessionRecord[] } | { error: { status: number; body: { error: string } } } {
  const row = db.prepare("SELECT kind, workspace_file FROM workspaces WHERE id = ?").get(id) as { kind: string; workspace_file: string } | undefined;
  if (!row) return { error: { status: 404, body: { error: "Workspace 不存在" } } };
  if (!localWorkspaceMounted(row.workspace_file)) return { linked: false, sessions: [] };
  const mounts = db.prepare("SELECT folder_path FROM workspace_repositories WHERE workspace_id = ?").all(id) as Array<{ folder_path: string }>;
  return { linked: true, sessions: listAgentSessions(os.homedir(), { containerDir: path.dirname(row.workspace_file), workspaceFile: row.workspace_file, mountPaths: mounts.map((mount) => mount.folder_path) }) };
}

function workspaceRepositories(db: WorkbenchDatabase, workspaceId: string): JsonObject[] {
  return (db.prepare("SELECT wr.repository_id AS repositoryId, wr.mount_alias AS alias, wr.folder_path AS folderPath, wr.branch, wr.from_ref AS fromBranch, wr.mode AS fromMode, wr.path_exists AS pathExists, r.commit_compare_branch AS commitCompareBranch FROM workspace_repositories wr JOIN repositories r ON r.id=wr.repository_id WHERE wr.workspace_id = ? ORDER BY wr.sort_order").all(workspaceId) as JsonObject[])
    .map((repo) => {
      const folderPath = String(repo.folderPath || "");
      const pathExists = Boolean(folderPath) && !isForeignAbsolutePath(folderPath) && fs.existsSync(folderPath);
      return { ...repo, pathExists };
    });
}

function validReleaseDate(value: unknown): boolean {
  if (value === null || value === undefined || value === "") return true;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T00:00:00Z");
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function requirementVersions(db: WorkbenchDatabase, id: string): JsonObject[] {
  return db.prepare("SELECT v.id, v.name, v.release_date AS releaseDate, v.published_at AS publishedAt FROM version_requirements vr JOIN versions v ON v.id = vr.version_id WHERE vr.requirement_id = ? ORDER BY v.release_date IS NULL, v.release_date, v.name").all(id) as JsonObject[];
}

function publishedRequirementVersion(db: WorkbenchDatabase, id: string) {
  return db.prepare("SELECT v.name FROM version_requirements vr JOIN versions v ON v.id = vr.version_id WHERE vr.requirement_id = ? AND v.published_at IS NOT NULL").get(id) as { name: string } | undefined;
}

function busyRequirementJob(db: WorkbenchDatabase, id: string) {
  return db.prepare("SELECT id FROM jobs WHERE state IN ('pending', 'running') AND json_extract(input_json, '$.requirementId') = ?").get(id) as { id: string } | undefined;
}

function versionOwnershipError(db: WorkbenchDatabase, ids: unknown, versionId: string): string | null {
  if (!Array.isArray(ids) || ids.some(id => typeof id !== "string" || !id) || new Set(ids).size !== ids.length) return "需求列表无效或包含重复需求";
  for (const id of ids) {
    const requirement = db.prepare("SELECT key FROM requirements WHERE id = ?").get(id) as { key: string } | undefined;
    if (!requirement) return "需求不存在：" + id;
    const owner = db.prepare("SELECT v.name FROM version_requirements vr JOIN versions v ON v.id = vr.version_id WHERE vr.requirement_id = ? AND vr.version_id != ?").get(id, versionId) as { name: string } | undefined;
    if (owner) return requirement.key + " 已关联版本 " + owner.name + "，一个需求只能属于一个版本，请先解除原关联";
  }
  return null;
}

function versionDetail(db: WorkbenchDatabase, id: string): JsonObject | undefined {
  const version = db.prepare("SELECT * FROM versions WHERE id = ?").get(id) as JsonObject | undefined;
  if (!version) return undefined;
  const requirements = db.prepare(`
    SELECT r.id, r.key, r.title, vr.sort_order
    FROM version_requirements vr JOIN requirements r ON r.id = vr.requirement_id
    WHERE vr.version_id = ? ORDER BY vr.sort_order, r.key
  `).all(id) as JsonObject[];
  const repositoryRows = (db.prepare(`
    SELECT r.id, r.alias, r.canonical_path AS path,
      json_group_array(DISTINCT er.branch) AS branch_json
    FROM version_requirements vr
    JOIN effective_requirement_repositories er ON er.requirement_id = vr.requirement_id
    JOIN repositories r ON r.id = er.repository_id
    WHERE vr.version_id = ? GROUP BY r.id ORDER BY r.alias
  `).all(id) as JsonObject[]).map(({ branch_json, ...repo }) => {
    const branches = parseJson<string[]>(branch_json, []);
    return { ...repo, branches: branches.filter(Boolean).sort(), hasUnknownBranch: branches.includes("") };
  });
  const audit = db.prepare(
    "SELECT id, result, report_md, created_at FROM audit_runs WHERE version_id = ? ORDER BY created_at DESC LIMIT 1",
  ).get(id);
  return {
    id: version.id,
    archivedAt: version.archived_at,
    publishedAt: version.published_at,
    scheduleOrder: version.schedule_order,
    name: version.name,
    notesMd: version.notes_md,
    releaseDate: version.release_date,
    createdAt: version.created_at,
    updatedAt: version.updated_at,
    requirements,
    repositories: repositoryRows,
    latestAudit: audit ?? null,
  };
}

export async function buildServer(options: ServerOptions): Promise<FastifyInstance> {
  const fallbackParent = path.resolve(options.parent);
  const settingsFile = options.settingsFile ?? path.join(process.env.HOME || fallbackParent, ".code-workspace-manager", "settings.json");
  const initialSettings = loadWorkbenchSettings(settingsFile, fallbackParent);
  if (options.shared) { initialSettings.parentFolder = fallbackParent; initialSettings.workspaceSources = []; }
  const contextSettings = new WeakMap<WorkbenchContext, WorkbenchContextSettings>();
  const createContext = async (settings: WorkbenchContextSettings) => {
    const settingsRef = {
      ...settings,
      workspaceSources: [...settings.workspaceSources],
      tools: { ...settings.tools },
    };
    const context = await createWorkbenchContext({ settings: settingsRef, watch: options.watch, shared: options.shared });
    contextSettings.set(context, settingsRef);
    return context;
  };
  const initialContext = await createContext(initialSettings);
  const contexts = new WorkbenchContextManager(initialContext, createContext);
  const bootstrapToken = options.token ?? randomBytes(24).toString("hex");
  const sessionToken = randomBytes(24).toString("hex");
  const app = Fastify({ logger: true, bodyLimit: 1024 * 1024, trustProxy: options.shared ? ["127.0.0.1", "::1"] : false });
  await app.register(cookie);

  app.decorate("workbench", { contexts, bootstrapToken });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof WorkbenchSwitchingError) {
      return reply.code(409).send({
        code: "WORKBENCH_SWITCHING",
        error: "工作台正在切换，请稍后重试",
      });
    }
    return reply.send(error);
  });
  await options.configure?.(app, contexts);
  app.addHook("onRequest", async (request, reply) => {
    if (options.shared) return;
    const host = request.headers.host ?? "";
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) {
      return reply.code(403).send({ error: "仅允许本机访问", code: "LOCAL_ONLY" });
    }
    const origin = request.headers.origin;
    if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) {
      return reply.code(403).send({ error: "请求来源不受信任", code: "INVALID_ORIGIN" });
    }
    if (options.auth === false || request.url === "/api/health" || request.url === "/api/bootstrap" || (request.method === "POST" && request.url === "/api/session") || !request.url.startsWith("/api/")) return;
    const bearer = request.headers.authorization === `Bearer ${bootstrapToken}`;
    if (!bearer && request.cookies.workbench_session !== sessionToken) {
      return reply.code(401).send({ error: "本地会话尚未建立", code: "UNAUTHORIZED" });
    }
  });

  registerArchives(app, contexts);

  app.get("/api/health", async () => {
    const { parent } = contexts.current();
    return options.shared ? { ok: true, mode: "shared" } : { ok: true, mode: "local", parent };
  });
  app.post("/api/session", async (request, reply) => {
    // A custom header excludes form submissions; exact Origin and Fetch Metadata exclude
    // foreign pages (including other localhost ports). No CORS access is granted here.
    const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.ip);
    if (!local || request.headers.origin !== `http://${request.headers.host}` ||
        request.headers["sec-fetch-site"] !== "same-origin" || request.headers["x-workbench-session"] !== "recover") {
      return reply.code(403).send({ error: "请从本机工作台页面访问", code: "SESSION_ORIGIN_REQUIRED" });
    }
    reply.header("Cache-Control", "no-store");
    reply.setCookie("workbench_session", sessionToken, {
      httpOnly: true, sameSite: "strict", path: "/", secure: false,
    });
    return { ok: true };
  });
  app.post("/api/bootstrap", async (request, reply) => {
    const body = request.body as { token?: string };
    if (body?.token !== bootstrapToken) return reply.code(401).send({ error: "启动令牌无效" });
    reply.setCookie("workbench_session", sessionToken, {
      httpOnly: true,
      sameSite: "strict",
      path: "/",
      secure: false,
    });
    return { ok: true };
  });

  const settingsResponse = (context: WorkbenchContext) => {
    const settings = loadWorkbenchSettings(settingsFile, context.parent);
    const root = context.parent;
    return {
      ...settings,
      parentFolder: root,
      activeParent: root,
      restartRequired: false,
      paths: {
        database: path.join(root, ".workbench", "workbench.sqlite"),
        reports: path.join(root, ".workbench", "reports"),
        backups: path.join(root, ".workbench", "backups"),
        workspaces: root,
      },
    };
  };

  app.get("/api/settings", async () => {
    const context = contexts.current();
    return settingsResponse(context);
  });

  app.patch("/api/settings", async (request, reply) => {
    const context = contexts.forWrite();
    const body = request.body as {
      parentFolder?: string;
      catalogFile?: string;
      workspaceSources?: string[];
      tools?: Partial<Record<"vscode" | "cursor" | "idea" | "claude" | "codex" | "cursorCli" | "opencode", string>>;
    };
    const current = loadWorkbenchSettings(settingsFile, context.parent);
    const parentFolder = body.parentFolder ?? current.parentFolder;
    if (!path.isAbsolute(parentFolder) || !fs.existsSync(parentFolder) || !fs.statSync(parentFolder).isDirectory()) {
      return reply.code(400).send({ error: "工作台根目录必须是已存在的绝对目录" });
    }
    const requestedCatalog = current.catalogFile;
    if (!path.isAbsolute(requestedCatalog)) return reply.code(400).send({ error: "仓库目录文件必须使用绝对路径" });
    const workspaceSources = [...new Set(body.workspaceSources ?? current.workspaceSources)];
    for (const source of workspaceSources) {
      if (!path.isAbsolute(source) || !fs.existsSync(source)) {
        return reply.code(400).send({ error: `导入路径不存在或不是绝对路径：${source}` });
      }
      const stat = fs.statSync(source);
      if (!stat.isDirectory() && !(stat.isFile() && source.endsWith(".code-workspace"))) {
        return reply.code(400).send({ error: `导入文件必须是 .code-workspace：${source}` });
      }
    }
    const tools = { ...current.tools, ...(body.tools ?? {}) };
    for (const [name, command] of Object.entries(tools)) {
      if (command && !path.isAbsolute(command) && !/^[A-Za-z0-9._-]+$/.test(command)) {
        return reply.code(400).send({ error: `${name} CLI 路径或命令无效` });
      }
    }
    const resolvedParent = path.resolve(parentFolder);
    const parentChanged = resolvedParent !== context.parent;
    const oldDefaultCatalog = path.join(current.parentFolder, "repos.yaml");
    const catalogFile = parentChanged && path.resolve(requestedCatalog) === path.resolve(oldDefaultCatalog)
      ? path.join(resolvedParent, "repos.yaml")
      : path.resolve(requestedCatalog);
    const nextSettings: WorkbenchContextSettings = {
      parentFolder: resolvedParent,
      catalogFile,
      workspaceSources: workspaceSources.map((source) => path.resolve(source)),
      tools,
    };
    let active = context;
    if (parentChanged) {
      const switching = contexts.switchTo(nextSettings, (value) => saveWorkbenchSettings(settingsFile, value));
      active = await switching;
    } else {
      saveWorkbenchSettings(settingsFile, nextSettings);
      Object.assign(contextSettings.get(context)!, nextSettings);
      context.reindex();
    }
    return settingsResponse(active);
  });

  app.post("/api/dialogs/select-directory", async (request, reply) => {
    const { parent } = contexts.current();
    const body = request.body as { initialPath?: string };
    const initialPath = body?.initialPath || parent;
    if (!path.isAbsolute(initialPath) || !fs.existsSync(initialPath) || !fs.statSync(initialPath).isDirectory()) {
      return reply.code(400).send({ error: "目录选择器的初始路径必须是已存在的绝对目录" });
    }
    try {
      const selected = await (options.pickDirectory ?? openDirectoryPicker)(initialPath);
      if (!selected) return reply.code(204).send();
      if (!path.isAbsolute(selected) || !fs.existsSync(selected) || !fs.statSync(selected).isDirectory()) {
        return reply.code(502).send({ error: "系统目录选择器返回了无效路径" });
      }
      return { path: path.resolve(selected) };
    } catch (error) {
      return reply.code(501).send({
        error: error instanceof Error ? error.message : "系统目录选择器不可用，请手动输入路径",
        code: "DIRECTORY_PICKER_UNAVAILABLE",
      });
    }
  });

  app.get("/api/workspaces", async (request) => {
    const context = contexts.forWrite();
    const { db } = context;
    context.reindex();
    const query = request.query as { q?: string; includeArchived?: string };
    const rows = db.prepare("SELECT w.*, r.key AS requirement_key, r.title AS requirement_title FROM workspaces w LEFT JOIN requirements r ON r.id=w.requirement_id WHERE (? = 1 OR w.id NOT IN (SELECT id FROM archived_workspaces)) ORDER BY w.mtime DESC").all(query.includeArchived === "true" ? 1 : 0) as JsonObject[];
    const needle = (query.q ?? "").trim().toLowerCase();
    return rows.map((row) => ({
      id: row.id,
      archivedAt: archiveState(db, "workspaces", String(row.id)),
      slug: row.slug,
      ...presentedWorkspace(String(row.kind), String(row.workspace_file || "")),
      description: row.description,
      mtimeMs: row.mtime,
      requirementId: row.requirement_id,
      requirementKey: row.requirement_key ?? null,
      requirementTitle: row.requirement_title ?? null,
      repositories: workspaceRepositories(db, String(row.id)),
    })).filter((row) => !needle || JSON.stringify(row).toLowerCase().includes(needle));
  });

  app.post("/api/workspaces", async (request, reply) => {
    const context = contexts.forWrite();
    const { db, queue, parent } = context;
    const body = request.body as { slug?: string; description?: string; requirementId?: string; repositories?: Array<{ repositoryId: string; branch: string; fromRef?: string; mode?: RepositoryMode; subpath?: string }> };
    const slug = String(body.slug || "").trim();
    const requirementId = typeof body.requirementId === "string" ? body.requirementId.trim() : "";
    if (body.requirementId !== undefined && typeof body.requirementId !== "string") return reply.code(400).send({ error: "需求关联格式无效" });
    if (!validateWorkspaceSlug(slug)) return reply.code(400).send({ error: "Workspace slug 无效" });
    const parsed = parseSelectedRepositories(db, body.repositories);
    if ("error" in parsed) return reply.code(400).send({ error: parsed.error });
    if (requirementId) {
      const bind = requirementBindError(db, requirementId);
      if (bind) return reply.code(bind.status).send({ error: bind.error });
      if (db.prepare("SELECT id FROM jobs WHERE kind = 'workspace.create' AND state IN ('pending', 'running') AND json_extract(input_json, '$.requirementId') = ?").get(requirementId)) return reply.code(409).send({ error: "该需求正在创建 Workspace，请等待完成" });
    }
    if (db.prepare("SELECT id FROM jobs WHERE kind = 'workspace.create' AND state IN ('pending', 'running') AND json_extract(input_json, '$.slug') = ?").get(slug)) return reply.code(409).send({ error: "该 Workspace 正在创建，请等待完成" });
    if (db.prepare("SELECT id FROM workspaces WHERE slug = ?").get(slug) || fs.existsSync(path.join(parent, "cw-" + slug))) return reply.code(409).send({ error: "该 Workspace 名称已存在，请换一个名称" });
    const jobId = queue.create("workspace.create", { slug, requirementId: requirementId || undefined }, async (log) => {
      const repositories: Array<JsonObject & {sourcePath:string}> = [];
      for (const repo of parsed.repositories) repositories.push({ ...repo, sourcePath: await ensureRepositorySource(parent, { id: String(repo.id), alias: String(repo.alias), path: String(repo.path || ""), remoteUrl: String(repo.remoteUrl || "") }, log) });
      const result = await createWorkspace({
        parent, slug, description: String(body.description || ""),
        repositories: repositories.map((repo) => ({
          alias: String(repo.alias), sourcePath: String(repo.sourcePath), branch: String(repo.branch),
          fromBranch: String(repo.fromRef || ""), mode: String(repo.mode || "worktree") as RepositoryMode, subpath: String(repo.subpath || ""),
        })),
      }, log);
      const indexed = context.reindex().workspaces.find((workspace) => workspace.slug === slug);
      if (!indexed) throw new Error("Workspace 已创建，但重新索引未发现对应文件");
      if (requirementId) {
        const bind = requirementBindError(db, requirementId);
        if (bind) throw new Error(bind.error);
        db.prepare("UPDATE workspaces SET requirement_id=? WHERE id=?").run(requirementId, indexed.id);
      }
      return { ...result, workspaceId: indexed.id };
    });
    return reply.code(202).send({ jobId });
  });

  app.get("/api/workspaces/:id/agent-sessions", async (request, reply) => {
    const { db } = contexts.current();
    const { id } = request.params as { id: string };
    const listed = workspaceAgentSessions(db, id);
    if ("error" in listed) return reply.code(listed.error.status).send(listed.error.body);
    return listed;
  });

  app.post("/api/workspaces/:id/agent-sessions/open", async (request, reply) => {
    const { db } = contexts.current();
    const { id } = request.params as { id: string };
    const body = request.body as { tool?: string; id?: string };
    const listed = workspaceAgentSessions(db, id);
    if ("error" in listed) return reply.code(listed.error.status).send(listed.error.body);
    if (!listed.linked) return reply.code(409).send({ error: "虚拟 Workspace 没有本地目录，不能打开 Agent 会话" });
    const session = listed.sessions.find((item) => item.tool === body.tool && item.id === body.id);
    if (!session) return reply.code(404).send({ error: "会话不存在或不属于这个 Workspace" });
    const target = agentSessionTarget(session);
    if (!target) return reply.code(400).send({ error: "这个会话不能在应用里打开" });
    try {
      await openAgentSession(target);
      return reply.code(202).send({ opened: true, tool: session.tool });
    } catch (error) {
      return reply.code(503).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get("/api/workspaces/:id", async (request, reply) => {
    const { db } = contexts.current();
    const { id } = request.params as { id: string };
    const row = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as JsonObject | undefined;
    if (!row) return reply.code(404).send({ error: "Workspace 不存在" });
    return {
      id: row.id,
      archivedAt: archiveState(db, "workspaces", String(row.id)),
      slug: row.slug,
      ...presentedWorkspace(String(row.kind), String(row.workspace_file || "")),
      description: row.description,
      mtimeMs: row.mtime,
      requirementId: row.requirement_id,
      requirement: row.requirement_id ? requirementDetail(db, String(row.requirement_id)) : null,
      repositories: workspaceRepositories(db, String(row.id)),
    };
  });

  app.get("/api/repositories", async () => {
    const { db } = contexts.current();
    return db.prepare(`
      SELECT id, alias, canonical_path AS path, subpath, remote_url AS remoteUrl, review_enabled AS reviewEnabled, commit_compare_branch AS commitCompareBranch, updated_at AS updatedAt
      FROM repositories ORDER BY alias
    `).all();
  });

  app.get("/api/repositories/:id", async (request, reply) => {
    const { db } = contexts.current();
    const { id } = request.params as { id: string };
    const repository = db.prepare(`
      SELECT id, alias, canonical_path AS path, subpath, remote_url AS remoteUrl, review_enabled AS reviewEnabled, commit_compare_branch AS commitCompareBranch
      FROM repositories WHERE id = ?
    `).get(id) as JsonObject | undefined;
    if (!repository) return reply.code(404).send({ error: "仓库不存在" });
    if (!String(repository.remoteUrl || "").trim() && typeof repository.path === "string" && repository.path) {
      const cwd = repository.path;
      const readGit = (args: string[]) => new Promise<string>((resolve) => {
        execFile("git", ["-C", cwd, ...args], { timeout: 3000, maxBuffer: 65536 }, (error, stdout) => resolve(error ? "" : stdout.trim()));
      });
      const remotes = (await readGit(["remote"])).split(/\r?\n/).filter(Boolean);
      const remote = remotes.includes("origin") ? "origin" : remotes[0];
      if (remote) {
        const url = await readGit(["config", "--get", "remote." + remote + ".url"]);
        // Do not expose credentials embedded in HTTP remote URLs.
        repository.remoteUrl = url.replace(/(https?:\/\/)[^/@\s]+@/gi, "$1");
      }
    }
    const requirements = db.prepare("SELECT DISTINCT r.id, r.key, r.title FROM requirements r JOIN effective_requirement_repositories er ON er.requirement_id = r.id WHERE er.repository_id = ? ORDER BY r.key").all(id);
    return { ...repository, requirements };
  });

  registerWorkspaceEditing(app, contexts);
  registerWorkspaceCommits(app, contexts);
  registerWorkspaceDeletion(app, contexts);

  app.post("/api/repositories", async (request, reply) => {
    const context = contexts.forWrite();
    const { db, parent } = context;
    const parsed = parseRepositoryWrite(request.body as { alias?: string; path?: string; subpath?: string; remoteUrl?: string; reviewEnabled?: boolean; commitCompareBranch?: string });
    if ("error" in parsed) return reply.code(400).send({ error: parsed.error });
    const { alias, localPath, subpath, remoteUrl, reviewEnabled, commitCompareBranch } = parsed;
    if (db.prepare("SELECT id FROM jobs WHERE state IN ('pending','running') LIMIT 1").get()) return reply.code(409).send({ error: "工作台有任务运行中，请完成后新增仓库" });
    const catalog = loadCatalog(db, parent);
    if (catalog.repos.some((repo) => repo.alias === alias) || db.prepare("SELECT id FROM repositories WHERE alias=?").get(alias)) return reply.code(409).send({ error: "仓库别名已存在" });
    const original = structuredClone(catalog);
    try {
      if (localPath) {
        catalog.repos.push({ alias, path: path.resolve(localPath), subpath, lastFormBranch: "", lastFromMode: "worktree" });
        saveCatalog(db, catalog);
        context.reindex();
        db.prepare("UPDATE repositories SET remote_url=?,review_enabled=?,commit_compare_branch=?,updated_at=? WHERE alias=?").run(remoteUrl || null, reviewEnabled, commitCompareBranch, now(), alias);
      } else {
        db.prepare("INSERT INTO repositories(id, alias, canonical_path, subpath, remote_url, source_hash, review_enabled, commit_compare_branch, updated_at) VALUES (?, ?, '', ?, ?, 'manual', ?, ?, ?)").run(randomUUID(), alias, subpath, remoteUrl, reviewEnabled, commitCompareBranch, now());
      }
    } catch { if (localPath) saveCatalog(db, original); return reply.code(500).send({ error: "保存失败，已恢复仓库目录配置" }); }
    return reply.code(201).send(db.prepare("SELECT id,alias,canonical_path AS path,subpath,remote_url AS remoteUrl,review_enabled AS reviewEnabled, commit_compare_branch AS commitCompareBranch FROM repositories WHERE alias=?").get(alias));
  });

  app.patch("/api/repositories/:id", async (request, reply) => {
    const context = contexts.forWrite();
    const { db, parent } = context;
    const { id } = request.params as { id: string };
    const row = db.prepare("SELECT alias,remote_url,review_enabled,commit_compare_branch FROM repositories WHERE id = ?").get(id) as { alias: string; remote_url: string | null; review_enabled: number; commit_compare_branch: string } | undefined;
    if (!row) return reply.code(404).send({ error: "仓库不存在" });
    const body = request.body as { path?: string; subpath?: string; remoteUrl?: string; reviewEnabled?: boolean; commitCompareBranch?: string };
    if (!body || typeof body.path !== "string" || typeof body.subpath !== "string" || (body.remoteUrl !== undefined && typeof body.remoteUrl !== "string")) return reply.code(400).send({ error: "仓库配置格式无效" });
    if (body.reviewEnabled !== undefined && typeof body.reviewEnabled !== "boolean") return reply.code(400).send({ error: "审查开关格式无效" });
    const commitCompareBranch = normalizeCommitCompareBranch(body.commitCompareBranch === undefined ? row.commit_compare_branch : body.commitCompareBranch);
    if (!commitCompareBranch) return reply.code(400).send({ error: "Commit 对比分支无效，请填写远端分支名，如 production 或 origin/main" });
    const localPath = body.path.trim(), subpath = body.subpath.trim(), remoteUrl = (body.remoteUrl ?? row.remote_url ?? "").trim();
    if (!localPath && !remoteUrl) return reply.code(400).send({ error: "请配置本地路径或远程仓库地址" });
    if (!parseRemoteUrl(remoteUrl)) return reply.code(400).send({ error: "请填写 HTTPS 或 SSH 仓库地址，不要在地址中包含密码或令牌" });
    if ((localPath && !path.isAbsolute(localPath)) || path.isAbsolute(subpath) || subpath.split(/[\\/]/).includes("..")) return reply.code(400).send({ error: "请填写绝对本地路径和有效相对子目录" });
    if (localPath) try { if (!fs.statSync(localPath).isDirectory()) throw new Error(); } catch { return reply.code(400).send({ error: "本地仓库路径不存在或不是目录" }); }
    if (db.prepare("SELECT id FROM jobs WHERE state IN ('pending','running') LIMIT 1").get()) return reply.code(409).send({ error: "工作台有任务运行中，请完成后修改仓库配置" });
    const settings = loadWorkbenchSettings(settingsFile, parent);
    const catalog = loadCatalog(db, parent);
    const original = structuredClone(catalog);
    if (localPath) {
      let target = catalog.repos.find((repo) => repo.alias === row.alias);
      if (!target) { target = { alias: row.alias, path: localPath, subpath: "", lastFormBranch: "", lastFromMode: "worktree" }; catalog.repos.push(target); }
      target.path = path.resolve(localPath); target.subpath = subpath;
    } else catalog.repos = catalog.repos.filter((repo) => repo.alias !== row.alias);
    try {
      saveCatalog(db, catalog);
      context.reindex();
      db.prepare("UPDATE repositories SET canonical_path=?,subpath=?,remote_url=?,review_enabled=?,commit_compare_branch=?,updated_at=? WHERE id=?").run(localPath ? path.resolve(localPath) : "", subpath, remoteUrl || null, body.reviewEnabled === undefined ? row.review_enabled : Number(body.reviewEnabled), commitCompareBranch, new Date().toISOString(), id);
    } catch { saveCatalog(db, original); return reply.code(500).send({ error: "保存失败，已恢复仓库目录配置" }); }
    return db.prepare("SELECT id,alias,canonical_path AS path,subpath,remote_url AS remoteUrl, review_enabled AS reviewEnabled, commit_compare_branch AS commitCompareBranch FROM repositories WHERE id=?").get(id);
  });

  app.delete("/api/repositories/:id", async (request, reply) => {
    const context = contexts.forWrite(); const { db, parent } = context;
    const { id } = request.params as { id: string };
    if (db.prepare("SELECT id FROM jobs WHERE state IN ('pending','running') LIMIT 1").get()) return reply.code(409).send({ error: "工作台有任务运行中，请完成后删除" });
    context.reindex();
    const repository = db.prepare("SELECT alias FROM repositories WHERE id=?").get(id) as { alias: string } | undefined;
    if (!repository) return reply.code(404).send({ error: "仓库不存在" });
    const requirements = db.prepare("SELECT COUNT(*) AS count FROM requirement_repositories WHERE repository_id=?").get(id) as {count:number};
    const workspaces = db.prepare("SELECT COUNT(*) AS count FROM workspace_repositories WHERE repository_id=?").get(id) as {count:number};
    if (requirements.count || workspaces.count) return reply.code(409).send({ error: "仓库仍有需求映射或 Workspace 挂载（包括归档数据），请先解除关联后删除" });
    const settings = loadWorkbenchSettings(settingsFile, parent), catalog = loadCatalog(db, parent), original = structuredClone(catalog);
    catalog.repos = catalog.repos.filter((repo) => repo.alias !== repository.alias);
    try { db.transaction(() => { saveCatalog(db, catalog); db.prepare("DELETE FROM repositories WHERE id=?").run(id); })(); }
    catch { saveCatalog(db, original); return reply.code(409).send({ error: "删除失败，仓库登记已保留" }); }
    return { success: true };
  });

  app.get("/api/requirements", async (request) => {
    const { db } = contexts.current();
    const aliasesByRequirement = new Map<string, string[]>();
    for (const mount of db.prepare("SELECT w.requirement_id AS requirementId, wr.mount_alias AS alias FROM workspace_repositories wr JOIN workspaces w ON w.id = wr.workspace_id WHERE w.requirement_id IS NOT NULL ORDER BY wr.sort_order, wr.mount_alias").all() as Array<{ requirementId: string; alias: string }>) {
      const aliases = aliasesByRequirement.get(mount.requirementId) ?? [];
      if (mount.alias && !aliases.includes(mount.alias)) aliases.push(mount.alias);
      aliasesByRequirement.set(mount.requirementId, aliases);
    }
    return attachRequirementWorkspaces(db, db.prepare(`
      SELECT r.id, r.key, r.title, r.content_md AS contentMd, r.updated_at AS updatedAt, r.created_at AS createdAt,
        (SELECT COUNT(DISTINCT er.repository_id) FROM effective_requirement_repositories er WHERE er.requirement_id = r.id) AS repositoryCount,
        (SELECT COUNT(*) FROM acceptance_items ai WHERE ai.requirement_id = r.id) AS acceptanceCount
      FROM requirements r
      WHERE r.id NOT IN (SELECT id FROM archived_requirements)
      ORDER BY r.created_at ASC, r.rowid ASC
    `).all() as JsonObject[]).map((requirement) => ({ ...requirement, workspaceRepositories: aliasesByRequirement.get(String(requirement.id)) ?? [], versions: requirementVersions(db, String(requirement.id)) })).sort((a, b) => {
      const left = a.versions[0];
      const right = b.versions[0];
      if (!left || !right) return left ? -1 : right ? 1 : 0;
      return String(left.releaseDate || "9999").localeCompare(String(right.releaseDate || "9999")) || String(left.name).localeCompare(String(right.name), "zh-CN", { numeric: true });
    });
  });

  app.get("/api/requirements/:id", async (request, reply) => {
    const { db } = contexts.current();
    const detail = requirementDetail(db, (request.params as { id: string }).id);
    return detail ?? reply.code(404).send({ error: "需求不存在" });
  });

  app.post("/api/requirements/import", async (request, reply) => {
    const { db } = contexts.forWrite();
    const body = request.body as { rows?: Array<{ key?: string; title?: string }>; updateExisting?: boolean; versionId?: string };
    if (!Array.isArray(body?.rows) || !body.rows.length || body.rows.length > 1000) return reply.code(400).send({ error: "请提交 1 至 1000 条需求" });
    const rows: Array<{ key: string; title: string }> = [];
    const seen = new Set<string>();
    for (const [index, row] of body.rows.entries()) {
      const match = typeof row?.key === "string" ? row.key.trim().match(/^\\?#?(\d+)$/) : null;
      const draft = typeof row?.key === "string" && /^DRAFT-[a-zA-Z0-9-]{1,80}$/.test(row.key.trim());
      if ((!match && !draft) || typeof row.title !== "string" || !row.title.trim()) return reply.code(400).send({ error: "第 " + (index + 1) + " 条编号或标题无效" });
      const key = draft ? row.key!.trim() : "#" + match![1];
      if (seen.has(key)) return reply.code(400).send({ error: "导入内容中编号重复：" + key + "，请移除重复行" });
      seen.add(key); rows.push({ key, title: row.title.trim() });
    }
    if (body.versionId && !db.prepare("SELECT id FROM versions WHERE id = ?").get(body.versionId)) return reply.code(404).send({ error: "目标版本不存在" });
    if (body.versionId) {
      const existingIds = rows.flatMap(row => {
        const existing = db.prepare("SELECT id FROM requirements WHERE key = ?").get(row.key) as { id: string } | undefined;
        return existing ? [existing.id] : [];
      });
      const conflict = versionOwnershipError(db, existingIds, body.versionId);
      if (conflict) return reply.code(409).send({ error: conflict });
    }
    const result = db.transaction(() => {
      let created = 0, updated = 0, skipped = 0;
      const timestamp = now();
      let sort = body.versionId ? (db.prepare("SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM version_requirements WHERE version_id = ?").get(body.versionId) as { next: number }).next : 0;
      for (const row of rows) {
        const existing = db.prepare("SELECT id FROM requirements WHERE key = ?").get(row.key) as { id: string } | undefined;
        const id = existing?.id || randomUUID();
        if (!existing) {
          db.prepare("INSERT INTO requirements(id, key, title, content_md, created_at, updated_at) VALUES (?, ?, ?, '', ?, ?)").run(id, row.key, row.title, timestamp, timestamp); created++;
        } else if (body.updateExisting === true) {
          db.prepare("UPDATE requirements SET title = ?, updated_at = ? WHERE id = ?").run(row.title, timestamp, id); updated++;
        } else skipped++;
        if (body.versionId) db.prepare("INSERT INTO version_requirements(version_id, requirement_id, sort_order) VALUES (?, ?, ?) ON CONFLICT(version_id, requirement_id) DO NOTHING").run(body.versionId, id, sort++);
      }
      if (body.versionId) db.prepare("UPDATE versions SET updated_at = ? WHERE id = ?").run(timestamp, body.versionId);
      return { created, updated, skipped };
    })();
    return result;
  });

  app.post("/api/requirements", async (request, reply) => {
    const { db } = contexts.forWrite();
    const body = request.body as {
      key?: string; title?: string; contentMd?: string;
      acceptanceItems?: Array<{ content: string }>;
      repositories?: Array<{ repositoryId: string; branch: string; fromRef?: string; mode?: RepositoryMode; subpath?: string }>;
    };
    if (!body.key?.trim() || !body.title?.trim()) return reply.code(400).send({ error: "需求编号和标题不能为空" });
    if ((body.repositories ?? []).some((repo) => !validGitRef(repo.branch) || !["worktree", "checkout"].includes(repo.mode ?? "worktree"))) {
      return reply.code(400).send({ error: "仓库分支或挂载模式无效" });
    }
    const id = randomUUID();
    const timestamp = now();
    try {
      db.transaction(() => {
        db.prepare("INSERT INTO requirements(id, key, title, content_md, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
          .run(id, body.key!.trim(), body.title!.trim(), body.contentMd ?? "", timestamp, timestamp);
        (body.acceptanceItems ?? []).forEach((item, index) => db.prepare(
          "INSERT INTO acceptance_items(id, requirement_id, content, sort_order) VALUES (?, ?, ?, ?)",
        ).run(randomUUID(), id, item.content, index));
        (body.repositories ?? []).forEach((repo) => db.prepare(`
          INSERT INTO requirement_repositories(requirement_id, repository_id, branch, from_ref, mode, subpath)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(id, repo.repositoryId, repo.branch, repo.fromRef ?? "", repo.mode ?? "worktree", repo.subpath ?? ""));
      })();
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) });
    }
    return reply.code(201).send(requirementDetail(db, id));
  });

  app.patch("/api/requirements/:id", async (request, reply) => {
    const { db } = contexts.forWrite();
    const { id } = request.params as { id: string };
    if (!requirementDetail(db, id)) return reply.code(404).send({ error: "需求不存在" });
    const body = request.body as {
      key?: string; title?: string; contentMd?: string;
      acceptanceItems?: Array<{ id?: string; content: string; checked?: boolean }>;
      repositories?: Array<{ repositoryId: string; branch: string; fromRef?: string; mode?: RepositoryMode; subpath?: string }>;
    };
    if ((body.repositories ?? []).some((repo) => !validGitRef(repo.branch) || !["worktree", "checkout"].includes(repo.mode ?? "worktree"))) {
      return reply.code(400).send({ error: "仓库分支或挂载模式无效" });
    }
    try {
      db.transaction(() => {
        const current = db.prepare("SELECT * FROM requirements WHERE id = ?").get(id) as JsonObject;
        db.prepare("UPDATE requirements SET key = ?, title = ?, content_md = ?, updated_at = ? WHERE id = ?")
          .run(body.key ?? current.key, body.title ?? current.title, body.contentMd ?? current.content_md, now(), id);
        if (body.repositories) {
          db.prepare("DELETE FROM requirement_repositories WHERE requirement_id = ?").run(id);
          body.repositories.forEach((repo) => db.prepare(`
            INSERT INTO requirement_repositories(requirement_id, repository_id, branch, from_ref, mode, subpath)
            VALUES (?, ?, ?, ?, ?, ?)
          `).run(id, repo.repositoryId, repo.branch, repo.fromRef ?? "", repo.mode ?? "worktree", repo.subpath ?? ""));
        }
        if (body.acceptanceItems) {
          db.prepare("DELETE FROM acceptance_items WHERE requirement_id = ?").run(id);
          body.acceptanceItems.forEach((item, index) => db.prepare(`
            INSERT INTO acceptance_items(id, requirement_id, content, checked_at, checked_by, sort_order)
            VALUES (?, ?, ?, ?, ?, ?)
          `).run(item.id ?? randomUUID(), id, item.content, item.checked ? now() : null, item.checked ? "local-user" : null, index));
        }
      })();
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) });
    }
    return requirementDetail(db, id);
  });

  app.delete("/api/requirements/:id", async (request, reply) => {
    const { db } = contexts.forWrite();
    const { id } = request.params as { id: string };
    const requirement = db.prepare("SELECT id, key FROM requirements WHERE id = ?").get(id) as { id: string; key: string } | undefined;
    if (!requirement) return reply.code(404).send({ error: "需求不存在" });
    if ((request.body as { confirmation?: string } | null)?.confirmation !== requirement.key) {
      return reply.code(400).send({ error: "请输入完整需求编号确认删除" });
    }
    const published = publishedRequirementVersion(db, id);
    if (published) return reply.code(409).send({ error: "已发布批次 " + published.name + " 不能删除需求" });
    if (busyRequirementJob(db, id)) return reply.code(409).send({ error: "请等待后台任务结束后再删除" });
    const localWorkspace = db.prepare("SELECT id FROM workspaces WHERE requirement_id = ? AND kind = 'local'").get(id) as { id: string } | undefined;
    db.transaction(() => {
      db.prepare("DELETE FROM workspaces WHERE requirement_id = ? AND kind = 'virtual'").run(id);
      db.prepare("DELETE FROM requirements WHERE id = ?").run(id);
    })();
    return { deleted: true, workspaceRetained: Boolean(localWorkspace) };
  });

  app.post("/api/requirements/:id/virtual-workspace", async (request, reply) => {
    const { db } = contexts.forWrite();
    const { id } = request.params as { id: string };
    const requirement = requirementDetail(db, id);
    if (!requirement) return reply.code(404).send({ error: "需求不存在" });
    const body = request.body as { name?: string; description?: string; repositories?: Array<{ repositoryId?: string; branch?: string; mode?: string }> };
    if (!body?.name?.trim() || body.name.length > 160 || !Array.isArray(body.repositories) || !body.repositories.length || body.repositories.length > 100) return reply.code(400).send({ error: "请填写名称并选择 1 至 100 个仓库分支" });
    if (body.description !== undefined && typeof body.description !== "string") return reply.code(400).send({ error: "Workspace 描述格式无效" });
    const sameName = db.prepare("SELECT id, kind, requirement_id FROM workspaces WHERE slug = ?").get(body.name.trim()) as { id: string; kind: string; requirement_id: string | null } | undefined;
    if (sameName && !(sameName.kind === "virtual" && sameName.requirement_id === id)) return reply.code(409).send({ error: "该 Workspace 名称已存在，请换一个名称" });
    if (db.prepare("SELECT id FROM jobs WHERE kind = 'workspace.create' AND state IN ('pending', 'running') AND json_extract(input_json, '$.requirementId') = ?").get(id)) return reply.code(409).send({ error: "Workspace 正在创建，请等待完成" });
    const rows: Array<{ repositoryId: string; alias: string; branch: string; mode: string }> = [];
    const seen = new Set<string>();
    for (const row of body.repositories) {
      const registered = row?.repositoryId ? db.prepare("SELECT id, alias FROM repositories WHERE id = ?").get(row.repositoryId) as { id: string; alias: string } | undefined : undefined;
      const branch = row?.branch?.trim() || "";
      const mode = row?.mode === "checkout" ? "checkout" : row?.mode && row.mode !== "worktree" ? "" : "worktree";
      if (!registered || !/^[A-Za-z0-9._-]+$/.test(registered.alias) || !validGitRef(branch) || !mode) return reply.code(400).send({ error: "请从已有仓库中选择并填写有效分支" });
      const key = registered.id + "\0" + branch;
      if (seen.has(key)) continue;
      seen.add(key); rows.push({ repositoryId: registered.id, alias: registered.alias, branch, mode });
    }
    if (db.prepare("SELECT id FROM jobs WHERE kind = 'workspace.create' AND state IN ('pending', 'running') AND json_extract(input_json, '$.requirementId') = ?").get(id)) return reply.code(409).send({ error: "Workspace 正在加载到本地，请等待完成后编辑" });
    const workspaceId = sameName?.id || randomUUID();
    db.transaction(() => {
      const timestamp = now();
      const description = typeof body.description === "string" ? body.description : requirement.title;
      db.prepare("INSERT INTO workspaces(id, slug, workspace_file, description, mtime, requirement_id, snapshot_json, updated_at, kind) VALUES (?, ?, ?, ?, ?, ?, '{}', ?, 'virtual') ON CONFLICT(id) DO UPDATE SET slug=excluded.slug, description=excluded.description, mtime=excluded.mtime, updated_at=excluded.updated_at")
        .run(workspaceId, body.name!.trim(), 'virtual:' + workspaceId, description, Date.now(), id, timestamp);
      db.prepare("DELETE FROM workspace_repositories WHERE workspace_id = ?").run(workspaceId);
      rows.forEach((row, index) => {
        db.prepare("INSERT INTO workspace_repositories(workspace_id, repository_id, mount_alias, folder_path, branch, from_ref, mode, path_exists, sort_order) VALUES (?, ?, ?, '', ?, '', ?, 0, ?)").run(workspaceId, row.repositoryId, row.alias, row.branch, row.mode, index);
      });
      db.prepare("UPDATE requirements SET updated_at = ? WHERE id = ?").run(timestamp, id);
    })();
    return reply.code(sameName ? 200 : 201).send(requirementDetail(db, id));
  });

  app.put("/api/requirements/:id/workspace", async (request, reply) => {
    const { db } = contexts.forWrite();
    const { id } = request.params as { id: string };
    const { workspaceId } = request.body as { workspaceId?: string };
    if (!requirementDetail(db, id)) return reply.code(404).send({ error: "需求不存在" });
    const workspace = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(workspaceId ?? "") as JsonObject | undefined;
    if (!workspace) return reply.code(404).send({ error: "Workspace 不存在，请先导入" });
    if (workspace.requirement_id && workspace.requirement_id !== id) return reply.code(409).send({ error: "该 Workspace 已关联其他需求" });
    if (db.prepare("SELECT id FROM jobs WHERE kind = 'workspace.create' AND state IN ('pending', 'running') AND json_extract(input_json, '$.requirementId') = ?").get(id)) return reply.code(409).send({ error: "该需求正在创建 Workspace，请等待完成" });
    db.prepare("UPDATE workspaces SET requirement_id = ? WHERE id = ?").run(id, workspaceId);
    return requirementDetail(db, id);
  });

  app.post("/api/requirements/:id/workspace", async (request, reply) => {
    const context = contexts.forWrite();
    const { db, queue, parent } = context;
    const { id } = request.params as { id: string };
    const requirement = requirementDetail(db, id) as JsonObject | undefined;
    if (!requirement) return reply.code(404).send({ error: "需求不存在" });
    const body = request.body as { materialize?: boolean; sourceWorkspaceId?: string; slug?: string; description?: string; repositories?: Array<{ repositoryId: string; branch: string; fromRef?: string; mode?: RepositoryMode; subpath?: string }> };
    const linked = db.prepare("SELECT id, slug, kind, workspace_file FROM workspaces WHERE requirement_id = ?").all(id) as Array<{ id: string; slug: string; kind: string; workspace_file: string }>;
    const source = body.sourceWorkspaceId ? linked.find((item) => item.id === body.sourceWorkspaceId) : body.materialize ? linked.find((item) => !localWorkspaceMounted(item.workspace_file)) : undefined;
    if (body.materialize && (!source || localWorkspaceMounted(source.workspace_file))) return reply.code(409).send({ error: "请选择当前系统尚未挂载的 Workspace" });
    const slug = String(body.slug || source?.slug || String(requirement.key).toLowerCase());
    if (!validateWorkspaceSlug(slug)) return reply.code(400).send({ error: "Workspace slug 无效" });
    let repositories = requirement.repositories as Array<JsonObject>;
    if (body.repositories) {
      if (!Array.isArray(body.repositories) || new Set(body.repositories.map((r) => r.repositoryId)).size !== body.repositories.length) return reply.code(400).send({ error: "仓库选择无效或重复" });
      repositories = [];
      for (const selected of body.repositories) {
        const repo = db.prepare("SELECT id, alias, canonical_path AS path, remote_url AS remoteUrl FROM repositories WHERE id = ?").get(selected.repositoryId) as JsonObject | undefined;
        const mode = selected.mode ?? "worktree";
        const branch = (selected.branch || (mode === "checkout" ? selected.fromRef : "") || "").trim();
        const fromRef = (selected.fromRef || "").trim();
        const subpath = (selected.subpath || "").trim();
        if (!repo || !validGitRef(branch) || (fromRef && !validGitRef(fromRef)) || !["worktree", "checkout"].includes(mode) || subpath.split(/[\\/]/).includes("..") || path.isAbsolute(subpath) || path.win32.isAbsolute(subpath) || subpath.includes("\0")) return reply.code(400).send({ error: "请选择有效仓库、分支、From 和相对 Subpath" });
        repositories.push({ ...repo, repositoryId: selected.repositoryId, branch, fromRef, mode, subpath });
      }
    }
    if (db.prepare("SELECT id FROM jobs WHERE kind = 'workspace.create' AND state IN ('pending', 'running') AND json_extract(input_json, '$.requirementId') = ?").get(id)) return reply.code(409).send({ error: "该需求已有创建任务，请等待完成" });
    if (!repositories.length) return reply.code(400).send({ error: "创建 Workspace 前至少关联一个仓库" });
    const occupied = db.prepare("SELECT id, requirement_id FROM workspaces WHERE slug = ?").get(slug) as { id: string; requirement_id: string | null } | undefined;
    if (occupied && occupied.id !== source?.id) return reply.code(409).send({ error: occupied.requirement_id && occupied.requirement_id !== id ? "该 Workspace 已关联其他需求" : "该 Workspace 名称已存在，请换一个名称" });
    if (repositories.some((repo) => {
      const repoPath = String(repo.path || "");
      const available = Boolean(repoPath) && !isForeignAbsolutePath(repoPath) && fs.existsSync(repoPath);
      return !available && !String(repo.remoteUrl || "").trim();
    })) return reply.code(400).send({ error: "部分仓库在当前系统没有本地目录，也没有远程地址。请先在仓库管理中填写本机路径或远程地址" });
    const materialize = body.materialize === true;
    const targetDirectory = path.join(parent, "cw-" + slug);
    if (materialize && fs.existsSync(targetDirectory)) return reply.code(409).send({ error: "目标目录已存在，请换一个 Workspace 名称，避免覆盖现有资源" });
    const input = { requirementId: id, slug };
    const jobId = queue.create("workspace.create", input, async (log) => {
      for (const repo of repositories) repo.path = await ensureRepositorySource(parent, { id: String(repo.repositoryId), alias: String(repo.alias), path: String(repo.path || ""), remoteUrl: String(repo.remoteUrl || "") }, log);
      if (materialize) {
        if (fs.existsSync(targetDirectory)) throw new Error("目标目录已存在，请更换名称后重试");
        const git = (cwd: string, args: string[]) => new Promise<string>((resolve, reject) => {
          execFile("git", ["-C", cwd, ...args], { timeout: 120_000, maxBuffer: 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, (error, stdout, stderr) => error ? reject(new Error(stderr.trim() || error.message)) : resolve(stdout.trim()));
        });
        for (const repo of repositories) {
          const source = String(repo.path);
          log("准备仓库 " + repo.alias + "，分支 " + repo.branch);
          const remotes = await git(source, ["remote"]);
          if (remotes.split("\n").includes("origin")) {
            log("拉取 " + repo.alias + " 的远端分支");
            await git(source, ["fetch", "origin", "--prune"]);
          }
          let ref = "refs/remotes/origin/" + repo.branch;
          try { await git(source, ["rev-parse", "--verify", ref + "^{commit}"]); }
          catch {
            ref = "refs/heads/" + repo.branch;
            try { await git(source, ["rev-parse", "--verify", ref + "^{commit}"]); }
            catch { throw new Error(String(repo.alias) + " 不存在分支 " + repo.branch + "，未创建替代分支"); }
          }
          repo.fromRef = ref;
        }
      }
      const result = await createWorkspace({
        parent,
        slug,
        description: String(body.description ?? requirement.title),
        repositories: repositories.map((repo) => ({
          alias: String(repo.alias),
          sourcePath: String(repo.path),
          branch: String(repo.branch),
          fromBranch: String(repo.fromRef || ""),
          mode: String(repo.mode || "worktree") as RepositoryMode,
          subpath: String(repo.subpath || ""),
        })),
      }, log);
      const indexed = context.reindex().workspaces.find((workspace) => workspace.slug === slug);
      if (!indexed) throw new Error("Workspace 已创建，但重新索引未发现对应文件");
      db.transaction(() => {
        const others = db.prepare("SELECT id FROM workspaces WHERE requirement_id = ? AND id != ?").all(id, source?.id || "") as Array<{ id: string }>;
        if (!others.length) {
          db.prepare("DELETE FROM requirement_repositories WHERE requirement_id = ?").run(id);
          for (const repo of repositories) db.prepare("INSERT INTO requirement_repositories(requirement_id, repository_id, branch, from_ref, mode, subpath) VALUES (?, ?, ?, ?, ?, ?)").run(id, repo.repositoryId, repo.branch, repo.fromRef || "", repo.mode || "worktree", repo.subpath || "");
        }
        if (materialize && source) {
          const current = db.prepare("SELECT requirement_id, kind, workspace_file FROM workspaces WHERE id = ?").get(source.id) as JsonObject | undefined;
          if (!current || current.requirement_id !== id || localWorkspaceMounted(String(current.workspace_file || ""))) throw new Error("虚拟 Workspace 关联已变化，请重新绑定生成的本地 Workspace");
          if (current.kind === "virtual") {
            db.prepare("DELETE FROM workspace_repositories WHERE workspace_id = ?").run(source.id);
            db.prepare("DELETE FROM workspaces WHERE id = ?").run(source.id);
          }
        }
        db.prepare("UPDATE workspaces SET requirement_id = ? WHERE id = ?").run(id, indexed.id);
      })();
      return { ...result, workspaceId: indexed.id };
    });
    return reply.code(202).send({ jobId });
  });

  app.post("/api/requirements/:id/version", async (request, reply) => {
    const { db } = contexts.forWrite();
    const { id } = request.params as { id: string };
    const { versionId } = (request.body || {}) as { versionId?: string };
    if (typeof versionId !== "string" || !versionId) return reply.code(400).send({ error: "请选择版本" });
    const result = db.transaction(() => {
      const version = db.prepare("SELECT id, name, archived_at, published_at FROM versions WHERE id = ?").get(versionId) as JsonObject | undefined;
      if (!version) return { status: 404, error: "版本不存在，请刷新后重新选择" };
      if (version.archived_at || version.published_at) return { status: 409, error: "请选择未发布、未归档批次" };
      const conflict = versionOwnershipError(db, [id], versionId);
      if (conflict) return { status: 409, error: conflict };
      const next = db.prepare("SELECT COALESCE(MAX(sort_order), -1) + 1 AS value FROM version_requirements WHERE version_id = ?").get(versionId) as { value: number };
      db.prepare("INSERT INTO version_requirements(version_id, requirement_id, sort_order) VALUES (?, ?, ?) ON CONFLICT(version_id, requirement_id) DO NOTHING").run(versionId, id, next.value);
      db.prepare("UPDATE versions SET updated_at = ? WHERE id = ?").run(now(), versionId);
      return { status: 200, id: version.id, name: version.name };
    })();
    return reply.code(result.status).send(result);
  });

  registerReleasePlanning(app, contexts);
  registerAiSettings(app, contexts);
  registerVersionSplitting(app, contexts);
  registerRequirementScheduling(app, contexts);

  app.get("/api/versions", async () => {
    const { db } = contexts.current();
    return db.prepare(`
      SELECT v.id, v.name, v.notes_md AS notesMd, v.release_date AS releaseDate, v.updated_at AS updatedAt, v.published_at AS publishedAt, v.schedule_order AS scheduleOrder,
        (SELECT COUNT(*) FROM version_requirements vr WHERE vr.version_id = v.id) AS requirementCount,
        (SELECT result FROM audit_runs ar WHERE ar.version_id = v.id ORDER BY created_at DESC LIMIT 1) AS auditResult
      FROM versions v WHERE v.archived_at IS NULL ORDER BY v.release_date IS NULL,v.release_date,v.schedule_order,v.created_at,v.id
    `).all();
  });

  app.get("/api/versions/:id", async (request, reply) => {
    const { db } = contexts.current();
    const detail = versionDetail(db, (request.params as { id: string }).id);
    return detail ?? reply.code(404).send({ error: "版本不存在" });
  });

  app.post("/api/versions", async (request, reply) => {
    try { const {db}=contexts.forWrite(); const result=applyPlan(db,{...(request.body as any),operation:"create"});return reply.code(201).send(versionDetail(db,result.id!)); }
    catch(error){return reply.code(409).send({error:error instanceof Error?error.message:"保存失败"});}
  });
  app.patch("/api/versions/:id", async (request, reply) => {
    try { const {db}=contexts.forWrite();const id=(request.params as {id:string}).id;applyPlan(db,{...(request.body as any),operation:"edit",id});return versionDetail(db,id); }
    catch(error){return reply.code(409).send({error:error instanceof Error?error.message:"保存失败"});}
  });

  app.put("/api/versions/:id/requirements", async (request, reply) => {
    const { db } = contexts.forWrite();
    const { id } = request.params as { id: string };
    if (!versionDetail(db, id)) return reply.code(404).send({ error: "版本不存在" });
    if (db.prepare("SELECT id FROM versions WHERE id=? AND published_at IS NOT NULL").get(id)) return reply.code(409).send({error:"已发布批次不能调整需求"});
    const body = request.body as { requirementIds?: string[] };
    const conflict = versionOwnershipError(db, body.requirementIds ?? [], id);
    if (conflict) return reply.code(409).send({ error: conflict });
    db.transaction(() => {
      db.prepare("DELETE FROM version_requirements WHERE version_id = ?").run(id);
      (body.requirementIds ?? []).forEach((requirementId, index) => db.prepare(
        "INSERT INTO version_requirements(version_id, requirement_id, sort_order) VALUES (?, ?, ?)",
      ).run(id, requirementId, index));
      db.prepare("UPDATE versions SET updated_at = ? WHERE id = ?").run(now(), id);
    })();
    return versionDetail(db, id);
  });

  registerReleaseIntegrity(app, contexts);
  registerNotifications(app, contexts);

  app.get("/api/versions/:id/report", async (request, reply) => {
    const { db } = contexts.current();
    const { id } = request.params as { id: string };
    const run = db.prepare("SELECT * FROM audit_runs WHERE version_id = ? ORDER BY created_at DESC LIMIT 1").get(id) as JsonObject | undefined;
    if (!run) return reply.code(404).send({ error: "该版本尚无审查报告" });
    const findings = db.prepare("SELECT kind, severity, message, evidence_json AS evidence FROM audit_findings WHERE run_id = ?").all(run.id) as JsonObject[];
    return {
      id: run.id, versionId: id, result: run.result, reportMd: run.report_md,
      snapshot: parseJson(run.snapshot_json, {}),
      findings: findings.map((finding) => ({ ...finding, evidence: parseJson(finding.evidence, {}) })),
      createdAt: run.created_at,
    };
  });

  app.post("/api/launches", async (request, reply) => {
    const { db, parent } = contexts.forWrite();
    const body = request.body as { workspaceId?: string; mountIndex?: number; ide?: Ide; agent?: Agent };
    if (!body.workspaceId || !["vscode", "cursor", "cursor-agent", "idea", "codex", "claude", "opencode", "codex-cli", "cursor-cli", "opencode-cli", "claudecode-cli"].includes(String(body.ide)) || !["none", "claude", "codex"].includes(String(body.agent))) {
      return reply.code(400).send({ error: "启动参数无效" });
    }
    if (body.agent !== "none") return reply.code(400).send({ error: "请直接选择独立工具打开项目", code: "AGENT_COMPANION_REMOVED" });
    const workspace = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(body.workspaceId) as JsonObject | undefined;
    if (!workspace) return reply.code(404).send({ error: "Workspace 不存在" });
    if (!localWorkspaceMounted(String(workspace.workspace_file || ""))) return reply.code(409).send({ error: "虚拟 Workspace 仅记录仓库与分支，没有本地文件可打开", code: "VIRTUAL_WORKSPACE" });
    if (body.mountIndex !== undefined) {
      if (!Number.isInteger(body.mountIndex) || body.mountIndex < 0 || body.agent !== "none") return reply.code(400).send({ error: "仓库打开参数无效" });
      const mount = db.prepare("SELECT folder_path FROM workspace_repositories WHERE workspace_id = ? AND sort_order = ?").get(body.workspaceId, body.mountIndex) as { folder_path: string } | undefined;
      if (!mount?.folder_path || !path.isAbsolute(mount.folder_path) || !fs.existsSync(mount.folder_path)) return reply.code(404).send({ error: "挂载仓库的本地目录不存在" });
      try {
        const settings = loadWorkbenchSettings(settingsFile, parent);
        const toolKey = ({ "codex-cli": "codex", "cursor-cli": "cursorCli", "cursor-agent": "cursor", "opencode-cli": "opencode", "claudecode-cli": "claude" } as Record<string, keyof typeof settings.tools>)[body.ide!] || body.ide as keyof typeof settings.tools;
        await launchIde(mount.folder_path, body.ide!, settings.tools[toolKey], "directory");
        return reply.code(202).send({ opened: true, ide: body.ide });
      } catch (error) {
        return reply.code(503).send({ error: error instanceof Error ? error.message : String(error), code: "REPOSITORY_LAUNCH_FAILED" });
      }
    }
    if (body.ide !== "vscode" && body.ide !== "cursor") {
      if (body.agent !== "none") return reply.code(400).send({ error: "独立工具直接打开项目，不需要额外 Agent" });
      try {
        const settings = loadWorkbenchSettings(settingsFile, parent);
        const toolKey = ({ "codex-cli": "codex", "cursor-cli": "cursorCli", "cursor-agent": "cursor", "opencode-cli": "opencode", "claudecode-cli": "claude" } as Record<string, keyof typeof settings.tools>)[body.ide!] || body.ide as keyof typeof settings.tools;
        await launchIde(String(workspace.workspace_file), body.ide!, settings.tools[toolKey]);
        return reply.code(202).send({ opened: true, ide: body.ide });
      } catch (error) {
        return reply.code(503).send({ error: error instanceof Error ? error.message : String(error), code: "TOOL_LAUNCH_FAILED" });
      }
    }
    try {
      const settings = loadWorkbenchSettings(settingsFile, parent);
      await launchIde(String(workspace.workspace_file), body.ide!, settings.tools[body.ide as "vscode" | "cursor"]);
      return reply.code(202).send({ opened: true, ide: body.ide });
    } catch (error) {
      return reply.code(503).send({ error: error instanceof Error ? error.message : String(error), code: "IDE_NOT_FOUND" });
    }
  });

  app.get("/api/jobs/:id", async (request, reply) => {
    const { queue } = contexts.current();
    const job = queue.get((request.params as { id: string }).id);
    return job ?? reply.code(404).send({ error: "任务不存在" });
  });

  app.get("/api/jobs/:id/events", async (request, reply) => {
    const { queue } = contexts.current();
    const { id } = request.params as { id: string };
    if (!queue.get(id)) return reply.code(404).send({ error: "任务不存在" });
    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    });
    const write = (event: { type: string; data: unknown }) => reply.raw.write(`event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`);
    const isTerminalState = (value: unknown) => typeof value === "object"
      && value !== null
      && ["succeeded", "failed", "cancelled"].includes(String((value as { state?: unknown }).state));
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      queue.events.off(id, listener);
      request.raw.off("close", cleanup);
      if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.end();
    };
    const listener = (event: { type: string; data: unknown }) => {
      if (cleaned) return;
      write(event);
      if (event.type === "state" && isTerminalState(event.data)) cleanup();
    };
    queue.events.on(id, listener);
    request.raw.once("close", cleanup);
    const snapshot = queue.get(id);
    if (!snapshot || cleaned) return;
    write({ type: "snapshot", data: snapshot });
    if (isTerminalState(snapshot)) cleanup();
  });

  app.post("/api/jobs/:id/cancel", async (request, reply) => {
    const { queue } = contexts.forWrite();
    const cancelled = queue.cancel((request.params as { id: string }).id);
    return cancelled ? { cancelled: true } : reply.code(409).send({ error: "任务已进入不可取消阶段" });
  });

  const webDist = path.join(options.projectRoot, "apps", "web", "dist");
  if (fs.existsSync(webDist)) {
    await app.register(fastifyStatic, { root: webDist, wildcard: true, maxAge: 0 });
    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith("/api/")) return reply.code(404).send({ error: "接口不存在" });
      const pathname = request.url.split("?")[0];
      if (pathname.startsWith("/assets/") || path.extname(pathname)) {
        return reply.code(404).send({ error: "静态资源不存在，请刷新页面" });
      }
      reply.header("Cache-Control", "no-store");
      return reply.sendFile("index.html");
    });
  }

  app.addHook("onClose", async () => {
    await contexts.close();
  });
  return app;
}
