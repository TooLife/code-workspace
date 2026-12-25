import type { FastifyInstance } from "fastify";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { clientBackendFetch } from "./api-client.ts";
import {
  collectAllowedExternalArtifactFiles,
  collectWorkspaceArtifacts,
  defaultManagedCliRunner,
  isManagedCliTool,
  isValidIde,
  normalizePermissionMode,
  openFileInEditor,
  pinPlanToWorkspaceCwm,
  readWorkspaceArtifactContent,
  resolveToolCommandForIde,
  resolveWhitelistedArtifactPath,
  revealInFileManager,
  type CollectWorkspaceArtifactsInput,
  type GitDiffScope,
  type GitSummaryRepoTarget,
  type Ide,
  type OrchestrationManager,
  type PlanArtifactSource,
} from "./runtime/index.ts";
import { readState, type ClientState, type WorkspaceMountState } from "./state.ts";

const MEDIA_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

function resolveMountFolder(
  mount: WorkspaceMountState,
  repositoryId: string,
  alias: string,
): string {
  const mapped = mount.repositoryFolders?.[repositoryId];
  if (mapped) {
    const abs = path.isAbsolute(mapped) ? mapped : path.join(mount.directory, mapped);
    if (fs.existsSync(abs)) return abs;
  }
  const byId = path.join(mount.directory, repositoryId);
  if (fs.existsSync(byId)) return byId;
  return path.join(mount.directory, alias);
}

export async function buildWorkspaceArtifactsInput(options: {
  apiOrigin: string;
  home: string;
  state: ClientState;
  workspaceId: string;
  scope?: GitDiffScope;
  orchestrationManager?: OrchestrationManager;
}): Promise<
  CollectWorkspaceArtifactsInput & {
    workspaceSlug: string;
    requirement?: {
      id: string;
      key?: string;
      title: string;
      acceptanceItems: Array<{ content: string; checked: boolean }>;
    };
  }
> {
  const mount = options.state.mounts[options.workspaceId];
  if (!mount?.directory || !fs.existsSync(mount.directory)) {
    throw new Error("当前电脑尚未挂载该 Workspace 本地副本，请先挂载后再查看产出");
  }
  const apiFetch = (route: string) => clientBackendFetch(options.apiOrigin, route);
  let workspaceSlug = path.basename(mount.directory).replace(/^cw-/, "");
  const repoTargets: GitSummaryRepoTarget[] = [];
  let requirementPredev: CollectWorkspaceArtifactsInput["requirementPredev"];
  let requirement:
    | {
        id: string;
        key?: string;
        title: string;
        acceptanceItems: Array<{ content: string; checked: boolean }>;
      }
    | undefined;

  try {
    const wsRes = await apiFetch(`/api/workspaces/${encodeURIComponent(options.workspaceId)}`);
    if (wsRes.ok) {
      const ws = (await wsRes.json()) as {
        slug?: string;
        requirement_id?: string | null;
        repositories?: Array<{ repository_id: string }>;
      };
      if (ws.slug) workspaceSlug = ws.slug;

      for (const entry of ws.repositories ?? []) {
        let alias = entry.repository_id;
        let compareBranch = "production";
        try {
          const rRes = await apiFetch(
            `/api/repositories/${encodeURIComponent(entry.repository_id)}`,
          );
          if (rRes.ok) {
            const rBody = (await rRes.json()) as {
              alias?: string;
              commit_compare_branch?: string;
            };
            if (rBody.alias) alias = rBody.alias;
            if (rBody.commit_compare_branch) compareBranch = rBody.commit_compare_branch;
          }
        } catch {
          // keep fallback alias
        }
        const folderPath = resolveMountFolder(mount, entry.repository_id, alias);
        repoTargets.push({
          repositoryId: entry.repository_id,
          alias,
          folderPath,
          compareBranch,
        });
      }

      if (ws.requirement_id) {
        const reqRes = await apiFetch(
          `/api/requirements/${encodeURIComponent(ws.requirement_id)}`,
        ).catch(() => null);
        if (reqRes?.ok) {
          const reqBody = (await reqRes.json()) as {
            id: string;
            key?: string;
            title: string;
            predev_analysis_md?: string;
            predev_analysis_updated_at?: string | null;
            acceptance_items?: Array<{ content: string; checked_at?: string | null }>;
          };
          if (reqBody.predev_analysis_md?.trim()) {
            requirementPredev = {
              key: reqBody.key,
              title: reqBody.title,
              markdown: reqBody.predev_analysis_md,
              updatedAt: reqBody.predev_analysis_updated_at ?? null,
            };
          }
          requirement = {
            id: reqBody.id,
            ...(reqBody.key ? { key: reqBody.key } : {}),
            title: reqBody.title,
            acceptanceItems: (reqBody.acceptance_items ?? []).map((a) => ({
              content: a.content,
              checked: Boolean(a.checked_at),
            })),
          };
        }
      }
    }
  } catch {
    // degrade cleanly to mounted directory scan
  }

  const managedRuns = defaultManagedCliRunner.listRuns(options.home, options.workspaceId);
  const orchestrations = options.orchestrationManager
    ? options.orchestrationManager.listBatches({ workspaceId: options.workspaceId })
    : [];

  return {
    workspaceId: options.workspaceId,
    workspaceSlug,
    workspaceDirectory: mount.directory,
    workspaceFile: mount.workspaceFile,
    scope: options.scope === "vs_base" ? "vs_base" : "working_tree",
    repoTargets,
    userHome: os.homedir(),
    managedRuns,
    orchestrations,
    ...(requirementPredev ? { requirementPredev } : {}),
    ...(requirement ? { requirement } : {}),
  };
}

export function registerWorkspaceArtifactRoutes(
  app: FastifyInstance,
  options: {
    home: string;
    apiOrigin: string;
    orchestrationManager: OrchestrationManager;
    generateWorkspaceHandoff: (
      workspaceId: string,
      customNote?: string,
    ) => Promise<{ path: string; filename: string; markdown: string; launchPrompt: string }>;
  },
) {
  const load = () => readState(options.home);

  app.get("/local/workspaces/:id/artifacts", async (request, reply) => {
    const workspaceId = (request.params as { id: string }).id;
    const scopeRaw = String((request.query as { scope?: string })?.scope || "working_tree");
    const scope: GitDiffScope = scopeRaw === "vs_base" ? "vs_base" : "working_tree";
    const state = load();
    const mount = state.mounts[workspaceId];
    if (!mount?.directory || !fs.existsSync(mount.directory)) {
      return reply.code(409).send({
        code: "WORKSPACE_NOT_MOUNTED",
        message: "当前电脑尚未挂载该 Workspace 本地副本，挂载后可查看聚合产出",
      });
    }
    const input = await buildWorkspaceArtifactsInput({
      apiOrigin: options.apiOrigin,
      home: options.home,
      state,
      workspaceId,
      scope,
      orchestrationManager: options.orchestrationManager,
    });
    return await collectWorkspaceArtifacts(input);
  });

  app.get("/local/workspaces/:id/artifacts/content", async (request, reply) => {
    const workspaceId = (request.params as { id: string }).id;
    const query = (request.query ?? {}) as { key?: string; scope?: string };
    const key = String(query.key || "").trim();
    if (!key) {
      return reply.code(400).send({ code: "MISSING_ARTIFACT_KEY", message: "缺少产出标识 key" });
    }
    const scope: GitDiffScope = query.scope === "vs_base" ? "vs_base" : "working_tree";
    const state = load();
    const input = await buildWorkspaceArtifactsInput({
      apiOrigin: options.apiOrigin,
      home: options.home,
      state,
      workspaceId,
      scope,
      orchestrationManager: options.orchestrationManager,
    });
    return await readWorkspaceArtifactContent({ ...input, contentKey: key });
  });

  app.get("/local/workspaces/:id/artifacts/media", async (request, reply) => {
    const workspaceId = (request.params as { id: string }).id;
    const key = String((request.query as { key?: string })?.key || "").trim();
    const state = load();
    const mount = state.mounts[workspaceId];
    if (!mount?.directory || !fs.existsSync(mount.directory)) {
      return reply
        .code(404)
        .send({ code: "WORKSPACE_NOT_MOUNTED", message: "本机未挂载该 Workspace" });
    }
    const input = await buildWorkspaceArtifactsInput({
      apiOrigin: options.apiOrigin,
      home: options.home,
      state,
      workspaceId,
      orchestrationManager: options.orchestrationManager,
    });
    const mountedDirs = input.repoTargets.map((r) => path.resolve(r.folderPath)).filter(Boolean);
    let candidate = "";
    if (key.startsWith("container:")) {
      const rel = decodeURIComponent(key.slice("container:".length));
      if (rel.split(/[\\/]/).includes("..")) {
        return reply.code(400).send({ code: "INVALID_PATH", message: "非法路径" });
      }
      candidate = path.resolve(mount.directory, rel);
    } else if (key.startsWith("agent-file:")) {
      candidate = decodeURIComponent(key.slice("agent-file:".length));
    } else {
      return reply.code(400).send({ code: "INVALID_MEDIA_KEY", message: "无效的图片标识" });
    }
    const allowedExternal = collectAllowedExternalArtifactFiles(
      mount.directory,
      mount.workspaceFile,
      mountedDirs,
      os.homedir(),
    );
    const safePath = resolveWhitelistedArtifactPath(
      candidate,
      [mount.directory, ...mountedDirs],
      allowedExternal,
    );
    const ext = path.extname(safePath).toLowerCase();
    const mime = MEDIA_MIME_BY_EXT[ext];
    if (!mime) {
      return reply.code(415).send({ code: "UNSUPPORTED_MEDIA", message: "仅支持预览常见图片格式" });
    }
    const buf = fs.readFileSync(safePath);
    return reply
      .header("Content-Type", mime)
      .header("Cache-Control", "private, max-age=15")
      .send(buf);
  });

  app.post("/local/workspaces/:id/artifacts/pin", async (request, reply) => {
    const workspaceId = (request.params as { id: string }).id;
    const body = (request.body ?? {}) as {
      title?: string;
      contentKey?: string;
      markdown?: string;
      source?: PlanArtifactSource;
      sourceRef?: string;
      adopt?: boolean;
      syncHandoff?: boolean;
    };
    const state = load();
    const input = await buildWorkspaceArtifactsInput({
      apiOrigin: options.apiOrigin,
      home: options.home,
      state,
      workspaceId,
      orchestrationManager: options.orchestrationManager,
    });
    let title = String(body.title || "").trim();
    let markdown = typeof body.markdown === "string" ? body.markdown : "";
    if (!markdown.trim() && body.contentKey) {
      const loaded = await readWorkspaceArtifactContent({
        ...input,
        contentKey: body.contentKey,
      });
      markdown = loaded.content;
      if (!title) title = loaded.title;
    }
    if (!markdown.trim()) {
      return reply.code(400).send({ code: "EMPTY_PLAN", message: "Plan 正文不能为空" });
    }
    const mountedRepoDirs = input.repoTargets
      .map((r) => path.resolve(r.folderPath))
      .filter(Boolean);
    const pinned = pinPlanToWorkspaceCwm({
      workspaceDir: input.workspaceDirectory,
      mountedRepoDirs,
      title: title || "已采纳实施计划",
      markdown,
      source: body.source || "pinned",
      sourceRef: body.sourceRef || body.contentKey,
      adopt: body.adopt !== false,
    });
    let handoffPath = "";
    if (body.syncHandoff) {
      try {
        const brief = await options.generateWorkspaceHandoff(workspaceId);
        handoffPath = brief.path;
      } catch {
        // non-fatal
      }
    }
    return {
      pinned: pinned.entry,
      absPath: pinned.absPath,
      manifest: pinned.manifest,
      ...(handoffPath ? { handoffPath } : {}),
    };
  });

  app.post("/local/workspaces/:id/artifacts/open", async (request, reply) => {
    const workspaceId = (request.params as { id: string }).id;
    const body = (request.body ?? {}) as {
      action?: "reveal" | "ide";
      filePath?: string;
      contentKey?: string;
      ide?: string;
    };
    const state = load();
    const input = await buildWorkspaceArtifactsInput({
      apiOrigin: options.apiOrigin,
      home: options.home,
      state,
      workspaceId,
      orchestrationManager: options.orchestrationManager,
    });
    const mountedRepoDirs = input.repoTargets
      .map((r) => path.resolve(r.folderPath))
      .filter(Boolean);
    let candidate = typeof body.filePath === "string" ? body.filePath.trim() : "";
    if (!candidate && body.contentKey) {
      const loaded = await readWorkspaceArtifactContent({
        ...input,
        contentKey: body.contentKey,
      });
      candidate = loaded.filePath || "";
    }
    if (!candidate) {
      return reply
        .code(400)
        .send({ code: "NO_LOCAL_FILE", message: "该产出为内联内容，没有对应的本机文件" });
    }
    const allowedExternal = collectAllowedExternalArtifactFiles(
      input.workspaceDirectory,
      input.workspaceFile || "",
      mountedRepoDirs,
      os.homedir(),
    );
    const safePath = resolveWhitelistedArtifactPath(
      candidate,
      [input.workspaceDirectory, ...mountedRepoDirs],
      allowedExternal,
    );
    if (body.action === "reveal") {
      await revealInFileManager(safePath);
      return { opened: true, action: "reveal", filePath: safePath };
    }
    const ide: Ide = isValidIde(body.ide) ? body.ide : "vscode";
    const configured = resolveToolCommandForIde(ide, state.tools);
    await openFileInEditor(safePath, ide, configured);
    return { opened: true, action: "ide", ide, filePath: safePath };
  });

  app.post("/local/workspaces/:id/artifacts/dispatch-plan", async (request, reply) => {
    const workspaceId = (request.params as { id: string }).id;
    const body = (request.body ?? {}) as {
      title?: string;
      contentKey?: string;
      markdown?: string;
      tool?: string;
      permissionMode?: string;
      repositoryId?: string;
      prompt?: string;
      autoReviewEnabled?: boolean;
      maxRetries?: number;
    };
    if (!isManagedCliTool(body.tool)) {
      return reply.code(400).send({
        code: "INVALID_CLI_TOOL",
        message:
          "请选择有效的本机 CLI Agent（claudecode-cli / cursor-cli / grok-cli / codex-cli / opencode-cli）",
      });
    }
    const state = load();
    const input = await buildWorkspaceArtifactsInput({
      apiOrigin: options.apiOrigin,
      home: options.home,
      state,
      workspaceId,
      orchestrationManager: options.orchestrationManager,
    });
    let planTitle = String(body.title || "").trim();
    let planMd = typeof body.markdown === "string" ? body.markdown : "";
    if (!planMd.trim() && body.contentKey) {
      const loaded = await readWorkspaceArtifactContent({
        ...input,
        contentKey: body.contentKey,
      });
      planMd = loaded.content;
      if (!planTitle) planTitle = loaded.title;
    }
    if (!planMd.trim()) {
      return reply.code(400).send({ code: "EMPTY_PLAN", message: "请先选择有效的 Plan 内容" });
    }
    const mountedRepoDirs = input.repoTargets
      .map((r) => path.resolve(r.folderPath))
      .filter(Boolean);
    const pinned = pinPlanToWorkspaceCwm({
      workspaceDir: input.workspaceDirectory,
      mountedRepoDirs,
      title: planTitle || "实施计划",
      markdown: planMd,
      source: "pinned",
      sourceRef: body.contentKey,
      adopt: true,
    });

    const targetRepo = body.repositoryId
      ? input.repoTargets.find((r) => r.repositoryId === body.repositoryId)
      : undefined;
    const executionCwd = targetRepo?.folderPath || input.workspaceDirectory;
    let baseHandoffMarkdown = "";
    try {
      const brief = await options.generateWorkspaceHandoff(workspaceId);
      baseHandoffMarkdown = brief.markdown;
    } catch {
      // non-fatal
    }
    const batch = await options.orchestrationManager.createAndStartBatch({
      workspaceId,
      workspaceSlug: input.workspaceSlug,
      workspaceDirectory: input.workspaceDirectory,
      title: `按方案执行：${pinned.entry.title}`,
      goal: body.prompt?.trim() || `严格依据方案 ${pinned.entry.relPath} 完成编码实现与自测验证。`,
      autoReviewPolicy: {
        enabled: Boolean(body.autoReviewEnabled),
        maxRetriesPerWorker:
          typeof body.maxRetries === "number" ? Math.min(3, Math.max(0, body.maxRetries)) : 1,
      },
      repoTargets: input.repoTargets.map((r) => ({
        ...(r.repositoryId ? { repositoryId: r.repositoryId } : {}),
        alias: r.alias,
        folderPath: r.folderPath,
      })),
      ...(input.requirement ? { acceptanceRequirement: input.requirement } : {}),
      baseHandoffMarkdown,
      workers: [
        {
          taskKey: "plan-exec",
          role: targetRepo ? `${targetRepo.alias} 执行` : "方案执行",
          title: `执行方案：${pinned.entry.title}`,
          prompt: [
            `请严格按照已采纳方案文件 \`${pinned.entry.relPath}\`（绝对路径 \`${pinned.absPath}\`）落地实现。`,
            body.prompt?.trim() ? `补充要求：${body.prompt.trim()}` : "",
          ]
            .filter(Boolean)
            .join("\n"),
          ...(targetRepo?.repositoryId ? { repositoryId: targetRepo.repositoryId } : {}),
          ...(targetRepo?.alias ? { repositoryAlias: targetRepo.alias } : {}),
          targetScope: targetRepo ? "repository" : "workspace",
          executionCwd,
          tool: body.tool,
          permissionMode: normalizePermissionMode(body.permissionMode ?? "edit"),
          configuredCommand: resolveToolCommandForIde(body.tool, state.tools),
        },
      ],
    });
    return reply.code(202).send({ batch, pinned: pinned.entry });
  });
}
