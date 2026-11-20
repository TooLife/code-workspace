import type {
  AssistantConnectionState,
  AssistantError,
  DeviceIdentity,
} from "@code-workspace/contracts";
import { ASSISTANT_PORT, ASSISTANT_PROTOCOL } from "@code-workspace/contracts";
import { centralApi } from "../../shared/api/client.ts";
import { uuid } from "../../shared/lib/uuid.ts";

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
  /** Copies under the saved working directory; the page locks the directory field while non-zero. */
  mountedWorkspaces: number;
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
/** One probe at a time: the heartbeat, focus and a pending operation all ask for the same thing. */
let inFlight: Promise<void> | undefined;
/** Throttles automatic pairing; a rejection should not become a request loop. */
let autoPairAt = 0;
/** Set by an explicit revoke so the heartbeat does not undo the user's decision. */
let pairingSuppressed = false;
const PROBE_CONNECTED = 30_000;
const PROBE_UNCONFIGURED = 10_000;
const PROBE_UNPAIRED = 5_000;
const PROBE_INCOMPATIBLE = 10_000;
const PROBE_IDLE = 1_000;
const PROBE_CEILING = 3_000;
const AUTO_PAIR_INTERVAL = 30_000;

/**
 * How long the page waits before probing again. An unconnected page retries fast so a just-started
 * assistant is picked up immediately; a connected one only needs a slow liveness check.
 */
export function nextAssistantProbeDelay(): number {
  // Failures come first: a page still showing "connected" must not keep the slow cadence once a
  // probe has failed, or a dead assistant stays on screen for up to a minute.
  if (failures > 0) return Math.min(PROBE_CEILING, PROBE_IDLE * 2 ** Math.min(failures, 2));
  if (snapshot.status === "connected") return PROBE_CONNECTED;
  if (snapshot.status === "unconfigured") return PROBE_UNCONFIGURED;
  if (snapshot.status === "incompatible") return PROBE_INCOMPATIBLE;
  if (snapshot.status === "unpaired") return PROBE_UNPAIRED;
  return PROBE_IDLE;
}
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
export const assistantBrowser = () => ({ browserId, ...binding });
export const assistantAccount = () => account;
async function request<T>(url: string, init: RequestInit = {}) {
  const current = generation;
  const response = await fetch(`http://127.0.0.1:${ASSISTANT_PORT}/v1${url}`, {
    ...init,
    headers: { ...(init.body ? { "Content-Type": "application/json" } : {}), ...init.headers },
    // Native dialogs complete when the user selects or cancels, not on the API deadline.
    // 合入要等 fetch、merge 和 push，短于 Git 超时会让页面先断开、远端仍可能继续。
    signal:
      init.signal ||
      (url === "/directories/select"
        ? undefined
        : AbortSignal.timeout(/\/repositories\/\d+\/merge$/.test(url) ? 130_000 : 10_000)),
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
  browserId = localStorage.getItem("cwm.browser.id") || uuid();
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
  inFlight = undefined;
  autoPairAt = 0;
  pairingSuppressed = false;
  if (binding) void checkAssistant(false);
}
export function clearAssistant() {
  generation++;
  binding = undefined;
  deviceId = "";
  inFlight = undefined;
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
/**
 * Probe the assistant. Nothing here latches the heartbeat off: a page that was opened before the
 * assistant started must still connect once it does, without a click.
 */
export async function checkAssistant(interactive = true) {
  const current = generation;
  if (inFlight) {
    // A user click still surfaces the result of the probe already running.
    if (!interactive) return inFlight;
    await inFlight.catch(() => {});
    if (current !== generation) return;
  }
  const running = runProbe(interactive, current);
  inFlight = running;
  try {
    await running;
  } finally {
    if (inFlight === running) inFlight = undefined;
  }
}
async function runProbe(interactive: boolean, current: number) {
  try {
    if (interactive) update({ status: "checking", error: "" });
    const health = await request<{ protocol: number; deviceId: string }>("/health");
    if (current !== generation) return;
    // The assistant answered, so reachability is no longer the question; the cadence follows the
    // state this probe reaches instead of the failures before it.
    failures = 0;
    if (health.protocol !== ASSISTANT_PROTOCOL) {
      update({ status: "incompatible" });
      return;
    }
    deviceId = health.deviceId;
    if (!binding || binding.deviceId !== deviceId) {
      update({ status: "unpaired", capabilities: undefined });
      // The assistant decides whether to trust this page, not the page's own hostname, so the
      // heartbeat may finish pairing on its own. Throttled rather than one-shot: the assistant
      // answers /health before pairing is possible, and a refusal must not become a loop.
      if (
        !pairingSuppressed &&
        Date.now() - autoPairAt >= AUTO_PAIR_INTERVAL &&
        !(binding && binding.deviceId === deviceId)
      ) {
        autoPairAt = Date.now();
        await pairAssistant(false).catch(() => {});
      }
      // Pairing just succeeded: fall through and read capabilities in this same probe.
      if (!binding || binding.deviceId !== deviceId) return;
    }
    const capabilities = await assistantAuthenticated<Capabilities>("/capabilities");
    if (current !== generation) return;
    failures = 0;
    update({ status: capabilities.ready ? "connected" : "unconfigured", capabilities, error: "" });
    if (capabilities.ready) {
      waiters.forEach(({ resolve }) => resolve());
      waiters = [];
    }
  } catch (error) {
    if (current !== generation) return;
    failures++;
    if ((error as AssistantError).code === "PAIRING_REQUIRED") {
      binding = undefined;
      localStorage.removeItem(storageKey());
      update({ status: "unpaired", capabilities: undefined, error: "绑定已失效，请重新配对" });
      return;
    }
    if (interactive || failures >= 3)
      update({
        status: "disconnected",
        error: "无法连接 Workspace 助手。请检查是否启动、端口，以及浏览器的本地网络权限。",
      });
  }
}
/**
 * The assistant accepts this origin because setup put it on the allow-list, and it only
 * listens on loopback. So pairing is a single call: sign the grant with the center, exchange
 * it for a binding, and register the device. The terminal code path remains for scripted
 * installs only.
 */
export async function pairAssistant(recheck = true) {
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
  // An explicit pairing (button or script) overrides an earlier revoke.
  pairingSuppressed = false;
  localStorage.setItem(storageKey(), JSON.stringify(binding));
  // A probe that ran pairing itself continues in the same pass; calling back into checkAssistant
  // there would wait on the probe that is doing the waiting.
  if (recheck) await checkAssistant();
}
export async function revokeAssistant() {
  if (binding)
    await centralApi(`/devices/${binding.deviceId}/bindings/${binding.bindingId}`, {
      method: "DELETE",
    });
  binding = undefined;
  // The heartbeat must not silently pair again what the user just removed.
  pairingSuppressed = true;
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
