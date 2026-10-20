import {
  detectToolCommands,
  isForeignAbsolutePath,
  openDirectoryPicker,
} from "@code-workspace/runtime";
import { type FastifyInstance } from "fastify";
import fs from "node:fs";
import path from "node:path";
import { loadWorkbenchSettings, saveWorkbenchSettings } from "../../infrastructure/config-store.ts";
import {
  WorkbenchContextManager,
  type WorkbenchContext,
  type WorkbenchContextSettings,
} from "../../infrastructure/context.ts";
import type { ServerOptions } from "../../server-options.ts";
import {
  saveUserTools,
  userParent,
  userSources,
  userTools,
  writeUserSetting,
} from "../accounts/service.ts";
import { userRootError, userSettingPaths, userSourceError } from "./paths.ts";
export function registerSettingsRoutes(
  app: FastifyInstance,
  contexts: WorkbenchContextManager,
  settingsFile: string,
  options: ServerOptions,
  contextSettings: WeakMap<WorkbenchContext, WorkbenchContextSettings>,
) {
  const settingsResponse = (context: WorkbenchContext) => {
    const settings = loadWorkbenchSettings(settingsFile, context.parent);
    const root = context.parent;
    return {
      ...settings,
      parentFolder: root,
      activeParent: root,
      hostPlatform: process.platform,
      restartRequired: false,
      paths: {
        database: path.join(root, ".workbench", "workbench.sqlite"),
        reports: path.join(root, ".workbench", "reports"),
        backups: path.join(root, ".workbench", "backups"),
        workspaces: root,
      },
    };
  };

  app.get("/api/settings", async (request) => {
    const context = contexts.current();
    const userId = (request as { userId?: string }).userId;
    if (!userId) return settingsResponse(context);
    const parentFolder = userParent(context.db, userId);
    return {
      parentFolder,
      workspaceSources: userSources(context.db, userId),
      tools: userTools(context.db, userId),
      activeParent: context.parent,
      hostPlatform: process.platform,
      restartRequired: false,
      paths: userSettingPaths(parentFolder, context.parent),
    };
  });

  app.post("/api/settings/tools/detect", async () => ({
    platform: process.platform,
    tools: detectToolCommands(),
  }));

  app.patch("/api/settings", async (request, reply) => {
    const context = contexts.forWrite();
    const userId = (request as { userId?: string }).userId;
    const body = request.body as {
      parentFolder?: string;
      catalogFile?: string;
      workspaceSources?: string[];
      tools?: Partial<
        Record<"vscode" | "cursor" | "idea" | "claude" | "codex" | "cursorCli" | "opencode", string>
      >;
    };
    if (userId) {
      const parentFolder = body.parentFolder?.trim() ?? userParent(context.db, userId);
      const rootError = userRootError(parentFolder);
      if (rootError) return reply.code(400).send({ error: rootError });
      const workspaceSources = [
        ...new Set(body.workspaceSources ?? userSources(context.db, userId)),
      ];
      for (const source of workspaceSources) {
        const sourceError = userSourceError(source);
        if (sourceError) return reply.code(400).send({ error: sourceError });
      }
      if (body.tools) {
        for (const [name, command] of Object.entries(body.tools)) {
          if (
            command &&
            !path.isAbsolute(command) &&
            !isForeignAbsolutePath(command) &&
            !/^[A-Za-z0-9._-]+$/.test(command)
          )
            return reply.code(400).send({ error: `${name} CLI 路径或命令无效` });
        }
        saveUserTools(context.db, userId, body.tools);
      } else userTools(context.db, userId);
      writeUserSetting(context.db, userId, "parentFolder", parentFolder);
      writeUserSetting(
        context.db,
        userId,
        "workspaceSources",
        workspaceSources.map((source) =>
          isForeignAbsolutePath(source) ? source : path.resolve(source),
        ),
      );
      return {
        parentFolder,
        workspaceSources: userSources(context.db, userId),
        tools: userTools(context.db, userId),
        activeParent: context.parent,
        hostPlatform: process.platform,
        restartRequired: false,
        paths: userSettingPaths(parentFolder, context.parent),
      };
    }
    const current = loadWorkbenchSettings(settingsFile, context.parent);
    const parentFolder = body.parentFolder ?? current.parentFolder;
    if (
      !path.isAbsolute(parentFolder) ||
      !fs.existsSync(parentFolder) ||
      !fs.statSync(parentFolder).isDirectory()
    ) {
      return reply.code(400).send({ error: "工作台根目录必须是已存在的绝对目录" });
    }
    const requestedCatalog = current.catalogFile;
    if (!path.isAbsolute(requestedCatalog))
      return reply.code(400).send({ error: "仓库目录文件必须使用绝对路径" });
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
    const catalogFile =
      parentChanged && path.resolve(requestedCatalog) === path.resolve(oldDefaultCatalog)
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
      const switching = contexts.switchTo(nextSettings, (value) =>
        saveWorkbenchSettings(settingsFile, value),
      );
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
    if (
      !path.isAbsolute(initialPath) ||
      !fs.existsSync(initialPath) ||
      !fs.statSync(initialPath).isDirectory()
    ) {
      return reply.code(400).send({ error: "目录选择器的初始路径必须是已存在的绝对目录" });
    }
    try {
      const selected = await (options.pickDirectory ?? openDirectoryPicker)(initialPath);
      if (!selected) return reply.code(204).send();
      if (
        !path.isAbsolute(selected) ||
        !fs.existsSync(selected) ||
        !fs.statSync(selected).isDirectory()
      ) {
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
}
