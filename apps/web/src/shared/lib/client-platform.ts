export type PathOs = "windows" | "posix" | "";

export function pathOs(value: string): PathOs {
  if (!value) return "";
  if (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\")) return "windows";
  if (value.startsWith("/") && !value.startsWith("//")) return "posix";
  return "";
}

export function browserOs(
  platform = typeof navigator === "undefined"
    ? ""
    : navigator.platform || navigator.userAgent || "",
): PathOs {
  return /win/i.test(platform) ? "windows" : "posix";
}

export function hostOs(platform: string): PathOs {
  if (platform === "win32") return "windows";
  if (platform === "darwin" || platform === "linux") return "posix";
  return "";
}

export function toolsForBrowser<T extends Record<string, string>>(
  tools: T,
  hostPlatform: string,
  browser = browserOs(),
): T {
  const host = hostOs(hostPlatform);
  if (host && host === browser) return { ...tools };
  const next: Record<string, string> = { ...tools };
  for (const name of Object.keys(next)) {
    const os = pathOs(next[name] || "");
    if (os && os !== browser) next[name] = "";
  }
  return next as T;
}

function insideRoot(root: string, target: string): boolean {
  const os = pathOs(root);
  if (!os || os !== pathOs(target)) return false;
  const normalize = (value: string) => {
    const trimmed = value.replace(/[\\/]+$/, "").replace(/\\/g, "/");
    return os === "windows" ? trimmed.toLowerCase() : trimmed;
  };
  const base = normalize(root);
  const file = normalize(target);
  return file === base || file.startsWith(base + "/");
}

export function clientWorkspace<
  T extends { kind?: string; filePath?: string; storedPath?: string },
>(
  workspace: T,
  parentFolder: string,
): T & { hostKind?: string; kind: "local" | "virtual"; filePath: string } {
  const stored = workspace.filePath || workspace.storedPath || "";
  const loaded =
    Boolean(parentFolder) &&
    Boolean(stored) &&
    !stored.startsWith("virtual:") &&
    insideRoot(parentFolder, stored);
  return {
    ...workspace,
    hostKind: workspace.kind,
    kind: loaded ? "local" : "virtual",
    filePath: loaded ? stored : "",
  };
}
