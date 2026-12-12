import {
  cloneRepository,
  createWorkspace,
  editLocalWorkspace,
  mergeMountedBranch,
  readRemoteBranchCommits,
  readWorkspaceCommits,
  auditLocalVersion,
  detectToolCommands,
  isValidIde,
  launchIde,
  resolveToolCommandForIde,
  completeChat,
  agentSessionTarget,
  listAgentSessions,
  openAgentSession,
  openDirectoryPicker,
  removeLocalWorkspace,
  parseWorkspaceFile,
  scanWorkspaces,
} from "./runtime/index.ts";
import type { FastifyInstance } from "fastify";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  publicState,
  readState,
  writeState,
  type ClientState,
  type WorkspaceMountState,
} from "./state.ts";

const exec = promisify(execFile);
const materializeLogs = new Map<string, { state: string; logs: string[]; error: string }>();

async function gitStatus(binary: string) {
  try {
    const output = String(
      (await exec(binary || "git", ["--version"], { timeout: 3000, encoding: "utf8" })).stdout,
    ).trim();
    const match = /(\d+)\.(\d+)/.exec(output);
    const major = Number(match?.[1] || 0);
    const minor = Number(match?.[2] || 0);
    return {
      gitVersion: output,
      gitReady: major > 2 || (major === 2 && minor >= 38),
    };
  } catch {
    return { gitVersion: "", gitReady: false };
  }
}

function rootChangeBlocked(state: ClientState, nextRoot: string) {
  const mounted = Object.keys(state.mounts).length;
  if (!mounted) return "";
  const current = state.root && fs.existsSync(state.root) ? fs.realpathSync(state.root) : "";
  if (nextRoot && current === nextRoot) return "";
  return `工作目录下还有 ${mounted} 个本机副本，暂不能更换。请先到 Workspace 页面移除这些本机副本。`;
}

async function presentSettings(state: ClientState, directory: string) {
  return {
    ...publicState(state, directory),
    mountedWorkspaceCount: Object.keys(state.mounts).length,
    ...(await gitStatus(state.git)),
  };
}

function validAiBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("Base URL 必须是不含凭证和查询参数的 HTTPS 地址");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("Base URL 必须是不含凭证和查询参数的 HTTPS 地址");
  }
  return url.toString().replace(/\/+$/, "");
}

function normalizeGitRemote(value?: string | null): string {
  const raw = (value || "").trim();
  if (!raw) return "";
  if (fs.existsSync(raw)) {
    try {
      return "path:" + fs.realpathSync(raw);
    } catch {
      return "path:" + path.resolve(raw);
    }
  }
  const scp = /^[^@\s]+@([^:\s/]+):(.+)$/.exec(raw);
  if (scp) {
    return `${scp[1].toLowerCase()}/${scp[2]
      .replace(/^\/+/, "")
      .replace(/\.git$/i, "")
      .replace(/\/+$/, "")
      .toLowerCase()}`;
  }
  try {
    const parsed = new URL(raw);
    const cleanedPath = parsed.pathname
      .replace(/^\/+/, "")
      .replace(/\.git$/i, "")
      .replace(/\/+$/, "")
      .toLowerCase();
    return `${parsed.host.toLowerCase()}/${cleanedPath}`;
  } catch {
    return raw
      .replace(/\.git$/i, "")
      .replace(/\/+$/, "")
      .toLowerCase();
  }
}

async function gitCommonDir(gitBinary: string, dir: string): Promise<string> {
  if (!dir || !fs.existsSync(dir)) return "";
  try {
    const out = String(
      (
        await exec(gitBinary || "git", ["-C", dir, "rev-parse", "--git-common-dir"], {
          timeout: 3000,
          encoding: "utf8",
        })
      ).stdout,
    ).trim();
    if (!out) return "";
    const resolved = path.resolve(dir, out);
    return fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
  } catch {
    return "";
  }
}

async function gitOriginRemote(gitBinary: string, dir: string): Promise<string> {
  if (!dir || !fs.existsSync(dir)) return "";
  try {
    const out = String(
      (
        await exec(gitBinary || "git", ["-C", dir, "config", "--get", "remote.origin.url"], {
          timeout: 3000,
          encoding: "utf8",
        })
      ).stdout,
    ).trim();
    return normalizeGitRemote(out);
  } catch {
    return "";
  }
}

async function resolveMountedRepository(
  mount: WorkspaceMountState | undefined,
  repositoryId: string,
  info: { alias: string; remoteUrl?: string },
  state: Pick<ClientState, "git" | "repositoryPaths">,
): Promise<{ folderPath: string; folderName: string }> {
  const directory = mount?.directory || "";
  if (!directory) {
    return { folderPath: path.join("", info.alias), folderName: info.alias };
  }
  const recordedName = mount?.repositoryFolders?.[repositoryId];
  if (recordedName) {
    const recordedPath = path.join(directory, recordedName);
    if (fs.existsSync(recordedPath)) {
      return { folderPath: recordedPath, folderName: recordedName };
    }
  }
  const byId = path.join(directory, repositoryId);
  if (fs.existsSync(byId)) {
    return { folderPath: byId, folderName: repositoryId };
  }
  const byAlias = path.join(directory, info.alias);
  if (fs.existsSync(byAlias)) {
    return { folderPath: byAlias, folderName: info.alias };
  }

  // Fallback for workspaces mounted before a repository alias was renamed:
  // match existing Git directories inside mount.directory by git common-dir or normalized origin remote.
  const candidates: Array<{ folderName: string; folderPath: string }> = [];
  const seenPaths = new Set<string>();
  const recordedWorkspace = mount?.workspaceFile ? parseWorkspaceFile(mount.workspaceFile) : null;
  for (const repo of recordedWorkspace?.repositories ?? []) {
    if (!repo.folderPath || !fs.existsSync(repo.folderPath)) continue;
    const real = fs.realpathSync(repo.folderPath);
    if (seenPaths.has(real)) continue;
    seenPaths.add(real);
    const direct = path.join(directory, repo.alias);
    candidates.push({
      folderName: repo.alias,
      folderPath: fs.existsSync(direct) ? direct : repo.folderPath,
    });
  }
  if (fs.existsSync(directory)) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (
        entry.name === ".git" ||
        entry.name === ".workbench" ||
        entry.name === ".workbench-mounts"
      )
        continue;
      const full = path.join(directory, entry.name);
      const real = fs.realpathSync(full);
      if (seenPaths.has(real)) continue;
      seenPaths.add(real);
      candidates.push({ folderName: entry.name, folderPath: full });
    }
  }

  if (candidates.length > 0) {
    const gitBinary = state.git || "git";
    const sourcePath = state.repositoryPaths?.[repositoryId] || "";
    const targetCommon = sourcePath ? await gitCommonDir(gitBinary, sourcePath) : "";
    const targetRemote = normalizeGitRemote(info.remoteUrl);
    for (const candidate of candidates) {
      if (targetCommon) {
        const candCommon = await gitCommonDir(gitBinary, candidate.folderPath);
        if (candCommon && candCommon === targetCommon) {
          return candidate;
        }
      }
      if (targetRemote) {
        const candRemote = await gitOriginRemote(gitBinary, candidate.folderPath);
        if (candRemote && candRemote === targetRemote) {
          return candidate;
        }
      }
    }
  }

  return { folderPath: byAlias, folderName: info.alias };
}

export function registerLocalRoutes(
  app: FastifyInstance,
  home = stateDirectoryFromEnv(),
  apiOrigin = process.env.CWM_API_ORIGIN || "http://127.0.0.1:8000",
) {
  const load = () => readState(home);
  const save = (state: ClientState) => writeState(state, home);

  async function repositoryMountInfo(repositoryId: string) {
    const fallback = {
      alias: repositoryId,
      remoteUrl: "",
      subpath: "",
      compareBranch: "production",
    };
    let response: Response;
    try {
      response = await fetch(apiOrigin + "/api/repositories/" + encodeURIComponent(repositoryId));
    } catch {
      return fallback;
    }
    if (!response.ok) return fallback;
    const body = (await response.json()) as {
      alias?: string;
      remote_url?: string | null;
      subpath?: string;
      commit_compare_branch?: string;
    };
    const alias =
      body.alias && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(body.alias) ? body.alias : repositoryId;
    return {
      alias,
      remoteUrl: body.remote_url || "",
      subpath: body.subpath || "",
      compareBranch: body.commit_compare_branch || "production",
    };
  }

  async function ensureRepositorySource(
    state: ClientState,
    repositoryId: string,
    info: { alias: string; remoteUrl: string },
  ) {
    const current = state.repositoryPaths[repositoryId];
    if (current && fs.existsSync(current)) return current;
    if (!info.remoteUrl) throw new Error("请先登记仓库的本机目录");
    if (!state.root) throw new Error("请先选择工作目录");
    const cloned = await cloneRepository({
      parent: state.root,
      alias: info.alias,
      remote: info.remoteUrl,
    });
    state.repositoryPaths[repositoryId] = cloned;
    save(state);
    return cloned;
  }

  app.get("/local/capabilities", async () => {
    const state = load();
    return { ...publicState(state, home), platform: process.platform };
  });

  app.get("/local/settings", async () => presentSettings(load(), home));

  app.get("/local/mounts", async () => {
    const state = load();
    return {
      items: Object.entries(state.mounts).map(([workspaceId, mount]) => ({
        workspaceId,
        directory: mount.directory,
        workspaceFile: mount.workspaceFile,
      })),
    };
  });

  app.patch("/local/settings", async (request) => {
    const body = request.body as {
      root?: string;
      git?: string;
      tools?: Record<string, string>;
      ai?: { baseUrl?: string; model?: string; apiKey?: string };
    };
    const state = load();
    if (body.root !== undefined) {
      if (!path.isAbsolute(body.root) || !fs.existsSync(body.root)) {
        throw new Error("工作目录必须是存在的绝对路径");
      }
      const nextRoot = fs.realpathSync(body.root);
      const blocked = rootChangeBlocked(state, nextRoot);
      if (blocked) throw new Error(blocked);
      state.root = nextRoot;
    }
    if (body.git !== undefined) state.git = body.git;
    if (body.tools) {
      const nextTools = { ...state.tools, ...body.tools };
      delete nextTools["cursor-agent"];
      state.tools = nextTools;
    }
    if (body.ai) {
      const baseUrl =
        body.ai.baseUrl === undefined
          ? state.ai?.baseUrl || ""
          : body.ai.baseUrl.trim()
            ? validAiBaseUrl(body.ai.baseUrl)
            : "";
      if (state.ai?.apiKey && baseUrl !== (state.ai.baseUrl || "") && !body.ai.apiKey?.trim()) {
        throw new Error("修改网关地址时请重新填写密钥，避免把旧密钥发往新地址");
      }
      state.ai = {
        baseUrl,
        model: body.ai.model === undefined ? state.ai?.model || "" : body.ai.model.trim(),
        apiKey: body.ai.apiKey?.trim() ? body.ai.apiKey.trim() : state.ai?.apiKey || "",
      };
    }
    save(state);
    return presentSettings(state, home);
  });

  app.post("/local/ai/test", async () => {
    const ai = load().ai;
    try {
      await completeChat(
        { baseUrl: ai?.baseUrl || "", model: ai?.model || "", apiKey: ai?.apiKey || "" },
        [{ role: "user", content: "Reply with OK only." }],
        30_000,
      );
      return { success: true };
    } catch (error) {
      throw new Error(
        "连接测试失败：" +
          (error instanceof Error ? error.message : "请检查地址、模型与密钥") +
          "；请求超时上限为 30 秒",
      );
    }
  });

  app.post("/local/directories/default", async () => {
    const current = load();
    const blocked = rootChangeBlocked(current, "");
    if (blocked) throw new Error(blocked);
    const preferred = path.join(os.homedir(), "Documents", "code-workspace");
    fs.mkdirSync(preferred, { recursive: true });
    const state = load();
    state.root = fs.realpathSync(preferred);
    save(state);
    return { path: state.root };
  });

  app.post("/local/directories/select", async (request, reply) => {
    const state = load();
    const initial =
      (request.body as { initialPath?: string })?.initialPath || state.root || os.homedir();
    if (!path.isAbsolute(initial) || !fs.existsSync(initial))
      throw new Error("目录不存在或不是绝对路径");
    const selected = await openDirectoryPicker(initial);
    if (!selected) return reply.code(204).send();
    return { path: selected };
  });

  app.post("/local/tools/detect", async () => ({
    tools: detectToolCommands(),
    platform: process.platform,
  }));

  app.get("/local/repositories/:id/path", async (request) => {
    const repositoryId = (request.params as { id: string }).id;
    return { path: load().repositoryPaths[repositoryId] || "" };
  });

  app.post("/local/repositories/:id/clone", async (request) => {
    const repositoryId = (request.params as { id: string }).id;
    const response = await fetch(apiOrigin + "/api/repositories/" + repositoryId);
    if (!response.ok) throw new Error("找不到仓库定义");
    const definition = (await response.json()) as { alias: string; remote_url: string | null };
    if (!definition.remote_url) throw new Error("请先登记远端地址");
    const state = load();
    if (!state.root) throw new Error("请先选择工作目录");
    const destination = await cloneRepository({
      parent: state.root,
      alias: definition.alias,
      remote: definition.remote_url,
    });
    state.repositoryPaths[repositoryId] = destination;
    save(state);
    return { path: destination };
  });

  app.delete("/local/repositories/:id/path", async (request, reply) => {
    const repositoryId = (request.params as { id: string }).id;
    const state = load();
    delete state.repositoryPaths[repositoryId];
    save(state);
    return reply.code(204).send();
  });

  app.post("/local/repositories/:id/path", async (request) => {
    const body = request.body as { path?: string };
    const repositoryId = (request.params as { id: string }).id;
    if (!body.path || !path.isAbsolute(body.path)) throw new Error("请填写本机绝对目录");
    const state = load();
    state.repositoryPaths[repositoryId] = fs.realpathSync(body.path);
    save(state);
    return { path: state.repositoryPaths[repositoryId] };
  });

  app.post("/local/tools/launch", async (request, reply) => {
    const body = request.body as {
      workspaceId?: string;
      ide?: string;
      directory?: string;
      repositoryId?: string;
    };
    if (!isValidIde(body.ide)) throw new Error("工具类型无效");
    const state = load();
    const mount = body.workspaceId ? state.mounts[body.workspaceId] : undefined;
    let target = body.directory || mount?.directory;
    if (body.repositoryId) {
      if (!mount) throw new Error("请先在当前电脑创建本地副本");
      if (path.basename(body.repositoryId) !== body.repositoryId) throw new Error("仓库标识无效");
      const info = await repositoryMountInfo(body.repositoryId);
      const resolved = await resolveMountedRepository(mount, body.repositoryId, info, state);
      target = resolved.folderPath;
      if (!fs.existsSync(target)) throw new Error("该仓库还没有在本机创建目录");
    }
    if (!target) throw new Error("请先在当前电脑创建本地副本");
    const configured = resolveToolCommandForIde(body.ide, state.tools);
    await launchIde(target, body.ide, configured, "directory");
    return reply.code(202).send({ opened: true, ide: body.ide });
  });

  async function reviewReportStale(releaseId: string) {
    let current: Awaited<ReturnType<typeof loadAuditInput>> | undefined;
    try {
      current = await loadAuditInput(apiOrigin, releaseId, load());
    } catch {
      current = undefined;
    }
    return Boolean(readLatestAudit(path.join(home, "reviews", releaseId), current).stale);
  }

  app.get("/local/releases/:id/review/notification-preview", async (request) => {
    const releaseId = (request.params as { id: string }).id;
    const response = await fetch(
      apiOrigin + "/api/releases/" + releaseId + "/review/notification-preview",
    );
    const body = (await response.json().catch(() => null)) as { message?: string } | null;
    if (!response.ok) throw new Error(body?.message || "无法预览");
    return { ...body, stale: await reviewReportStale(releaseId) };
  });

  app.post("/local/releases/:id/review/notify", async (request) => {
    const releaseId = (request.params as { id: string }).id;
    const body = request.body as {
      token?: string;
      confirm_repeat?: boolean;
      confirm_stale?: boolean;
    };
    if ((await reviewReportStale(releaseId)) && !body.confirm_stale) {
      throw new Error("请明确确认发送过期报告");
    }
    const response = await fetch(apiOrigin + "/api/releases/" + releaseId + "/review/notify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: body.token || "",
        confirm_repeat: Boolean(body.confirm_repeat),
        confirm_stale: Boolean(body.confirm_stale),
      }),
    });
    const result = (await response.json().catch(() => null)) as { message?: string } | null;
    if (!response.ok) throw new Error(result?.message || "发送失败");
    return result;
  });

  app.get("/local/releases/:id/audit", async (request) => {
    const releaseId = (request.params as { id: string }).id;
    if (!/^[\w-]+$/.test(releaseId)) throw new Error("版本无效");
    let current: Awaited<ReturnType<typeof loadAuditInput>> | undefined;
    try {
      current = await loadAuditInput(apiOrigin, releaseId, load());
    } catch {
      current = undefined;
    }
    return readLatestAudit(path.join(home, "reviews", releaseId), current);
  });

  app.post("/local/releases/:id/audit", async (request) => {
    const releaseId = (request.params as { id: string }).id;
    const state = load();
    const input = await loadAuditInput(apiOrigin, releaseId, state);
    const release = await readApi<{ name: string; release_date?: string | null }>(
      apiOrigin,
      "/api/releases/" + releaseId,
    );
    const runId = crypto.randomUUID();
    const report = await auditLocalVersion(
      input,
      path.join(home, "reviews", releaseId, runId),
      runId,
      "",
      {},
      () => undefined,
    );
    const summary = reviewNotice(release, report);
    const saved = await fetch(apiOrigin + "/api/reviews", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        release_id: releaseId,
        result: report.result,
        summary,
      }),
    });
    if (!saved.ok) throw new Error("审查结果没有写入");
    return { id: runId, result: report.result, summary };
  });

  app.get("/local/discovered-workspaces", async () => {
    const state = load();
    if (!state.root) return { items: [] };
    const known = new Set(
      Object.values(state.mounts).map((mount) => path.resolve(mount.directory)),
    );
    let registeredSlugs = new Set<string>();
    try {
      const existing = await readAllPages<{ slug: string }>(
        apiOrigin,
        "/api/workspaces?include_archived=true",
      );
      registeredSlugs = new Set(existing.map((item) => item.slug.trim().toLowerCase()));
    } catch {
      // Keep scanning local folders even if backend is temporarily unreachable.
    }
    return {
      items: scanWorkspaces(state.root)
        .filter(
          (item) =>
            !known.has(path.resolve(path.dirname(item.filePath))) &&
            !registeredSlugs.has(item.slug.trim().toLowerCase()),
        )
        .map((item) => ({
          slug: item.slug,
          description: item.description,
          directory: path.dirname(item.filePath),
          filePath: item.filePath,
          repositories: item.repositories.map((repository) => ({
            alias: repository.alias,
            branch: repository.branch,
            mode: repository.fromMode,
          })),
        })),
    };
  });

  app.post("/local/discovered-workspaces/recognize", async (request) => {
    const directory = String((request.body as { directory?: string }).directory || "");
    if (!path.isAbsolute(directory)) throw new Error("目录无效");
    const state = load();
    const found = scanWorkspaces(state.root).find(
      (item) => path.resolve(path.dirname(item.filePath)) === path.resolve(directory),
    );
    if (!found) throw new Error("没有找到这个本机工作台目录");
    const existingWorkspaces = await readAllPages<{
      id: string;
      slug: string;
      archived_at?: string | null;
    }>(apiOrigin, "/api/workspaces?include_archived=true");
    const matchedExisting = existingWorkspaces.find(
      (item) => item.slug.trim().toLowerCase() === found.slug.trim().toLowerCase(),
    );
    if (matchedExisting) {
      state.mounts[matchedExisting.id] = {
        directory: path.resolve(directory),
        workspaceFile: found.filePath,
      };
      save(state);
      if (!matchedExisting.archived_at) {
        await fetch(apiOrigin + "/api/workspaces/" + matchedExisting.id + "/mount-receipts", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ state: "ready", directory: path.resolve(directory) }),
        }).catch(() => undefined);
      }
      return { id: matchedExisting.id, directory: path.resolve(directory), adopted: true };
    }
    const listed = await readAllPages<{ id: string; alias: string; remote_url?: string | null }>(
      apiOrigin,
      "/api/repositories",
    );
    const byAlias = new Map(listed.map((item) => [item.alias, item.id]));
    const byRemote = new Map<string, string>();
    for (const item of listed) {
      const normalized = normalizeGitRemote(item.remote_url);
      if (normalized && !byRemote.has(normalized)) byRemote.set(normalized, item.id);
    }
    const resolvedRecognized = await Promise.all(
      found.repositories.map(async (repository) => {
        let repoId = byAlias.get(repository.alias);
        if (!repoId && repository.folderPath && fs.existsSync(repository.folderPath)) {
          const remote = await gitOriginRemote(state.git || "git", repository.folderPath);
          if (remote) repoId = byRemote.get(remote);
        }
        return { repository, repoId };
      }),
    );
    const missing = resolvedRecognized.find((entry) => !entry.repoId);
    if (missing) throw new Error(missing.repository.alias + " 不是已登记仓库");
    const created = await fetch(apiOrigin + "/api/workspaces", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        slug: found.slug,
        description: found.description,
        kind: "local",
        repositories: resolvedRecognized.map(({ repository, repoId }) => ({
          repository_id: repoId,
          branch: repository.branch || "main",
          from_ref: repository.fromBranch || "",
          mode: repository.fromMode === "checkout" ? "checkout" : "worktree",
        })),
      }),
    });
    if (!created.ok) {
      const body = (await created.json().catch(() => null)) as { message?: string } | null;
      throw new Error(body?.message || "工作台目录没有登记");
    }
    const workspace = (await created.json()) as { id: string };
    state.mounts[workspace.id] = {
      directory: path.resolve(directory),
      workspaceFile: found.filePath,
      repositoryFolders: Object.fromEntries(
        resolvedRecognized.map(({ repository, repoId }) => [repoId!, repository.alias]),
      ),
    };
    save(state);
    const receipt = await fetch(apiOrigin + "/api/workspaces/" + workspace.id + "/mount-receipts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ state: "ready", directory: path.resolve(directory) }),
    });
    if (!receipt.ok) throw new Error("挂载回执没有写入");
    return { id: workspace.id, directory: path.resolve(directory) };
  });

  app.post("/local/workspaces/:id/materialize", async (request) => {
    const workspaceId = (request.params as { id: string }).id;
    const response = await fetch(apiOrigin + "/api/workspaces/" + workspaceId);
    if (!response.ok) throw new Error("找不到 Workspace 定义");
    const definition = (await response.json()) as {
      slug: string;
      description: string;
      repositories: Array<{
        repository_id: string;
        branch: string;
        from_ref: string;
        mode: "worktree" | "checkout";
        subpath?: string;
      }>;
    };
    const state = load();
    if (!state.root) throw new Error("请先选择工作目录");
    const mount = state.mounts[workspaceId];
    const repositoryFolders: Record<string, string> = { ...(mount?.repositoryFolders || {}) };
    const repositories = await Promise.all(
      definition.repositories.map(async (item) => {
        const info = await repositoryMountInfo(item.repository_id);
        const sourcePath = await ensureRepositorySource(state, item.repository_id, info);
        const resolved = await resolveMountedRepository(mount, item.repository_id, info, state);
        repositoryFolders[item.repository_id] = resolved.folderName;
        return {
          alias: resolved.folderName,
          sourcePath,
          branch: item.branch,
          fromBranch: item.from_ref || undefined,
          mode: item.mode,
          subpath: item.subpath || info.subpath,
        };
      }),
    );
    materializeLogs.set(workspaceId, { state: "running", logs: [], error: "" });
    let created: { path: string; workspace: string };
    try {
      created = await createWorkspace(
        {
          parent: state.root,
          slug: definition.slug,
          description: definition.description,
          ...(mount?.directory
            ? {
                workspaceDirectory: mount.directory,
                ...(mount.workspaceFile ? { outputWorkspace: mount.workspaceFile } : {}),
              }
            : {}),
          repositories,
        },
        (line) => {
          const current = materializeLogs.get(workspaceId);
          if (current) current.logs.push(line);
        },
      );
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : "挂载失败";
      const current = materializeLogs.get(workspaceId);
      materializeLogs.set(workspaceId, {
        state: "failed",
        logs: current?.logs || [],
        error: message,
      });
      throw failure;
    }
    materializeLogs.set(workspaceId, {
      state: "succeeded",
      logs: materializeLogs.get(workspaceId)?.logs || [],
      error: "",
    });
    state.mounts[workspaceId] = {
      directory: created.path,
      workspaceFile: created.workspace,
      repositoryFolders,
    };
    save(state);
    const receipt = await fetch(apiOrigin + "/api/workspaces/" + workspaceId + "/mount-receipts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ state: "ready", directory: created.path }),
    });
    if (!receipt.ok) throw new Error("挂载回执没有写入");
    return { path: created.path, workspace: created.workspace };
  });

  app.get("/local/workspaces/:id/materialize-log", async (request) => {
    const workspaceId = (request.params as { id: string }).id;
    return materializeLogs.get(workspaceId) || { state: "idle", logs: [], error: "" };
  });

  app.get("/local/workspaces/:id/folders", async (request) => {
    const workspaceId = (request.params as { id: string }).id;
    const state = load();
    const mount = state.mounts[workspaceId];
    if (!mount?.directory) return { folders: [] };
    const response = await fetch(apiOrigin + "/api/workspaces/" + workspaceId);
    if (!response.ok) return { folders: [] };
    const definition = (await response.json()) as {
      slug?: string;
      description?: string;
      repositories: Array<{
        repository_id: string;
        branch?: string;
        from_ref?: string;
        mode?: string;
        subpath?: string;
      }>;
    };
    const recorded = mount.workspaceFile ? parseWorkspaceFile(mount.workspaceFile) : null;
    const localRepos = new Map(
      (recorded?.repositories ?? []).map((repository) => [repository.alias, repository]),
    );
    const defined = await Promise.all(
      (definition.repositories || []).map(async (repository) => {
        const info = await repositoryMountInfo(repository.repository_id);
        const resolved = await resolveMountedRepository(
          mount,
          repository.repository_id,
          info,
          state,
        );
        return {
          ...repository,
          name: resolved.folderName,
          folderPath: resolved.folderPath,
          defaultSubpath: info.subpath || "",
        };
      }),
    );
    const needsSync = Boolean(
      recorded &&
      (recorded.slug !== (definition.slug || "") ||
        (recorded.description || "") !== (definition.description || "") ||
        localRepos.size !== defined.length ||
        defined.some((repository) => {
          const current = localRepos.get(repository.name);
          if (!current) return true;
          const mode = repository.mode === "checkout" ? "checkout" : "worktree";
          return (
            current.branch !== (repository.branch || "") ||
            (Boolean(repository.from_ref) && current.fromBranch !== repository.from_ref) ||
            current.fromMode !== mode ||
            !sameRepositoryFolder(
              mount.directory,
              repository.name,
              current.folderPath,
              repository.subpath || repository.defaultSubpath,
            )
          );
        })),
    );
    return {
      needsSync,
      directory: mount.directory,
      folders: defined.map((repository) => ({
        repositoryId: repository.repository_id,
        exists: fs.existsSync(repository.folderPath),
      })),
    };
  });

  app.post("/local/workspaces/:id/apply", async (request) => {
    const workspaceId = (request.params as { id: string }).id;
    const body = request.body as {
      repositories?: Array<{
        repository_id: string;
        branch_action?: "existing" | "create";
      }>;
    };
    const response = await fetch(apiOrigin + "/api/workspaces/" + workspaceId);
    if (!response.ok) throw new Error("找不到 Workspace 定义");
    const definition = (await response.json()) as {
      id: string;
      slug: string;
      description: string;
      repositories: Array<{
        repository_id: string;
        branch: string;
        from_ref: string;
        mode: "worktree" | "checkout";
        subpath?: string;
      }>;
    };
    const state = load();
    const mount = state.mounts[workspaceId];
    if (!mount?.workspaceFile) throw new Error("请先在当前电脑创建本地副本");
    const actions = new Map(
      (body.repositories ?? []).map((item) => [
        item.repository_id,
        item.branch_action || "existing",
      ]),
    );
    const nextRepositoryFolders: Record<string, string> = {};
    const resolvedRepositories = await Promise.all(
      definition.repositories.map(async (item) => {
        const info = await repositoryMountInfo(item.repository_id);
        const sourcePath = await ensureRepositorySource(state, item.repository_id, info);
        state.repositoryPaths[item.repository_id] = sourcePath;
        const resolved = await resolveMountedRepository(mount, item.repository_id, info, state);
        nextRepositoryFolders[item.repository_id] = resolved.folderName;
        return {
          repositoryId: item.repository_id,
          alias: resolved.folderName,
          remoteUrl: info.remoteUrl,
          branch: item.branch,
          branchAction: actions.get(item.repository_id) || "existing",
          fromRef: item.from_ref,
          mode: item.mode,
          subpath: item.subpath || info.subpath,
        };
      }),
    );
    await editLocalWorkspace({
      id: workspaceId,
      parent: state.root,
      file: mount.workspaceFile,
      definition: {
        id: definition.id,
        slug: definition.slug,
        description: definition.description,
        revision: 0,
        repositories: resolvedRepositories,
      },
      sources: state.repositoryPaths,
      log: () => undefined,
    });
    state.mounts[workspaceId] = { ...mount, repositoryFolders: nextRepositoryFolders };
    save(state);
    return { updated: true };
  });

  app.get("/local/workspaces/:id/repositories/:repositoryId/commits", async (request) => {
    const { id, repositoryId } = request.params as { id: string; repositoryId: string };
    const query = request.query as {
      offset?: string;
      refresh?: string;
      compare?: string;
      branch?: string;
    };
    const state = load();
    const mount = state.mounts[id];
    const info = await repositoryMountInfo(repositoryId);
    const compare = query.compare || info.compareBranch || "production";
    const offset = Number(query.offset || 0);
    const refresh = query.refresh === "true";
    const folder = mount?.directory
      ? (await resolveMountedRepository(mount, repositoryId, info, state)).folderPath
      : "";
    if (folder && fs.existsSync(folder)) {
      return readWorkspaceCommits(
        {
          folder_path: folder,
          commit_compare_branch: compare,
        },
        offset,
        refresh,
      );
    }
    let branch = query.branch || "";
    if (!branch) {
      try {
        const wsRes = await fetch(apiOrigin + "/api/workspaces/" + encodeURIComponent(id));
        if (wsRes.ok) {
          const ws = (await wsRes.json()) as {
            repositories?: Array<{ repository_id: string; branch?: string }>;
          };
          branch =
            ws.repositories?.find((item) => item.repository_id === repositoryId)?.branch || "";
        }
      } catch {
        branch = "";
      }
    }
    return readRemoteBranchCommits(
      path.join(home, "remote-commits-cache"),
      info.remoteUrl,
      branch,
      compare,
      offset,
      refresh,
    );
  });

  app.post("/local/workspaces/:id/repositories/:repositoryId/merge", async (request) => {
    const { id, repositoryId } = request.params as { id: string; repositoryId: string };
    const body = request.body as { target?: string; branch?: string };
    if (body.target !== "test" && body.target !== "staging")
      throw new Error("只能合入 test 或 staging");
    const state = load();
    const mount = state.mounts[id];
    if (!mount?.directory) throw new Error("请先在当前电脑创建本地副本");
    const info = await repositoryMountInfo(repositoryId);
    const folder = (await resolveMountedRepository(mount, repositoryId, info, state)).folderPath;
    if (!fs.existsSync(folder)) throw new Error("挂载路径不存在");
    return mergeMountedBranch(folder, body.branch || "", body.target);
  });

  app.post("/local/workspaces/:id/remove", async (request) => {
    const workspaceId = (request.params as { id: string }).id;
    const discardChanges = Boolean((request.body as { discardChanges?: boolean })?.discardChanges);
    const state = load();
    const mount = state.mounts[workspaceId];
    if (!mount || !state.root) throw new Error("当前电脑没有这个 Workspace 的本地副本");
    const document = JSON.parse(fs.readFileSync(mount.workspaceFile, "utf8")) as {
      folders?: Array<{ path?: string }>;
    };
    const realDirectory = fs.existsSync(mount.directory)
      ? fs.realpathSync(mount.directory)
      : mount.directory;
    const result = removeLocalWorkspace({
      id: workspaceId,
      parentDirectory: state.root,
      workspaceFile: mount.workspaceFile,
      backupDirectory: path.join(state.root, ".cwm-backups"),
      mounts: (document.folders ?? []).flatMap((folder) =>
        folder.path ? [{ folder_path: path.resolve(realDirectory, folder.path) }] : [],
      ),
      otherMounts: [],
      discardChanges,
    });
    if ("requiresConfirmation" in result) return result;
    delete state.mounts[workspaceId];
    save(state);
    const receipt = await fetch(apiOrigin + "/api/workspaces/" + workspaceId + "/mount-receipts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ state: "removed", directory: mount.directory }),
    });
    if (!receipt.ok) throw new Error("挂载回执没有写入");
    return { removed: true };
  });

  app.get("/local/workspaces/:id/agent-sessions", async (request) => {
    const workspaceId = (request.params as { id: string }).id;
    const mount = load().mounts[workspaceId];
    if (!mount) return { sessions: [] };
    const sessions = listAgentSessions(os.homedir(), {
      containerDir: mount.directory,
      workspaceFile: mount.workspaceFile,
      mountPaths: [mount.directory],
    }).map((session) => ({ ...session, target: agentSessionTarget(session) || "" }));
    return { sessions };
  });

  app.post("/local/workspaces/:id/agent-sessions/open", async (request) => {
    const target = (request.body as { target?: string }).target;
    if (!target) throw new Error("无法打开这个会话");
    await openAgentSession(target);
    return { opened: true };
  });
}

function stateDirectoryFromEnv(): string {
  return process.env.CWM_CLIENT_HOME || path.join(os.homedir(), ".cwm-client");
}

function reviewRepositoryLine(row: { status?: string; alias?: string; error?: string }): string {
  const alias = row.alias || "仓库";
  if (row.status === "CONFLICT") return alias + "：staging 合入 production 存在冲突";
  if (row.status === "ERROR") return alias + "：" + (row.error || "检查失败");
  if (row.status === "WARN") return alias + "：需关注";
  if (row.status === "PASS") return alias + "：通过";
  return alias + "：" + (row.status || "未完成检查");
}

function reviewNotice(
  release: { name: string; release_date?: string | null },
  report: {
    result: string;
    snapshot: {
      results?: Array<{ status?: string; alias?: string; error?: string }>;
      uncoveredRequirements?: Array<{ key?: string }>;
      excludedRepositories?: Array<{ alias?: string; reason?: string }>;
    };
  },
): string {
  const rows = report.snapshot.results || [];
  const uncovered = report.snapshot.uncoveredRequirements || [];
  const excluded = report.snapshot.excludedRepositories || [];
  const passed =
    report.result === "PASS" &&
    uncovered.length === 0 &&
    rows.every((row) => row.status === "PASS");
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date());
  const part = (name: Intl.DateTimeFormatPartTypes) =>
    parts.find((item) => item.type === name)?.value || "";
  const content = [
    "【版本审查】" + release.name,
    "发布日期：" + (release.release_date || "待定"),
    "审查时间：" +
      `${part("year")}-${part("month")}-${part("day")} ${part("hour")}:${part("minute")}:${part("second")}`,
    "结果：" + (passed ? "审查通过" : "审查不通过"),
    ...rows.map(reviewRepositoryLine),
    ...excluded.map(
      (item) =>
        (item.alias || "仓库") + "：不参与审查" + (item.reason ? "（" + item.reason + "）" : ""),
    ),
    ...uncovered.flatMap((item) => (item.key ? ["未覆盖需求：" + item.key] : [])),
  ].join("\n");
  if (Buffer.byteLength(content) > 3800) throw new Error("通知摘要过长");
  return content;
}

function branchInclusionLabel(branch: {
  unresolved?: string;
  expectedCommits?: string[];
  missingCommits?: string[];
  equivalentCommits?: unknown[];
  commitDetails?: Array<{ sha?: string; shortSha?: string; subject?: string }>;
}) {
  if (branch.unresolved) return "分支异常：" + branch.unresolved;
  if (!branch.expectedCommits) return "未完成检查";
  const missing = branch.missingCommits || [];
  if (!missing.length && (branch.equivalentCommits || []).length) return "已包含（提交号不同）";
  if (!missing.length) return "已包含";
  const labeled = missing.map((sha) => {
    const short = sha.slice(0, 7);
    const detail = (branch.commitDetails || []).find(
      (item) => item.sha === sha || item.shortSha === short || item.sha?.startsWith(short),
    );
    const subject = String(detail?.subject || "")
      .replace(/[\r\n]+/g, " ")
      .trim();
    return subject ? short + "：" + subject : short;
  });
  return labeled.length <= 3
    ? "未包含（" + labeled.join("、") + "）"
    : "未包含（" + labeled.length + " 个提交）";
}

function outsideLabel(entry: {
  name?: string;
  sha?: string;
  reason?: string;
  commitDetails?: Array<{ sha?: string; shortSha?: string; subject?: string }>;
}) {
  const detail = entry.commitDetails?.[0];
  const sha = detail?.sha || entry.sha || "";
  const short = (detail?.shortSha || sha).slice(0, 7);
  const subject = String(detail?.subject || "")
    .replace(/[\r\n]+/g, " ")
    .trim();
  const commit = subject ? short + "：" + subject : short;
  const text = entry.name ? entry.name + " / " + commit : commit;
  return "非版本内：" + text + (entry.reason ? " · " + entry.reason : "");
}

function hashAuditInput(snapshot: unknown) {
  const value = snapshot as {
    version?: { id?: string; archived_at?: string | null };
    mounts?: Array<Record<string, unknown>>;
  };
  const normalized =
    value?.version && Array.isArray(value.mounts)
      ? {
          ...value,
          mounts: value.mounts.map((mount) => ({ ...mount, canonical_path: "" })),
          version: { id: value.version.id, archived_at: value.version.archived_at ?? null },
        }
      : snapshot;
  return crypto.createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

async function loadAuditInput(
  apiOrigin: string,
  releaseId: string,
  state: Pick<ClientState, "git" | "mounts" | "repositoryPaths">,
) {
  const release = await readApi<{
    id: string;
    name: string;
    archived_at: string | null;
    requirement_ids?: string[];
  }>(apiOrigin, "/api/releases/" + releaseId);
  const [requirementItems, workspaceItems, repositoryItems] = await Promise.all([
    readAllPages<{
      id: string;
      key: string;
      cancelled_at?: string | null;
      repositories?: Array<{ repository_id: string; branch: string }>;
    }>(apiOrigin, "/api/requirements?include_archived=true"),
    readAllPages<{
      id: string;
      requirement_id?: string | null;
      archived_at?: string | null;
      repositories?: Array<{ repository_id: string; branch: string }>;
    }>(apiOrigin, "/api/workspaces?include_archived=true"),
    readAllPages<{
      id: string;
      alias: string;
      remote_url: string | null;
      review_enabled?: boolean;
      commit_compare_branch?: string;
    }>(apiOrigin, "/api/repositories"),
  ]);
  const requirementIds = new Set(release.requirement_ids || []);
  const linkedRequirements = requirementItems.filter(
    (item) => !item.cancelled_at && requirementIds.has(item.id),
  );
  const activeRequirementIds = new Set(linkedRequirements.map((item) => item.id));
  const repositoriesById = new Map(repositoryItems.map((item) => [item.id, item]));
  const mountEntries = workspaceItems
    .filter(
      (workspace) => workspace.requirement_id && activeRequirementIds.has(workspace.requirement_id),
    )
    .filter((workspace) => !workspace.archived_at)
    .flatMap((workspace) =>
      (workspace.repositories || []).flatMap((mount) => {
        const repository = repositoriesById.get(mount.repository_id);
        if (!repository) return [];
        return [{ workspace, mount, repository }];
      }),
    );
  const mounts = await Promise.all(
    mountEntries.map(async ({ workspace, mount, repository }) => {
      const wsMount = state.mounts[workspace.id];
      const mounted = wsMount?.directory
        ? (
            await resolveMountedRepository(
              wsMount,
              mount.repository_id,
              { alias: repository.alias, remoteUrl: repository.remote_url || "" },
              state,
            )
          ).folderPath
        : "";
      const canonical =
        mounted && fs.existsSync(mounted) ? mounted : state.repositoryPaths[repository.id] || "";
      return {
        repository_id: repository.id,
        requirement_id: workspace.requirement_id || "",
        alias: repository.alias,
        branch: mount.branch,
        canonical_path: canonical,
        remote_url: repository.remote_url,
        review_enabled: repository.review_enabled === false ? 0 : 1,
        compare_branch: repository.commit_compare_branch || "production",
      };
    }),
  );
  return {
    version: { id: release.id, name: release.name, archived_at: release.archived_at },
    requirements: linkedRequirements.map((item) => ({ id: item.id, key: item.key })),
    mounts,
  };
}

const emptyAudit = {
  runId: "",
  formatVersion: 0,
  results: [],
  excluded: [],
  uncovered: [],
  stale: false,
  scriptChanges: { status: "none", items: [] as Array<Record<string, string>> },
};

function readLatestAudit(directory: string, current?: unknown) {
  if (!fs.existsSync(directory)) return emptyAudit;
  const newest = fs
    .readdirSync(directory)
    .map((name) => path.join(directory, name, "snapshot.json"))
    .filter((file) => fs.existsSync(file))
    .sort((left, right) => fs.statSync(right).mtimeMs - fs.statSync(left).mtimeMs)[0];
  if (!newest) return emptyAudit;
  const runId = path.basename(path.dirname(newest));
  const snapshot = JSON.parse(fs.readFileSync(newest, "utf8")) as {
    formatVersion?: number;
    results?: Array<{
      repositoryId?: string;
      alias?: string;
      status?: string;
      error?: string;
      branches?: Array<{
        name?: string;
        unresolved?: string;
        expectedCommits?: string[];
        missingCommits?: string[];
        equivalentCommits?: unknown[];
        commitDetails?: Array<{ sha?: string; shortSha?: string; subject?: string }>;
      }>;
      nonVersionEntries?: Array<{
        name?: string;
        sha?: string;
        reason?: string;
        commitDetails?: Array<{ sha?: string; shortSha?: string; subject?: string }>;
      }>;
    }>;
    excludedRepositories?: Array<{ alias?: string; reason?: string }>;
    uncoveredRequirements?: Array<{ id?: string; key?: string }>;
    input?: unknown;
    scriptChanges?: {
      status?: string;
      items?: Array<{ repository?: string; branch?: string; path?: string; reason?: string }>;
    };
  };
  const scripts = (snapshot.scriptChanges?.items || [])
    .map((item) => ({
      repository: item.repository || "",
      branch: item.branch || "",
      path: item.path || "",
      reason: item.reason || "",
    }))
    .filter((item) => item.path);
  return {
    runId,
    formatVersion: snapshot.formatVersion || 1,
    stale: Boolean(current) && hashAuditInput(snapshot.input) !== hashAuditInput(current),
    scriptChanges: {
      status: snapshot.scriptChanges?.status || "none",
      items: scripts,
    },
    results: (snapshot.results || []).map((item) => ({
      repositoryId: item.repositoryId || "",
      alias: item.alias || "",
      status: item.status || "",
      error: item.error || "",
      branches: (item.branches || []).map((branch) => ({
        name: branch.name || "",
        label: branchInclusionLabel(branch),
      })),
      outside: (item.nonVersionEntries || []).map(outsideLabel),
    })),
    excluded: snapshot.excludedRepositories || [],
    uncovered: snapshot.uncoveredRequirements || [],
  };
}

export function sameRepositoryFolder(
  directory: string,
  repositoryId: string,
  folderPath: string,
  subpath: string,
) {
  const relative = path.relative(path.resolve(directory, repositoryId), path.resolve(folderPath));
  const actual = relative === "" ? "" : relative.split(path.sep).join("/");
  const expected = subpath.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, "");
  return actual === expected;
}

export async function readAllPages<T>(origin: string, resource: string): Promise<T[]> {
  const items: T[] = [];
  for (let page = 1; page <= 100; page += 1) {
    const joiner = resource.includes("?") ? "&" : "?";
    const pageResult = await readApi<{ items?: T[]; total?: number }>(
      origin,
      `${resource}${joiner}page=${page}&page_size=100`,
    );
    const batch = pageResult.items || [];
    items.push(...batch);
    if (batch.length < 100) break;
    if (typeof pageResult.total === "number" && items.length >= pageResult.total) break;
  }
  return items;
}

async function readApi<T>(origin: string, url: string): Promise<T> {
  const response = await fetch(origin + url);
  if (!response.ok) throw new Error("读取版本数据失败");
  return (await response.json()) as T;
}
