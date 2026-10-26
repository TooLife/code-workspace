import { ASSISTANT_PROTOCOL } from "@code-workspace/contracts";

export interface WorkbenchIdentity {
  id: string;
  publicKey: string;
}

/** A bare http(s) origin, which is the only shape `Origin` may take for a trusted workbench. */
export function trustedOrigin(value: string): string | null {
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
  return url.origin;
}

/**
 * Read a workbench's identity before trusting its origin.
 *
 * An origin header alone proves nothing — any page can send one. Fetching the workbench's own key
 * means a stored origin can only verify grants signed by a center that actually answered at that
 * address, which is the real gate: a page that is not a CWM center cannot produce one.
 */
export async function fetchWorkbenchIdentity(origin: string): Promise<WorkbenchIdentity> {
  const response = await fetch(origin + "/api/assistant/identity", {
    signal: AbortSignal.timeout(2000),
    redirect: "error",
  });
  if (!response.ok) throw new Error("工作台身份接口不可用");
  const identity = (await response.json()) as {
    id?: string;
    publicKey?: string;
    protocol?: number;
  };
  if (!identity.id || !identity.publicKey?.includes("PUBLIC KEY"))
    throw new Error("工作台身份无效");
  if (identity.protocol !== undefined && identity.protocol !== ASSISTANT_PROTOCOL)
    throw new Error("工作台协议版本不兼容");
  return { id: identity.id, publicKey: identity.publicKey };
}
