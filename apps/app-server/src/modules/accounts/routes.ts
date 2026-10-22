import { type FastifyInstance } from "fastify";
import { WorkbenchContextManager } from "../../infrastructure/context.ts";
import type { WorkbenchDatabase } from "../../infrastructure/database.ts";
import { allowedPageHost } from "./access-policy.ts";
import {
  createInvite,
  createLogin,
  createUser,
  deleteLogin,
  findUser,
  listInvites,
  readLogin,
  takeInvite,
  userCount,
  validAccount,
  verifyPassword,
} from "./service.ts";
export function registerAccountRoutes(
  app: FastifyInstance,
  contexts: WorkbenchContextManager,
  bootstrapToken: string,
  sessionToken: string,
  secureCookies = false,
) {
  const issueCookie = (
    reply: { setCookie: Function },
    db: WorkbenchDatabase,
    user: { id: string; username: string },
  ) => {
    const sessionId = createLogin(db, user.id);
    reply.setCookie("workbench_session", sessionId, {
      httpOnly: true,
      sameSite: "strict",
      path: "/",
      secure: secureCookies,
      maxAge: 7 * 24 * 60 * 60,
    });
    return { id: user.id, username: user.username };
  };

  const samePage = (request: { headers: { host?: string; origin?: string } }) => {
    const host = request.headers.host;
    const origin = request.headers.origin;
    return Boolean(host && (origin === `http://${host}` || origin === `https://${host}`));
  };

  app.get("/api/auth/status", async (request) => {
    const db = contexts.current().db;
    const login = readLogin(db, request.cookies.workbench_session);
    return {
      hasAccount: userCount(db) > 0,
      user: login ? { id: login.userId, username: login.username } : null,
    };
  });

  app.post("/api/auth/setup", async (request, reply) => {
    if (!samePage(request)) return reply.code(403).send({ error: "请从工作台页面访问" });
    const db = contexts.forWrite().db;
    if (userCount(db) > 0)
      return reply.code(409).send({ error: "已经有账号，请登录或使用邀请码注册" });
    const body = request.body as { username?: string; password?: string };
    const username = String(body?.username || "").trim();
    const password = String(body?.password || "");
    const invalid = validAccount(username, password);
    if (invalid) return reply.code(400).send({ error: invalid });
    const user = createUser(db, username, password);
    return issueCookie(reply, db, user);
  });

  app.post("/api/auth/register", async (request, reply) => {
    if (!samePage(request)) return reply.code(403).send({ error: "请从工作台页面访问" });
    const db = contexts.forWrite().db;
    if (userCount(db) === 0) return reply.code(409).send({ error: "请先创建第一个账号" });
    const body = request.body as { username?: string; password?: string; code?: string };
    const username = String(body?.username || "").trim();
    const password = String(body?.password || "");
    const invalid = validAccount(username, password);
    if (invalid) return reply.code(400).send({ error: invalid });
    if (!String(body?.code || "").trim()) return reply.code(400).send({ error: "请填写邀请码" });
    if (findUser(db, username)) return reply.code(409).send({ error: "用户名已存在" });
    const user = db.transaction(() => {
      const created = createUser(db, username, password);
      if (!takeInvite(db, String(body.code), created.id)) throw new Error("邀请码无效或已使用");
      return created;
    });
    try {
      return issueCookie(reply, db, user());
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : "注册失败" });
    }
  });

  app.post("/api/auth/login", async (request, reply) => {
    if (!samePage(request)) return reply.code(403).send({ error: "请从工作台页面访问" });
    const db = contexts.current().db;
    const body = request.body as { username?: string; password?: string };
    const user = findUser(db, String(body?.username || "").trim());
    if (!user || !verifyPassword(String(body?.password || ""), user.password_hash))
      return reply.code(401).send({ error: "用户名或密码错误" });
    return issueCookie(reply, db, user);
  });

  app.post("/api/auth/logout", async (request, reply) => {
    deleteLogin(contexts.forWrite().db, request.cookies.workbench_session);
    reply.clearCookie("workbench_session", { path: "/" });
    return { ok: true };
  });

  app.get("/api/auth/invites", async (_request) => listInvites(contexts.current().db));

  app.post("/api/auth/invites", async (request) => {
    const userId = (request as { userId?: string }).userId;
    if (!userId) return { error: "请先登录" };
    return createInvite(contexts.forWrite().db, userId);
  });

  app.post("/api/session", async (request, reply) => {
    // Exact Origin excludes other sites and other ports. Browsers on a raw IP address
    // may label the request cross-site, so Fetch Metadata is not a reliable gate here.
    const host = request.headers.host;
    const origin = request.headers.origin;
    if (
      !allowedPageHost(host, request.ip) ||
      (origin !== `http://${host}` && origin !== `https://${host}`)
    ) {
      return reply
        .code(403)
        .send({ error: "请从本机工作台页面访问", code: "SESSION_ORIGIN_REQUIRED" });
    }
    reply.header("Cache-Control", "no-store");
    reply.setCookie("workbench_session", sessionToken, {
      httpOnly: true,
      sameSite: "strict",
      path: "/",
      secure: false,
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
}
