import fastifyStatic from "@fastify/static";
import Fastify from "fastify";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { registerAgentRoutes } from "./agent-routes.ts";
import { registerAgentRunRoutes } from "./agent-run-routes.ts";
import { createAgentTurnManager } from "./agent-turn-runner.ts";
import { registerLocalRoutes } from "./local-routes.ts";
import { registerMcpRoutes } from "./mcp-routes.ts";
import { registerApiProxy } from "./proxy.ts";
import { gitExecution } from "./runtime/index.ts";
import { registerSkillRoutes } from "./skills/skill-routes.ts";
import { readState, stateDirectory } from "./state.ts";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export async function buildClient(options?: {
  apiOrigin?: string;
  staticDir?: string;
  home?: string;
}) {
  const apiOrigin = options?.apiOrigin || process.env.CWM_API_ORIGIN || "http://127.0.0.1:8000";
  const home = options?.home || stateDirectory();
  const app = Fastify({ logger: false });
  app.addHook("preHandler", (_request, _reply, done) => {
    const gitExe = readState(home).git;
    if (gitExe) {
      gitExecution.run({ executable: gitExe }, done);
    } else {
      done();
    }
  });
  app.setErrorHandler((error, _request, reply) => {
    const message = error instanceof Error ? error.message : "客户端请求失败";
    reply.code(400).send({ code: "CLIENT_ERROR", message });
  });
  const turnManager = createAgentTurnManager();
  app.addHook("onClose", () => {
    turnManager.cancelAll();
  });
  registerLocalRoutes(app, home, apiOrigin);
  registerMcpRoutes(app, home);
  registerSkillRoutes(app, home);
  registerAgentRunRoutes(app, home, turnManager);
  registerAgentRoutes(app, home, apiOrigin, turnManager);
  registerApiProxy(app, apiOrigin);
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
