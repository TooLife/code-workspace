import type { Agent, Ide } from "@code-workspace/contracts";
import { launchIde, workspaceLocalFile } from "@code-workspace/runtime";
import { type FastifyInstance } from "fastify";
import fs from "node:fs";
import path from "node:path";
import { loadWorkbenchSettings } from "../../infrastructure/config-store.ts";
import { WorkbenchContextManager } from "../../infrastructure/context.ts";
import { type JsonObject } from "../../shared/json.ts";
import { requestUserId } from "../accounts/access-policy.ts";
import { userTools, viewerParent } from "../accounts/service.ts";
export function registerLaunchRoutes(
  app: FastifyInstance,
  contexts: WorkbenchContextManager,
  settingsFile: string,
) {
  app.post("/api/launches", async (request, reply) => {
    const { db, parent } = contexts.forWrite();
    const body = request.body as {
      workspaceId?: string;
      mountIndex?: number;
      ide?: Ide;
      agent?: Agent;
    };
    if (
      !body.workspaceId ||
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
      ].includes(String(body.ide)) ||
      !["none", "claude", "codex"].includes(String(body.agent))
    ) {
      return reply.code(400).send({ error: "启动参数无效" });
    }
    if (body.agent !== "none")
      return reply
        .code(400)
        .send({ error: "请直接选择独立工具打开项目", code: "AGENT_COMPANION_REMOVED" });
    const workspace = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(body.workspaceId) as
      JsonObject | undefined;
    if (!workspace) return reply.code(404).send({ error: "Workspace 不存在" });
    const userId = requestUserId(request as { userId?: string });
    const root = viewerParent(db, userId, parent);
    const localFile = workspaceLocalFile(
      root,
      String(workspace.workspace_file || ""),
      String(workspace.slug || ""),
    );
    if (!localFile)
      return reply.code(409).send({
        error: "虚拟 Workspace 仅记录仓库与分支，没有本地文件可打开",
        code: "VIRTUAL_WORKSPACE",
      });
    const tools = userId
      ? userTools(db, userId)
      : loadWorkbenchSettings(settingsFile, parent).tools;
    if (body.mountIndex !== undefined) {
      if (!Number.isInteger(body.mountIndex) || body.mountIndex < 0 || body.agent !== "none")
        return reply.code(400).send({ error: "仓库打开参数无效" });
      const mount = db
        .prepare(
          "SELECT folder_path FROM workspace_repositories WHERE workspace_id = ? AND sort_order = ?",
        )
        .get(body.workspaceId, body.mountIndex) as { folder_path: string } | undefined;
      const mountRelative = mount?.folder_path
        ? path.relative(path.dirname(localFile), path.resolve(mount.folder_path))
        : "..";
      if (
        !mount?.folder_path ||
        !path.isAbsolute(mount.folder_path) ||
        mountRelative === ".." ||
        mountRelative.startsWith(".." + path.sep) ||
        path.isAbsolute(mountRelative) ||
        !fs.existsSync(mount.folder_path)
      )
        return reply.code(404).send({ error: "挂载仓库的本地目录不存在" });
      try {
        const toolKey =
          (
            {
              "codex-cli": "codex",
              "cursor-cli": "cursorCli",
              "cursor-agent": "cursor",
              "opencode-cli": "opencode",
              "claudecode-cli": "claude",
            } as Record<string, keyof typeof tools>
          )[body.ide!] || (body.ide as keyof typeof tools);
        await launchIde(mount.folder_path, body.ide!, tools[toolKey], "directory");
        return reply.code(202).send({ opened: true, ide: body.ide });
      } catch (error) {
        return reply.code(503).send({
          error: error instanceof Error ? error.message : String(error),
          code: "REPOSITORY_LAUNCH_FAILED",
        });
      }
    }
    if (body.ide !== "vscode" && body.ide !== "cursor") {
      if (body.agent !== "none")
        return reply.code(400).send({ error: "独立工具直接打开项目，不需要额外 Agent" });
      try {
        const toolKey =
          (
            {
              "codex-cli": "codex",
              "cursor-cli": "cursorCli",
              "cursor-agent": "cursor",
              "opencode-cli": "opencode",
              "claudecode-cli": "claude",
            } as Record<string, keyof typeof tools>
          )[body.ide!] || (body.ide as keyof typeof tools);
        await launchIde(localFile, body.ide!, tools[toolKey]);
        return reply.code(202).send({ opened: true, ide: body.ide });
      } catch (error) {
        return reply.code(503).send({
          error: error instanceof Error ? error.message : String(error),
          code: "TOOL_LAUNCH_FAILED",
        });
      }
    }
    try {
      await launchIde(localFile, body.ide!, tools[body.ide as "vscode" | "cursor"]);
      return reply.code(202).send({ opened: true, ide: body.ide });
    } catch (error) {
      return reply.code(503).send({
        error: error instanceof Error ? error.message : String(error),
        code: "IDE_NOT_FOUND",
      });
    }
  });
}
