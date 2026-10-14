import type { FastifyInstance } from "fastify";
import type { WorkbenchDatabase } from "./database.ts";
import type { WorkbenchContextManager } from "./context.ts";
import { getConfig,setConfig } from "./config-store.ts";
import { readSecret,writeSecret,credentialStorage,type StoredAi } from "./credential-store.ts";
type AiSettings={baseUrl:string;model:string;apiKey:string};
export function loadAiSettings(db:WorkbenchDatabase):AiSettings{const value=getConfig<StoredAi>(db,"ai")!;return {baseUrl:value.baseUrl,model:value.model,apiKey:readSecret(value.apiKeyRef)};}
function publicSettings(value:StoredAi){return {baseUrl:value.baseUrl,model:value.model,hasApiKey:Boolean(value.apiKeyRef),protocol:"openai-chat-completions",credentialStorage:credentialStorage()};}
function endpoint(baseUrl: string, route: string) {
  const base = baseUrl.replace(/\/+$/, "");
  return base + (base.endsWith("/v1") ? "" : "/v1") + route;
}
async function gateway(settings: AiSettings, route: string, body?: unknown) {
  if (!settings.apiKey) throw new Error("请先保存 API 密钥");
  const response = await fetch(endpoint(settings.baseUrl, route), { method: body ? "POST" : "GET", headers: { Authorization: "Bearer " + settings.apiKey, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined, redirect: "error", signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error("网关请求失败（HTTP " + response.status + "），请检查地址、密钥、模型权限及协议");
  return response.json();
}
export async function completeWithAi(db:WorkbenchDatabase,messages: Array<{ role: "system" | "user" | "assistant"; content: string }>) {
  const settings = loadAiSettings(db);
  if (!settings.model) throw new Error("请先配置模型 ID");
  const result = await gateway(settings, "/chat/completions", { model: settings.model, messages, stream: false }) as { choices?: Array<{ message?: { content?: string } }> };
  const content = result.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) throw new Error("网关未返回有效文本，请确认兼容 Chat Completions 协议");
  return content;
}
export function registerAiSettings(app: FastifyInstance, contexts:WorkbenchContextManager) {
  app.get("/api/settings/ai", async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    return publicSettings(getConfig<StoredAi>(contexts.current().db,"ai")!);
  });
  app.patch("/api/settings/ai", async (request, reply) => {
    try {
      const body = request.body as { baseUrl?: string; model?: string; apiKey?: string; clearApiKey?: boolean };
      if (!body || typeof body.baseUrl !== "string" || typeof body.model !== "string" || (body.apiKey !== undefined && typeof body.apiKey !== "string")) throw new Error("配置格式无效");
      const url = new URL(body.baseUrl.trim());
      if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error("Base URL 必须为不含凭证、查询参数的 HTTPS 地址");
      const db=contexts.forWrite().db;
      const current = getConfig<StoredAi>(db,"ai")!;
      const baseUrl = url.toString().replace(/\/+$/, "");
      if (current.apiKeyRef && baseUrl !== current.baseUrl.replace(/\/+$/, "") && !body.apiKey?.trim() && !body.clearApiKey) throw new Error("修改网关地址时请重新填写密钥，避免将旧密钥发送到新地址");
      const next:StoredAi={baseUrl,model:body.model.trim(),apiKeyRef:body.clearApiKey?"":body.apiKey?.trim()?writeSecret(body.apiKey.trim()):current.apiKeyRef};
      setConfig(db,"ai",next);
      reply.header("Cache-Control", "no-store");
      return publicSettings(next);
    } catch (error) { return reply.code(400).send({ error: error instanceof TypeError ? "网关地址无效" : error instanceof Error ? error.message : "保存失败" }); }
  });
  app.post("/api/settings/ai/models", async (_request, reply) => {
    try {
      const result = await gateway(loadAiSettings(contexts.current().db), "/models") as { data?: Array<{ id?: string }> };
      if (!Array.isArray(result.data)) throw new Error("模型列表协议不兼容，请手动填写模型 ID");
      return { models: result.data.filter((item) => typeof item.id === "string").map((item) => item.id).sort() };
    } catch { return reply.code(502).send({ error: "获取模型列表失败，请检查网关连接、鉴权或手动填写模型 ID" }); }
  });
  app.post("/api/settings/ai/test", async (_request, reply) => {
    try { await completeWithAi(contexts.current().db,[{ role: "user", content: "Reply with OK only." }]); return { success: true }; }
    catch { return reply.code(502).send({ error: "连接测试失败，请检查已保存的 Base URL、模型、密钥与协议；请求超时上限为 60 秒" }); }
  });
}
