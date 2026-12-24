import fastifyStatic from "@fastify/static";
import Fastify from "fastify";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { registerAgentRoutes } from "./agent-routes.ts";
import { registerAgentRunRoutes } from "./agent-run-routes.ts";
import { createAgentTurnManager } from "./agent-turn-runner.ts";
import { backendContext, buildBackendHeadersObject, resolveApiOrigin } from "./api-client.ts";
import { registerCollaborationRoutes } from "./collaboration-routes.ts";
import { registerLocalRoutes } from "./local-routes.ts";
import { registerMcpRoutes } from "./mcp-routes.ts";
import { createPipelineWatcherManager } from "./pipeline-watcher.ts";
import { registerApiProxy } from "./proxy.ts";
import {
  createUpdateManager,
  defaultManagedCliRunner,
  gitExecution,
  type ClientRestartRequest,
  type UpdateManagerOptions,
} from "./runtime/index.ts";
import { listActiveSkillJobs } from "./skills/runner.ts";
import { registerSkillRoutes } from "./skills/skill-routes.ts";
import { ensureDeviceId, readState, stateDirectory, writeState } from "./state.ts";
import { registerTeamRoutes } from "./team-routes.ts";
import { registerUpdateRoutes } from "./update-routes.ts";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export async function buildClient(options?: {
  apiOrigin?: string;
  staticDir?: string;
  home?: string;
  listenConfig?: { host: string; port: number };
  onRequestRestart?: (request: ClientRestartRequest) => Promise<void> | void;
  updater?: Partial<UpdateManagerOptions>;
}) {
  const apiOrigin = options?.apiOrigin || process.env.CWM_API_ORIGIN || "http://127.0.0.1:8000";
  const home = options?.home || stateDirectory();
  ensureDeviceId(home);
  const app = Fastify({ logger: false });
  app.addHook("preHandler", (_request, _reply, done) => {
    const gitExe = readState(home).git;
    const runNext = () => {
      if (gitExe) {
        gitExecution.run({ executable: gitExe }, done);
      } else {
        done();
      }
    };
    backendContext.run({ home, fallbackOrigin: apiOrigin }, runNext);
  });
  app.setErrorHandler((error, _request, reply) => {
    const message = error instanceof Error ? error.message : "客户端请求失败";
    reply.code(400).send({ code: "CLIENT_ERROR", message });
  });
  const turnManager = createAgentTurnManager();
  const pipelineWatcher = createPipelineWatcherManager({ home, fallbackApiOrigin: apiOrigin });
  const updateManager = createUpdateManager({
    home,
    apiOrigin,
    getApiOrigin: () => resolveApiOrigin(readState(home), apiOrigin),
    getApiHeaders: () => buildBackendHeadersObject(readState(home)),
    listenConfig: options?.listenConfig,
    onRequestRestart: options?.onRequestRestart,
    getGitExecutable: () => readState(home).git || "git",
    getPreferences: () => readState(home).updater,
    savePreferences: (next) => {
      const current = readState(home);
      writeState({ ...current, updater: next }, home);
    },
    getActiveTasks: () => {
      const chatTurns = turnManager.listActive().length;
      const skillJobs = listActiveSkillJobs(home).length;
      const managedCliRuns = defaultManagedCliRunner.activeCount();
      return {
        chatTurns,
        skillJobs,
        managedCliRuns,
        total: chatTurns + skillJobs + managedCliRuns,
      };
    },
    cancelActiveTasks: () => {
      turnManager.cancelAll();
      defaultManagedCliRunner.cancelAll(home);
    },
    // 仅真实运行态（带 onRequestRestart 或显式启用）才启动后台定时器，避免测试环境泄露后台网络请求
    disableAutoTimer: options?.updater?.disableAutoTimer ?? !options?.onRequestRestart,
    ...options?.updater,
  });
  updateManager.startBackgroundChecks();

  app.addHook("onClose", () => {
    turnManager.cancelAll();
    pipelineWatcher.dispose();
    updateManager.dispose();
  });
  const localHelpers = registerLocalRoutes(app, home, apiOrigin, pipelineWatcher);
  registerTeamRoutes(app, home, apiOrigin, {
    onTeamModeDisabled: () => pipelineWatcher.dispose(),
  });
  registerCollaborationRoutes(app, {
    home,
    apiOrigin,
    pipelineWatcher,
    generateWorkspaceHandoff: localHelpers.generateWorkspaceHandoff,
  });
  registerMcpRoutes(app, home);
  registerSkillRoutes(app, home);
  registerUpdateRoutes(app, updateManager);
  registerAgentRunRoutes(app, home, turnManager);
  registerAgentRoutes(app, home, apiOrigin, turnManager, updateManager, pipelineWatcher);
  registerApiProxy(app, apiOrigin, home);
  const staticDir = options?.staticDir || path.join(frontendRoot, "dist");
  if (fs.existsSync(staticDir)) {
    await app.register(fastifyStatic, { root: staticDir });
    app.setNotFoundHandler((request, reply) => {
      if (
        request.url.startsWith("/api") ||
        request.url.startsWith("/local") ||
        request.url.startsWith("/health")
      ) {
        return reply.code(404).send({ code: "NOT_FOUND", message: "路径不存在" });
      }
      return reply.sendFile("index.html");
    });
  }
  return app;
}
