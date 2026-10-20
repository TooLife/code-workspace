import os from "node:os";

export function requestHostname(header: string): string {
  if (header.startsWith("[")) {
    const end = header.indexOf("]");
    return end > 1 ? header.slice(1, end) : header;
  }
  const separator = header.lastIndexOf(":");
  if (separator > 0 && /^\d+$/.test(header.slice(separator + 1))) return header.slice(0, separator);
  return header;
}

export function machineHosts(): Set<string> {
  const hosts = new Set(["localhost", "127.0.0.1", "::1"]);
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? [])
      hosts.add(entry.address.replace(/^::ffff:/, "").toLowerCase());
  }
  return hosts;
}

export function loopbackAddress(address: string): boolean {
  const ip = address.replace(/^::ffff:/, "").toLowerCase();
  return ip === "127.0.0.1" || ip === "::1" || ip === "localhost";
}

export function allowedPageHost(header: string | undefined, clientIp: string): boolean {
  const host = requestHostname(header ?? "").toLowerCase();
  if (!machineHosts().has(host)) return false;
  return loopbackAddress(clientIp) || !loopbackAddress(host);
}

export function requestUserId(request: { userId?: string }): string | undefined {
  return request.userId;
}
