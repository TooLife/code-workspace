import path from "node:path";

export const WINDOWS_ABSOLUTE = /^[A-Za-z]:[\\/]/;

export function isForeignAbsolutePath(stored: string): boolean {
  if (!stored) return false;
  const windows = WINDOWS_ABSOLUTE.test(stored) || stored.startsWith("\\\\");
  const posix = stored.startsWith("/") && !stored.startsWith("//");
  return process.platform === "win32" ? posix : windows;
}

export function resolvePortablePath(stored: string): string {
  if (!stored || isForeignAbsolutePath(stored)) return stored;
  return path.resolve(stored);
}
