import type { AssistantGrant, Ide } from "@code-workspace/contracts";
import { detectToolCommands, launchIde, openDirectoryPicker } from "@code-workspace/runtime";
import type { FastifyInstance, FastifyRequest } from "fastify";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runGit } from "../../../packages/runtime/src/git/commands.ts";
import { gitExecution } from "../../../packages/runtime/src/git/context.ts";
import { checkedPath, inside } from "./paths.ts";
import { StateStore, scopeKey } from "./state.ts";
import { localWorkspace } from "./workspace-files.ts";

export const requestGrant = (request: FastifyRequest) =>
  (request as unknown as { assistantGrant: AssistantGrant }).assistantGrant;

/**
 * Copies that live under the working directory and are therefore the ones the page shows as
 * local. A copy outside it is not counted: changing the directory would not disturb that one.
 */
export function mountedWorkspaces(store: StateStore, root: string): number {
  let base: string;
  try {
    base = fs.realpathSync(root);
  } catch {
    return 0;
  }
  return Object.values(store.state.mounts).filter((mount) => {
    try {
      return inside(base, fs.realpathSync(mount.directory));
    } catch {
      return false;
    }
  }).length;
}
export function registerLocalRoutes(
  app: FastifyInstance,
  store: StateStore,
  options: { pickDirectory?: typeof openDirectoryPicker } = {},
) {
  const git = <T>(fn: () => Promise<T>) => gitExecution.run({ executable: store.state.git }, fn);
  app.get("/v1/capabilities", async () => {
    let version = "",
      error = "";
    try {
      version = await git(() => runGit(os.homedir(), ["--version"]));
    } catch (cause) {
      error = (cause as Error).message;
    }
    const match = version.match(/(\d+)\.(\d+)/);
    const gitReady = Boolean(match && (+match[1] > 2 || (+match[1] === 2 && +match[2] >= 38)));
    let rootReady = false;
    try {
      fs.accessSync(store.state.root, fs.constants.W_OK);
      rootReady = fs.statSync(store.state.root).isDirectory();
    } catch {}
    const { privateKey: _privateKey, ...device } = store.state.identity;
    return {
      device,
      gitVersion: version,
      gitReady,
      rootReady,
      ready: gitReady && rootReady,
      error,
      root: store.state.root,
      git: store.state.git,
      tools: store.state.tools,
      // The page greys out the directory field while any copy still lives under it, so the count
      // has to describe the saved root rather than whatever the user has typed into the form.
      mountedWorkspaces: mountedWorkspaces(store, store.state.root),
    };
  });
  app.get("/v1/settings", async () => ({
    parentFolder: store.state.root,
    git: store.state.git,
    tools: store.state.tools,
  }));
  app.patch("/v1/settings", async (request) => {
    const body = request.body as {
      parentFolder?: string;
      git?: string;
      tools?: Record<string, string>;
    };
    let root = store.state.root;
    let gitPath = store.state.git;
    if (body.parentFolder !== undefined) {
      if (!path.isAbsolute(body.parentFolder) || !fs.statSync(body.parentFolder).isDirectory())
        throw new Error("请选择本机已存在的绝对目录");
      fs.accessSync(body.parentFolder, fs.constants.W_OK);
      const next = fs.realpathSync(body.parentFolder);
      // A copy under the current directory is only meaningful there; moving the directory would
      // leave it stranded. Refuse rather than move or silently orphan it.
      const mounted = next === fs.realpathSync(root) ? 0 : mountedWorkspaces(store, root);
      if (mounted)
        throw Object.assign(
          new Error(
            `当前目录下还有 ${mounted} 个本机副本，请先在 Workspace 页面移除它们，再更换工作目录`,
          ),
          { statusCode: 409 },
        );
      root = next;
    }
    if (body.git !== undefined) {
      if (body.git !== "git" && !path.isAbsolute(body.git))
        throw new Error("Git 路径必须是绝对路径");
      await gitExecution.run({ executable: body.git }, () => runGit(os.homedir(), ["--version"]));
      gitPath = body.git;
    }
    store.state.root = root;
    store.state.git = gitPath;
    if (body.tools) store.state.tools = { ...store.state.tools, ...body.tools };
    store.save();
    return {
      parentFolder: store.state.root,
      git: store.state.git,
      tools: store.state.tools,
    };
  });
  app.post("/v1/directories/select", async (request, reply) => {
    const initial =
      (request.body as { initialPath?: string })?.initialPath || store.state.root || os.homedir();
    if (!path.isAbsolute(initial) || !fs.existsSync(initial))
      throw new Error("目录不存在或不是绝对路径");
    const result = await (options.pickDirectory || openDirectoryPicker)(initial);
    return result ? { path: result } : reply.code(204).send();
  });
  app.post("/v1/directories/default", async () => {
    const preferred = path.join(os.homedir(), "Documents", "code-workspace");
    fs.mkdirSync(preferred, { recursive: true });
    return { path: fs.realpathSync(preferred) };
  });
  // platform travels with the result: the page decides whether these paths belong to this browser.
  app.post("/v1/tools/detect", async () => ({
    tools: detectToolCommands(),
    platform: process.platform,
  }));
  app.get("/v1/workspaces", async (request) => {
    const grant = requestGrant(request);
    return Object.values(store.state.mounts)
      .filter((mount) => mount.workbenchId === grant.workbenchId && mount.userId === grant.userId)
      .map((mount) => ({ ...mount, exists: fs.existsSync(mount.directory) }));
  });
  app.post("/v1/repositories", async (request) => {
    const grant = requestGrant(request),
      body = request.body as { repositoryId: string; path: string };
    if (!body.repositoryId || !path.isAbsolute(body.path))
      throw new Error("请填写仓库身份与本机绝对目录");
    const root = fs.realpathSync(body.path);
    if (fs.realpathSync(await git(() => runGit(root, ["rev-parse", "--show-toplevel"]))) !== root)
      throw new Error("请选择 Git 仓库根目录");
    store.state.repositories[scopeKey(grant.workbenchId, grant.userId, body.repositoryId)] = root;
    store.save();
    return { path: root };
  });
  app.post("/v1/tools/launch", async (request, reply) => {
    const grant = requestGrant(request),
      body = request.body as { workspaceId: string; ide: Ide; mountIndex?: number; agent?: string };
    if (body.agent && body.agent !== "none")
      return reply
        .code(400)
        .send({ code: "AGENT_COMPANION_REMOVED", error: "请选择独立的 Agent 工具" });
    if (
      ![
        "vscode",
        "cursor",
        "cursor-agent",
        "idea",
        "codex",
        "claude",
        "opencode",
        "codex-cli",
        "cursor-cli",
        "opencode-cli",
        "claudecode-cli",
      ].includes(body.ide)
    )
      throw new Error("工具类型无效");
    const mount = store.state.mounts[scopeKey(grant.workbenchId, grant.userId, body.workspaceId)];
    if (!mount) throw new Error("请先在当前电脑创建本地副本");
    // A mount may be a plain directory: the .code-workspace document is optional.
    const workspaceDocument = fs.existsSync(mount.workspaceFile);
    let target = checkedPath(
      mount.directory,
      workspaceDocument ? mount.workspaceFile : mount.directory,
    );
    let targetKind: "workspace" | "directory" = workspaceDocument ? "workspace" : "directory";
    if (body.mountIndex !== undefined) {
      if (!Number.isInteger(body.mountIndex) || body.mountIndex < 0)
        throw new Error("仓库索引无效");
      const folder = localWorkspace(store, grant, body.workspaceId).folders[body.mountIndex];
      if (!folder?.exists) throw new Error("挂载仓库不存在");
      target = folder.path;
      targetKind = "directory";
    }
    const key =
      (
        {
          "codex-cli": "codex",
          "cursor-cli": "cursorCli",
          "claudecode-cli": "claude",
          "opencode-cli": "opencode",
          "cursor-agent": "cursor",
        } as Record<string, string>
      )[body.ide] || body.ide;
    await launchIde(target, body.ide, store.state.tools[key] || "", targetKind);
    return reply.code(202).send({ opened: true, ide: body.ide });
  });
}
