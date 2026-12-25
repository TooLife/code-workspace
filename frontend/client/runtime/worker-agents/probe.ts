/**
 * 跨平台（macOS / Windows）Worker Agent 可执行文件探测工具。
 * 统一封装 PATH 扫描、常见安装位置与 `.exe` / `.cmd` 解析，避免各 Driver 重复写探测逻辑。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function isExecutableFile(target: string): boolean {
  if (!target) return false;
  try {
    const stat = fs.statSync(target);
    return stat.isFile();
  } catch {
    return false;
  }
}

export function resolveExecutable(
  candidates: Array<string | undefined | null>,
  platform: NodeJS.Platform = process.platform,
): string {
  const pathDirs = (process.env.PATH || "").split(platform === "win32" ? ";" : ":").filter(Boolean);
  const home = os.homedir();
  const extraDirs =
    platform === "win32"
      ? [
          path.join(process.env.APPDATA || "", "npm"),
          path.join(process.env.LOCALAPPDATA || "", "Programs"),
          path.join(home, ".local", "bin"),
        ].filter(Boolean)
      : [
          path.join(home, ".local", "bin"),
          "/opt/homebrew/bin",
          "/usr/local/bin",
          "/usr/bin",
          "/bin",
        ];
  const searchDirs = [...new Set([...pathDirs, ...extraDirs])];
  const winExts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];

  for (const raw of candidates) {
    const item = typeof raw === "string" ? raw.trim() : "";
    if (!item) continue;

    if (path.isAbsolute(item) || item.includes("/") || item.includes("\\")) {
      if (isExecutableFile(item)) return item;
      if (platform === "win32") {
        for (const ext of winExts) {
          if (ext && isExecutableFile(`${item}${ext}`)) return `${item}${ext}`;
        }
      }
      continue;
    }

    for (const dir of searchDirs) {
      for (const ext of winExts) {
        const full = path.join(
          dir,
          ext && !item.toLowerCase().endsWith(ext) ? `${item}${ext}` : item,
        );
        if (isExecutableFile(full)) return full;
      }
    }
  }
  return "";
}

export function pickPreferredTransport<T extends { kind: string; available: boolean }>(
  transports: T[],
  preferred?: string,
): T | null {
  if (preferred) {
    const hit = transports.find((t) => t.kind === preferred && t.available);
    if (hit) return hit;
  }
  return transports.find((t) => t.available) ?? null;
}

export function capabilitiesForTransport(kind: "acp" | "stream_json" | "desktop_handoff" | null) {
  if (kind === "acp") {
    return {
      streaming: true,
      nativePlanStream: true,
      interactivePermissions: true,
      mcpInjection: true,
      multiTurnPersistent: true,
    };
  }
  if (kind === "stream_json") {
    return {
      streaming: true,
      nativePlanStream: false,
      interactivePermissions: false,
      mcpInjection: false,
      multiTurnPersistent: false,
    };
  }
  return {
    streaming: false,
    nativePlanStream: false,
    interactivePermissions: false,
    mcpInjection: false,
    multiTurnPersistent: false,
  };
}
