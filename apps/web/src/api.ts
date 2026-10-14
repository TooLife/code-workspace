let sharedMode = false;
let device = "";
export const isSharedMode = () => sharedMode;
export const selectedDevice = () => device;
export const setDevice = (value:string) => {device=value;};
let recovery: Promise<void> | undefined;
let sessionGeneration = 0;

function recoverSession(): Promise<void> {
  if (!recovery) {
    recovery = (async () => {
      const response = await fetch("/api/session", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-Workbench-Session": "recover" },
        body: "{}",
      });
      if (!response.ok) throw new Error("无法恢复本地连接，请确认工作台服务已启动后刷新页面");
      sessionGeneration += 1;
    })().finally(() => { recovery = undefined; });
  }
  return recovery;
}

export async function bootstrapSession(): Promise<void> {
  const health = await fetch("/api/health").then(response=>response.json());
  sharedMode = health.mode === "shared";
  if(sharedMode)return;
  const url = new URL(window.location.href);
  const token = url.searchParams.get("bootstrap");
  if (!token) return recoverSession();
  const response = await fetch("/api/bootstrap", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "same-origin",
    body: JSON.stringify({ token }),
  });
  if (response.ok) sessionGeneration += 1;
  else if (response.status === 401) await recoverSession();
  else throw new Error("无法连接本地工作台，请稍后刷新页面");
  url.searchParams.delete("bootstrap");
  history.replaceState(null, "", url.pathname + url.search + url.hash);
}

export async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const generation = sessionGeneration;
  const send = () => fetch(`/api${url}`, {
    ...init,
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...(sharedMode && device ? {"X-Cwm-Device":device} : {}), ...(init?.headers ?? {}) },
  });
  let response = await send();
  if (response.status === 401) {
    const error = await response.clone().json().catch(() => ({}));
    if(error.code === "LOGIN_REQUIRED") {window.dispatchEvent(new Event("cwm-login-required"));}
    if (!sharedMode && error.code === "UNAUTHORIZED") {
      // Auth is rejected before route execution, so replaying the request cannot duplicate a write.
      // A late 401 from a concurrent request reuses the session already recovered by its peer.
      if (generation === sessionGeneration) await recoverSession();
      if (init?.signal?.aborted) throw init.signal.reason;
      response = await send();
    }
  }
  if (!response.ok) {
    const body = await response.json().catch(() => ({ error: response.statusText }));
    throw new Error(body.error || `请求失败：${response.status}`);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

export function formatTime(value: number | string): string {
  const date = new Date(value);
  return new Intl.DateTimeFormat("zh-CN", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(date);
}
