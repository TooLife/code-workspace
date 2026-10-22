import type {
  AssistantConnectionState,
  AssistantError,
  DeviceIdentity,
} from "@code-workspace/contracts";
import { ASSISTANT_PORT, ASSISTANT_PROTOCOL } from "@code-workspace/contracts";
import { centralApi } from "../../shared/api/client.ts";

interface Binding {
  deviceId: string;
  bindingId: string;
  secret: string;
}
export interface Capabilities {
  ready: boolean;
  rootReady: boolean;
  gitReady: boolean;
  gitVersion: string;
  root: string;
  git: string;
  device: DeviceIdentity;
  tools: Record<string, string>;
  autostart: boolean;
}
interface Snapshot {
  status: AssistantConnectionState;
  open: boolean;
  error: string;
  capabilities?: Capabilities;
}
let snapshot: Snapshot = { status: "disconnected", open: false, error: "" };
let account = "",
  browserId = "",
  binding: Binding | undefined,
  deviceId = "",
  generation = 0;
let failures = 0;
let retryAfter = 0;
let permissionRetryRequired = false;
let waiters: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
const listeners = new Set<() => void>();
export const assistantSnapshot = () => snapshot;
export const subscribeAssistant = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};
function update(values: Partial<Snapshot>) {
  snapshot = { ...snapshot, ...values };
  listeners.forEach((fn) => fn());
}
const storageKey = () => "cwm.assistant." + account;
export const assistantBrowser = () => ({ browserId, ...binding });
export const assistantAccount = () => account;
export function assistantPort() {
  return Number(localStorage.getItem("cwm.assistant.port")) || ASSISTANT_PORT;
}
export function setAssistantPort(port: number) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("端口无效");
  localStorage.setItem("cwm.assistant.port", String(port));
  binding = undefined;
  deviceId = "";
  localStorage.removeItem(storageKey());
  update({ status: "disconnected" });
}
async function request<T>(url: string, init: RequestInit = {}) {
  const current = generation;
  const response = await fetch(`http://127.0.0.1:${assistantPort()}/v1${url}`, {
    ...init,
    headers: { ...(init.body ? { "Content-Type": "application/json" } : {}), ...init.headers },
    // Native dialogs complete when the user selects or cancels, not on the API deadline.
    signal:
      init.signal || (url === "/directories/select" ? undefined : AbortSignal.timeout(10_000)),
    credentials: "omit",
    ...({ targetAddressSpace: "loopback" } as RequestInit),
  });
  if (current !== generation) throw new Error("账号已切换，已停止恢复操作");
  if (response.status === 204) return undefined as T;
  const data = await response.json();
  if (!response.ok)
    throw Object.assign(new Error(data.error || "助手请求失败"), { code: data.code });
  return data as T;
}
export async function assistantAuthenticated<T>(url: string, init: RequestInit = {}) {
  if (!binding) throw new Error("请先配对 CWM 助手");
  const current = generation;
  const { token } = await centralApi<{ token: string }>("/assistant/grants", {
    method: "POST",
    body: JSON.stringify({ browserId, deviceId: binding.deviceId, bindingId: binding.bindingId }),
  });
  if (current !== generation || !binding) throw new Error("账号已切换");
  return request<T>(url, {
    ...init,
    headers: { ...init.headers, Authorization: "Bearer " + token, "X-CWM-Binding": binding.secret },
  });
}
export function initializeAssistant(userId: string) {
  generation++;
  waiters.forEach(({ reject }) => reject(new Error("账号已切换")));
  waiters = [];
  account = userId;
  browserId = localStorage.getItem("cwm.browser.id") || crypto.randomUUID();
  localStorage.setItem("cwm.browser.id", browserId);
  try {
    binding = JSON.parse(localStorage.getItem(storageKey()) || "null") || undefined;
  } catch {
    binding = undefined;
  }
  deviceId = "";
  update({
    status: "disconnected",
    capabilities: undefined,
    error: "",
    open: !localStorage.getItem(storageKey() + ".seen"),
  });
  failures = 0;
  retryAfter = 0;
  permissionRetryRequired = false;
  if (binding) void checkAssistant(false);
}
export function clearAssistant() {
  generation++;
  binding = undefined;
  deviceId = "";
  waiters.forEach(({ reject }) => reject(new Error("已退出登录")));
  waiters = [];
  update({ status: "disconnected", capabilities: undefined, open: false });
}
export function showAssistant() {
  update({ open: true });
}
export function closeAssistant() {
  localStorage.setItem(storageKey() + ".seen", "true");
  update({ open: false });
  waiters.forEach(({ reject }) =>
    reject(new Error("操作尚未完成，已保留 Workspace 登记或表单；连接助手后可继续")),
  );
  waiters = [];
}
export async function checkAssistant(interactive = true) {
  if (!interactive && (!binding || permissionRetryRequired || Date.now() < retryAfter)) return;
  if (interactive) permissionRetryRequired = false;
  const current = generation;
  try {
    if (interactive) update({ status: "checking", error: "" });
    const health = await request<{ protocol: number; deviceId: string }>("/health");
    if (health.protocol !== ASSISTANT_PROTOCOL) {
      update({ status: "incompatible" });
      return;
    }
    deviceId = health.deviceId;
    if (!binding || binding.deviceId !== deviceId) {
      update({ status: "unpaired", capabilities: undefined });
      return;
    }
    const capabilities = await assistantAuthenticated<Capabilities>("/capabilities");
    failures = 0;
    retryAfter = 0;
    update({ status: capabilities.ready ? "connected" : "unconfigured", capabilities, error: "" });
    if (capabilities.ready) {
      waiters.forEach(({ resolve }) => resolve());
      waiters = [];
    }
  } catch (error) {
    if (current !== generation) return;
    failures++;
    retryAfter = Date.now() + Math.min(60_000, 10_000 * 2 ** Math.max(0, failures - 3));
    // Browser network failures may be a denied local-network permission; only a user click retries these.
    permissionRetryRequired = error instanceof TypeError;
    if ((error as AssistantError).code === "PAIRING_REQUIRED") {
      binding = undefined;
      localStorage.removeItem(storageKey());
      update({ status: "unpaired", capabilities: undefined, error: "绑定已失效，请重新配对" });
      return;
    }
    if (interactive || failures >= 3 || permissionRetryRequired)
      update({
        status: "disconnected",
        error:
          "无法连接 CWM 助手。请检查是否启动、工作台地址、端口及浏览器本地网络权限。" +
          ((error as AssistantError).code === "PAIRING_REQUIRED" ? " 请重新配对。" : ""),
      });
  }
}
export async function pairAssistant(code: string) {
  const current = generation;
  if (!deviceId) throw new Error("请先检测连接");
  const { token } = await centralApi<{ token: string }>("/assistant/grants", {
    method: "POST",
    body: JSON.stringify({ browserId, deviceId }),
  });
  if (current !== generation) throw new Error("账号已切换，请重新配对");
  const paired = await request<{
    device: DeviceIdentity;
    bindingId: string;
    secret: string;
    receipt: string;
  }>("/pairings", { method: "POST", body: JSON.stringify({ token, code }) });
  await centralApi("/devices", { method: "POST", body: JSON.stringify(paired) });
  if (current !== generation) throw new Error("账号已切换，请重新配对");
  binding = { deviceId, bindingId: paired.bindingId, secret: paired.secret };
  localStorage.setItem(storageKey(), JSON.stringify(binding));
  await checkAssistant();
}
/**
 * Opens the assistant's own confirmation page in a new tab and waits for the user to decide
 * there. The page is a different origin, so a script running on the workbench cannot approve
 * on the user's behalf — the approval has to come from someone at the machine.
 */
export async function pairAssistantWithPrompt(): Promise<void> {
  const current = generation;
  if (!deviceId) throw new Error("请先检测连接");
  const grant = async () =>
    (
      await centralApi<{ token: string }>("/assistant/grants", {
        method: "POST",
        body: JSON.stringify({ browserId, deviceId }),
      })
    ).token;
  const { requestId, confirmUrl } = await request<{ requestId: string; confirmUrl: string }>(
    "/pairings/request",
    { method: "POST", body: JSON.stringify({ token: await grant() }) },
  );
  // Opened synchronously from the click handler's async chain; browsers may still block it,
  // and the link stays visible in the guide so the user can open it by hand.
  const tab = window.open(`http://127.0.0.1:${assistantPort()}${confirmUrl}`, "_blank");
  if (!tab) throw new Error("浏览器拦截了新标签页，请手动打开配对确认页");
  const deadline = Date.now() + 300_000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    if (current !== generation) throw new Error("账号已切换，请重新配对");
    const state = await request<{
      state: "pending" | "approved" | "denied";
      device?: DeviceIdentity;
      bindingId?: string;
      secret?: string;
      receipt?: string;
    }>(`/pairings/request/${requestId}`, {
      headers: { Authorization: "Bearer " + (await grant()) },
    }).catch((error) => {
      if ((error as AssistantError).code === "REQUEST_EXPIRED") throw error;
      return { state: "pending" as const };
    });
    if (state.state === "pending") continue;
    if (state.state === "denied") throw new Error("已在确认页拒绝配对");
    const paired = state as Required<typeof state>;
    await centralApi("/devices", {
      method: "POST",
      body: JSON.stringify({
        device: paired.device,
        bindingId: paired.bindingId,
        secret: paired.secret,
        receipt: paired.receipt,
      }),
    });
    if (current !== generation) throw new Error("账号已切换，请重新配对");
    binding = { deviceId, bindingId: paired.bindingId, secret: paired.secret };
    localStorage.setItem(storageKey(), JSON.stringify(binding));
    await checkAssistant();
    return;
  }
  throw new Error("配对确认超时，请重新发起");
}
export async function revokeAssistant() {
  if (binding)
    await centralApi(`/devices/${binding.deviceId}/bindings/${binding.bindingId}`, {
      method: "DELETE",
    });
  binding = undefined;
  localStorage.removeItem(storageKey());
  update({ status: "unpaired", capabilities: undefined });
}
export async function ensureLocalCapability() {
  // Local requests validate their own grants; heartbeat checks maintain connection state.
  // Rechecking here creates checking → connected → query refetch feedback loops.
  if (snapshot.status === "connected") return;
  const expectedDevice = binding?.deviceId;
  await checkAssistant();
  if (assistantSnapshot().status === "connected") {
    if (expectedDevice && expectedDevice !== binding?.deviceId)
      throw new Error("目标设备已变化，请重新确认本机操作");
    return;
  }
  showAssistant();
  await new Promise<void>((resolve, reject) => waiters.push({ resolve, reject }));
  if (expectedDevice && expectedDevice !== binding?.deviceId)
    throw new Error("目标设备已变化，请重新确认本机操作");
}
export async function localApi<T>(url: string, init?: RequestInit): Promise<T> {
  await ensureLocalCapability();
  try {
    return await assistantAuthenticated<T>(url, init);
  } catch (error) {
    update({
      error: (error as Error).message,
      ...(error instanceof TypeError || (error as AssistantError).code === "CENTER_UNAVAILABLE"
        ? { status: "disconnected" as const }
        : {}),
    });
    throw error;
  }
}
