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
let autoPairTried = false;
let waiters: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
const listeners = new Set<() => void>();
const labels: Record<AssistantConnectionState, string> = {
  checking: "检测中",
  disconnected: "未连接",
  unpaired: "待连接",
  unconfigured: "待配置",
  connected: "已连接",
  incompatible: "需要更新",
};
export const assistantStatusLabel = (status: AssistantConnectionState) => labels[status];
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
/** The assistant auto-trusts origins it can reach on loopback, so pairing needs no user step there. */
function loopbackPage() {
  return ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);
}
export const assistantBrowser = () => ({ browserId, ...binding });
export const assistantAccount = () => account;
async function request<T>(url: string, init: RequestInit = {}) {
  const current = generation;
  const response = await fetch(`http://127.0.0.1:${ASSISTANT_PORT}/v1${url}`, {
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
  if (!binding) throw new Error("请先配对 Workspace 助手");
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
  autoPairTried = false;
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
  // A heartbeat with no binding is still worth one run: that is how a freshly installed assistant
  // gets paired on a loopback page. Afterwards `autoPairTried` keeps the heartbeat cheap.
  if (
    !interactive &&
    ((!binding && (autoPairTried || !loopbackPage())) ||
      permissionRetryRequired ||
      Date.now() < retryAfter)
  )
    return;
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
      // A freshly installed assistant already trusts this loopback page, so the first heartbeat
      // finishes pairing instead of waiting for a click. Attempted once per page load: a failure
      // leaves the manual button, and must not retry on every 10s heartbeat.
      if (!binding && !autoPairTried && loopbackPage()) {
        autoPairTried = true;
        await pairAssistant().catch(() => {});
      }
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
          "无法连接 Workspace 助手。请检查是否启动、工作台地址、端口及浏览器本地网络权限。" +
          ((error as AssistantError).code === "PAIRING_REQUIRED" ? " 请重新配对。" : ""),
      });
  }
}
/**
 * The assistant accepts this origin because setup put it on the allow-list, and it only
 * listens on loopback. So pairing is a single call: sign the grant with the center, exchange
 * it for a binding, and register the device. The terminal code path remains for scripted
 * installs only.
 */
export async function pairAssistant() {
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
  }>("/pairings", { method: "POST", body: JSON.stringify({ token }) });
  await centralApi("/devices", { method: "POST", body: JSON.stringify(paired) });
  if (current !== generation) throw new Error("账号已切换，请重新配对");
  binding = { deviceId, bindingId: paired.bindingId, secret: paired.secret };
  localStorage.setItem(storageKey(), JSON.stringify(binding));
  await checkAssistant();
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
