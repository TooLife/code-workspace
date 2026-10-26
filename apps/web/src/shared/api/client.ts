let sessionGeneration = 0;

export type AuthUser = { id: string; username: string };
export type AuthStatus = { hasAccount: boolean; user: AuthUser | null };

export async function authStatus(): Promise<AuthStatus> {
  const response = await fetch("/api/auth/status", { credentials: "same-origin" });
  if (!response.ok) throw new Error("无法读取登录状态");
  return response.json() as Promise<AuthStatus>;
}

export async function submitAuth(path: string, body: Record<string, string>): Promise<AuthUser> {
  const response = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({ error: response.statusText }));
  if (!response.ok) throw new Error(payload.error || "登录失败");
  sessionGeneration += 1;
  return payload as AuthUser;
}

export async function logout(): Promise<void> {
  await fetch("/api/auth/logout", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  sessionGeneration += 1;
}

type ApiTransport = (url: string, init?: RequestInit) => Promise<unknown>;
let transport: ApiTransport | undefined;
export function setApiTransport(next: ApiTransport | undefined) {
  transport = next;
}
export async function api<T>(url: string, init?: RequestInit): Promise<T> {
  return (transport ? transport(url, init) : centralApi<T>(url, init)) as Promise<T>;
}
export async function centralApi<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api${url}`, {
    ...init,
    credentials: "same-origin",
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  });
  if (response.status === 401) {
    const error = await response
      .clone()
      .json()
      .catch(() => ({}));
    if (error.code === "LOGIN_REQUIRED" && typeof window !== "undefined")
      window.dispatchEvent(new Event("cwm-login-required"));
  }
  if (!response.ok) {
    const body = await response.json().catch(() => ({ error: response.statusText }));
    throw Object.assign(new Error(body.error || `请求失败：${response.status}`), {
      code: body.code,
    });
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

export function formatTime(value: number | string): string {
  const date = new Date(value);
  return new Intl.DateTimeFormat("zh-CN", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}
