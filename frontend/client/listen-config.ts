import os from "node:os";

export type ClientListenConfig = {
  host: string;
  port: number;
};

export function resolveClientListenConfig(
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv.slice(2),
): ClientListenConfig {
  const envHost = env.CWM_CLIENT_HOST?.trim();
  const lanFlag = argv.includes("--lan");
  const host = envHost || (lanFlag ? "0.0.0.0" : "127.0.0.1");

  const rawPort = env.CWM_CLIENT_PORT?.trim();
  const port = rawPort ? Number(rawPort) : 4317;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`无效的 CWM_CLIENT_PORT: ${rawPort}`);
  }

  return { host, port };
}

export function isWildcardHost(host: string): boolean {
  return host === "0.0.0.0" || host === "::" || host === "[::]";
}

export function formatMdnsHost(hostname: string): string | null {
  const trimmed = hostname.trim().replace(/\.+$/, "");
  if (!trimmed || trimmed.toLowerCase() === "localhost") return null;
  if (trimmed.toLowerCase().endsWith(".local")) return trimmed;
  const label = trimmed.split(".")[0]?.trim();
  return label ? `${label}.local` : null;
}

export function collectLanIpv4Addresses(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): string[] {
  const seen = new Set<string>();
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family !== "IPv4" || info.internal) continue;
      // 跳过无 DHCP 时的链路本地地址（APIPA），无法稳定代表当前局域网入口
      if (info.address.startsWith("169.254.")) continue;
      seen.add(info.address);
    }
  }
  return [...seen];
}

function formatUrlHost(host: string): string {
  if (host.includes(":") && !host.startsWith("[")) {
    return `[${host}]`;
  }
  return host;
}

export function formatListenBanner(options: {
  host: string;
  port: number;
  hostname?: string;
  lanIps?: string[];
}): string[] {
  const { host, port } = options;
  if (!isWildcardHost(host)) {
    return [`客户端已启动 http://${formatUrlHost(host)}:${port}`];
  }

  const lines = [`客户端已启动 http://127.0.0.1:${port}`];
  const mdnsHost = formatMdnsHost(options.hostname ?? os.hostname());
  if (mdnsHost) {
    lines.push(`局域网固定地址（mDNS）: http://${mdnsHost}:${port}`);
  }
  const lanIps = options.lanIps ?? collectLanIpv4Addresses();
  if (lanIps.length > 0) {
    lines.push(`局域网 IP: ${lanIps.map((ip) => `http://${ip}:${port}`).join(" / ")}`);
  }
  lines.push("提示: 当前已开放局域网访问且无登录鉴权，仅限可信局域网或热点临时使用。");
  return lines;
}
