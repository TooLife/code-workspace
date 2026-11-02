import type { FastifyInstance } from "fastify";
import {
  completeChat,
  suggestPushPlan,
  type AiSettings,
  type PushPlanSource,
} from "../../../packages/runtime/src/ai/push-plan.ts";
import { StateStore } from "./state.ts";

export type StoredAi = { baseUrl: string; model: string; apiKey: string };

/** A gateway address is a destination for a bearer token, so refuse anything but a bare HTTPS URL. */
function validBaseUrl(value: string): string {
  const url = new URL(value.trim());
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
    throw new Error("Base URL 必须是不含凭证和查询参数的 HTTPS 地址");
  return url.toString().replace(/\/+$/, "");
}

export function aiSettings(store: StateStore): AiSettings {
  const saved = store.state.ai || { baseUrl: "", model: "", apiKey: "" };
  return { baseUrl: saved.baseUrl, model: saved.model, apiKey: saved.apiKey };
}

function publicSettings(store: StateStore) {
  const settings = aiSettings(store);
  return {
    baseUrl: settings.baseUrl,
    model: settings.model,
    hasApiKey: Boolean(settings.apiKey),
    configured: Boolean(settings.baseUrl && settings.model && settings.apiKey),
  };
}

export function registerAiRoutes(app: FastifyInstance, store: StateStore) {
  app.get("/v1/ai/settings", async () => publicSettings(store));
  app.patch("/v1/ai/settings", async (request) => {
    const body = (request.body ?? {}) as {
      baseUrl?: string;
      model?: string;
      apiKey?: string;
      clearApiKey?: boolean;
    };
    if (
      (body.baseUrl !== undefined && typeof body.baseUrl !== "string") ||
      (body.model !== undefined && typeof body.model !== "string") ||
      (body.apiKey !== undefined && typeof body.apiKey !== "string")
    )
      throw new Error("AI 配置格式无效");
    const current = aiSettings(store);
    const baseUrl = body.baseUrl === undefined ? current.baseUrl : validBaseUrl(body.baseUrl);
    // Moving the token to another host the user typed in must be an explicit decision, not a
    // side effect of editing the address.
    if (current.apiKey && baseUrl !== current.baseUrl && !body.apiKey?.trim() && !body.clearApiKey)
      throw new Error("修改网关地址时请重新填写密钥，避免把旧密钥发往新地址");
    store.state.ai = {
      baseUrl,
      model: body.model === undefined ? current.model : body.model.trim(),
      apiKey: body.clearApiKey ? "" : body.apiKey?.trim() ? body.apiKey.trim() : current.apiKey,
    };
    store.save();
    return publicSettings(store);
  });
  app.post("/v1/ai/test", async () => {
    try {
      await completeChat(
        aiSettings(store),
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
  app.post("/v1/ai/push-plan", async (request) => {
    const body = (request.body ?? {}) as Partial<PushPlanSource>;
    if (!Array.isArray(body.requirements) || !Array.isArray(body.repositories))
      throw new Error("推送计划输入无效");
    return suggestPushPlan(aiSettings(store), {
      projectName: String(body.projectName || ""),
      versionName: String(body.versionName || ""),
      versionType: String(body.versionType || ""),
      releaseDate: body.releaseDate || null,
      requirements: body.requirements.map((item) => ({
        key: String(item?.key || ""),
        title: String(item?.title || ""),
        contentMd: String(item?.contentMd || ""),
      })),
      repositories: body.repositories.map((item) => ({
        alias: String(item?.alias || ""),
        branches: (item?.branches || []).map(String),
      })),
    });
  });
}
