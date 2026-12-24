import { AsyncLocalStorage } from "node:async_hooks";
import { isTeamModeEnabled, readState, stateDirectory, type ClientState } from "./state.ts";

export const MEMBER_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;

export type BackendRequestScope = {
  home: string;
  fallbackOrigin: string;
};

export const backendContext = new AsyncLocalStorage<BackendRequestScope>();

export function normalizeBackendOrigin(raw?: string): string {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("服务端地址格式无效，请填写完整的 http:// 或 https:// 地址");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("服务端地址仅支持 http:// 或 https:// 协议");
  }
  if (parsed.username || parsed.password) {
    throw new Error("请勿在服务端地址中携带用户名或密码");
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, "");
}

export function normalizeMemberSlugClient(raw?: string): string {
  const trimmed = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (!trimmed) return "";
  if (!MEMBER_SLUG_RE.test(trimmed)) {
    throw new Error("成员标识无效：仅允许小写字母、数字、点、下划线和连字符（1~32 字符）");
  }
  return trimmed;
}

export function resolveApiOrigin(state: ClientState, fallbackOrigin: string): string {
  if (!isTeamModeEnabled(state)) {
    return fallbackOrigin.replace(/\/+$/, "");
  }
  const configured = state.team?.apiOrigin?.trim();
  if (configured) {
    try {
      return normalizeBackendOrigin(configured);
    } catch {
      return fallbackOrigin.replace(/\/+$/, "");
    }
  }
  return fallbackOrigin.replace(/\/+$/, "");
}

export function buildBackendHeadersObject(
  state: ClientState,
  extra?: HeadersInit,
): Record<string, string> {
  const headers = buildBackendHeaders(state, extra);
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

export function buildBackendHeaders(state: ClientState, extra?: HeadersInit): Headers {
  const headers = new Headers(extra);
  const teamEnabled = isTeamModeEnabled(state);
  if (teamEnabled) {
    const member = state.team?.member?.trim();
    if (member) headers.set("X-CWM-Member", member);
    const teamToken = state.team?.teamToken?.trim();
    if (teamToken && !headers.has("Authorization")) {
      headers.set("Authorization", `Bearer ${teamToken}`);
    }
  }
  const deviceId = state.deviceId?.trim();
  if (deviceId) headers.set("X-CWM-Device-Id", deviceId);
  return headers;
}

export function resolveCurrentBackendTarget(
  fallbackOrigin: string,
  home?: string,
  stateOverride?: ClientState,
): { apiOrigin: string; state: ClientState } {
  const scope = backendContext.getStore();
  const effectiveHome = home || scope?.home || stateDirectory();
  const effectiveFallback = scope?.fallbackOrigin || fallbackOrigin;
  const state = stateOverride ?? readState(effectiveHome);
  return {
    apiOrigin: resolveApiOrigin(state, effectiveFallback),
    state,
  };
}

export async function backendFetch(
  home: string,
  fallbackOrigin: string,
  route: string,
  init?: RequestInit,
): Promise<Response> {
  const state = readState(home);
  const origin = resolveApiOrigin(state, fallbackOrigin);
  const headers = buildBackendHeaders(state, init?.headers);
  return fetch(new URL(route, origin + "/"), { ...init, headers });
}

/**
 * Drop-in backend fetch for client helpers that receive `apiOrigin` + `route`.
 * Automatically picks up active `backendContext` (live apiOrigin, member, deviceId, teamToken)
 * when running inside the Fastify client or background Agent/Skill workers.
 */
export async function clientBackendFetch(
  fallbackOrigin: string,
  route: string,
  init?: RequestInit,
  stateOverride?: ClientState,
): Promise<Response> {
  const scope = backendContext.getStore();
  if (!scope && !stateOverride) {
    return fetch(fallbackOrigin.replace(/\/+$/, "") + route, init);
  }
  const state = stateOverride ?? readState(scope!.home);
  const origin = resolveApiOrigin(state, scope?.fallbackOrigin || fallbackOrigin);
  const headers = buildBackendHeaders(state, init?.headers);
  return fetch(origin + route, { ...init, headers });
}
