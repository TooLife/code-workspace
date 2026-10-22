import cookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyInstance } from "fastify";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { loadWorkbenchSettings, workbenchDataDirectory } from "./infrastructure/config-store.ts";
import {
  createWorkbenchContext,
  WorkbenchContextManager,
  WorkbenchSwitchingError,
  type WorkbenchContext,
  type WorkbenchContextSettings,
} from "./infrastructure/context.ts";
import { allowedPageHost, requestHostname } from "./modules/accounts/access-policy.ts";
import { registerAccountRoutes } from "./modules/accounts/routes.ts";
import { readLogin } from "./modules/accounts/service.ts";
import { registerArchives } from "./modules/archive/routes.ts";
import { registerCentralBoundary } from "./modules/assistant/central.ts";
import { registerMountReceipts } from "./modules/assistant/mount-receipts.ts";
import { registerLocalOperations } from "./modules/assistant/operations.ts";
import { registerAssistantReviews } from "./modules/assistant/reviews.ts";
import { registerAssistantRoutes } from "./modules/assistant/routes.ts";
import { registerJobRoutes } from "./modules/jobs/routes.ts";
import { registerNotifications } from "./modules/notifications/routes.ts";
import { registerVersionRoutes } from "./modules/releases/routes.ts";
import { registerRepositoryRoutes } from "./modules/repositories/routes.ts";
import { registerRequirementRoutes } from "./modules/requirements/routes.ts";
import { registerReleaseIntegrity } from "./modules/reviews/integrity.ts";
import { registerReportRoutes } from "./modules/reviews/routes.ts";
import { registerSettingsRoutes } from "./modules/settings/routes.ts";
import { registerWorkspaceRoutes } from "./modules/workspaces/routes.ts";
import { type ServerOptions } from "./server-options.ts";
export async function buildServer(options: ServerOptions): Promise<FastifyInstance> {
  const fallbackParent = path.resolve(options.parent);
  const settingsFile =
    options.settingsFile ??
    path.join(process.env.HOME || fallbackParent, ".code-workspace-manager", "settings.json");
  const initialSettings = loadWorkbenchSettings(settingsFile, fallbackParent);
  // Fixed per process: the pointer file, not settings.parentFolder, says where workbench.sqlite
  // lives. In a container the mounted database and the recorded workspace root differ.
  const dataDirectory = workbenchDataDirectory(settingsFile, fallbackParent);
  const contextSettings = new WeakMap<WorkbenchContext, WorkbenchContextSettings>();
  const createContext = async (settings: WorkbenchContextSettings) => {
    const settingsRef = {
      ...settings,
      workspaceSources: [...settings.workspaceSources],
      tools: { ...settings.tools },
    };
    const context = await createWorkbenchContext({
      settings: settingsRef,
      dataDirectory,
      watch: options.watch,
      central: true,
    });
    contextSettings.set(context, settingsRef);
    return context;
  };
  const initialContext = await createContext(initialSettings);
  const contexts = new WorkbenchContextManager(initialContext, createContext);
  const bootstrapToken = options.token ?? randomBytes(24).toString("hex");
  const sessionToken = randomBytes(24).toString("hex");
  const app = Fastify({ logger: true, bodyLimit: 1024 * 1024 });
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
  app.addHook("onRequest", async (request, reply) => {
    const host = request.headers.host ?? "";
    const configuredHost = options.publicOrigin ? new URL(options.publicOrigin).host : undefined;
    // A container sees the Docker gateway as the client address, so the loopback rule cannot
    // admit a browser reaching a published port. CWM_TRUSTED_HOSTS names that entry explicitly.
    const trustedHost = options.trustedHosts?.includes(requestHostname(host).toLowerCase());
    if (!allowedPageHost(host, request.ip) && host !== configuredHost && !trustedHost) {
      return reply.code(403).send({ error: "仅允许本机访问", code: "LOCAL_ONLY" });
    }
    const origin = request.headers.origin;
    if (origin && origin !== `http://${host}` && origin !== `https://${host}`) {
      return reply.code(403).send({ error: "请求来源不受信任", code: "INVALID_ORIGIN" });
    }
    const pathOnly = request.url.split("?")[0];
    const open =
      pathOnly === "/api/health" ||
      pathOnly === "/api/assistant/identity" ||
      pathOnly === "/api/assistant/validate" ||
      pathOnly === "/api/assistant/mount-receipts" ||
      /^\/api\/local-operations\/[^/]+\/receipts$/.test(pathOnly) ||
      pathOnly === "/api/auth/status" ||
      pathOnly === "/api/auth/setup" ||
      pathOnly === "/api/auth/register" ||
      pathOnly === "/api/auth/login";
    if (options.auth === false || !request.url.startsWith("/api/") || open) return;
    const login = readLogin(contexts.current().db, request.cookies.workbench_session);
    if (!login) return reply.code(401).send({ error: "请先登录", code: "LOGIN_REQUIRED" });
    (request as { userId?: string }).userId = login.userId;
  });

  registerArchives(app, contexts);

  app.get("/api/health", async () => {
    return { ok: true, mode: "central" };
  });

  registerAccountRoutes(
    app,
    contexts,
    bootstrapToken,
    sessionToken,
    options.publicOrigin?.startsWith("https://"),
  );
  registerAssistantRoutes(app, contexts);
  registerLocalOperations(app, contexts);
  registerMountReceipts(app, contexts);
  registerAssistantReviews(app, contexts);
  registerCentralBoundary(app, contexts);

  registerSettingsRoutes(app, contexts, settingsFile, options, contextSettings);

  registerWorkspaceRoutes(app, contexts);

  registerRepositoryRoutes(app, contexts, settingsFile);

  registerRequirementRoutes(app, contexts);

  registerVersionRoutes(app, contexts);

  registerReleaseIntegrity(app, contexts);
  registerNotifications(app, contexts);

  registerReportRoutes(app, contexts);

  registerJobRoutes(app, contexts);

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

export type { ServerOptions } from "./server-options.ts";
