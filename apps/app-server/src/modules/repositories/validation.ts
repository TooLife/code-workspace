import { normalizeCommitCompareBranch } from "../commits/service.ts";
export function validGitRef(value: string): boolean {
  return Boolean(normalizeCommitCompareBranch(value));
}

export function parseRemoteUrl(value: string) {
  if (!value) return true;
  if (/[\s\x00-\x1f\x7f]/.test(value)) return false;
  if (/^[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+:[^/].+/.test(value) && !value.includes("::")) return true;
  try {
    const url = new URL(value);
    return (
      ["https:", "ssh:"].includes(url.protocol) &&
      Boolean(url.hostname) &&
      url.pathname.length > 1 &&
      !url.password &&
      !url.search &&
      !url.hash &&
      (url.protocol === "ssh:" || !url.username)
    );
  } catch {
    return false;
  }
}
