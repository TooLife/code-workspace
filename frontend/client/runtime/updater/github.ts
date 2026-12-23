import { isValidReleaseTag, normalizeVersionString } from "./semver.ts";
import type { GitHubReleaseFetchResult, GitHubReleaseInfo } from "./types.ts";

export const DEFAULT_UPDATE_REPO = "TooLife/code-workspace";

const VALID_REPO_SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function resolveUpdateRepo(env: NodeJS.ProcessEnv = process.env): string {
  const candidate = (env.CWM_UPDATE_REPO || "").trim();
  if (candidate && VALID_REPO_SLUG.test(candidate)) {
    return candidate;
  }
  return DEFAULT_UPDATE_REPO;
}

type GitHubReleaseApiPayload = {
  tag_name?: string;
  name?: string;
  body?: string;
  html_url?: string;
  published_at?: string;
  target_commitish?: string;
  draft?: boolean;
  prerelease?: boolean;
  message?: string;
};

function decodeXmlEntities(input: string): string {
  return input
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

function stripHtmlToPlainMarkdown(html: string): string {
  return decodeXmlEntities(html)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<\/li>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<h[1-6][^>]*>/gi, "### ")
    .replace(/<\/h[1-6]>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function parseReleaseFromAtomXml(
  xml: string,
  targetTag: string,
  repo: string,
): Partial<GitHubReleaseInfo> {
  const entryRe = /<entry>([\s\S]*?)<\/entry>/gi;
  let match: RegExpExecArray | null;
  while ((match = entryRe.exec(xml)) !== null) {
    const block = match[1];
    const hrefMatch = /<link[^>]+href="([^"]+)"/i.exec(block);
    const href = hrefMatch?.[1] || "";
    const decodedHref = decodeURIComponent(href);
    if (!decodedHref.endsWith(`/releases/tag/${targetTag}`)) continue;
    const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(block);
    const updatedMatch = /<updated>([\s\S]*?)<\/updated>/i.exec(block);
    const contentMatch = /<content[^>]*>([\s\S]*?)<\/content>/i.exec(block);
    return {
      name: titleMatch ? decodeXmlEntities(titleMatch[1]).trim() : targetTag,
      publishedAt: updatedMatch ? updatedMatch[1].trim() : "",
      body: contentMatch ? stripHtmlToPlainMarkdown(contentMatch[1]) : "",
      htmlUrl: href || `https://github.com/${repo}/releases/tag/${encodeURIComponent(targetTag)}`,
    };
  }
  return {};
}

async function fetchLatestReleaseViaWebFallback(options: {
  repo: string;
  fetchImpl: typeof fetch;
  signal: AbortSignal;
  webBaseUrl: string;
}): Promise<GitHubReleaseFetchResult | null> {
  const { repo, fetchImpl, signal, webBaseUrl } = options;
  const latestUrl = `${webBaseUrl}/${repo}/releases/latest`;
  try {
    const headRes = await fetchImpl(latestUrl, {
      method: "GET",
      redirect: "manual",
      headers: { "User-Agent": "code-workspace-manager-updater" },
      signal,
    });
    const location = headRes.headers.get("location") || headRes.url || "";
    if (!location) return null;
    if (/\/releases\/?$/.test(location)) {
      return { status: "no_releases", etag: "" };
    }
    const tagMatch = /\/releases\/tag\/([^/?#]+)/.exec(location);
    if (!tagMatch) return null;
    const tagName = decodeURIComponent(tagMatch[1]).trim();
    if (!isValidReleaseTag(tagName)) return null;

    let meta: Partial<GitHubReleaseInfo> = {};
    try {
      const atomRes = await fetchImpl(`${webBaseUrl}/${repo}/releases.atom`, {
        method: "GET",
        headers: { "User-Agent": "code-workspace-manager-updater" },
        signal,
      });
      if (atomRes.ok) {
        const xml = await atomRes.text();
        meta = parseReleaseFromAtomXml(xml, tagName, repo);
      }
    } catch {
      // atom notes are optional; tag redirect alone is authoritative
    }

    return {
      status: "ok",
      etag: "",
      release: {
        tagName,
        version: normalizeVersionString(tagName),
        name: meta.name || tagName,
        body: meta.body || "",
        htmlUrl:
          meta.htmlUrl || `${webBaseUrl}/${repo}/releases/tag/${encodeURIComponent(tagName)}`,
        publishedAt: meta.publishedAt || "",
        targetCommitish: "",
      },
    };
  } catch {
    return null;
  }
}

export async function fetchLatestGitHubRelease(options: {
  repo?: string;
  etag?: string;
  token?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  apiBaseUrl?: string;
  webBaseUrl?: string;
  disableWebFallback?: boolean;
}): Promise<GitHubReleaseFetchResult> {
  const repo = options.repo || DEFAULT_UPDATE_REPO;
  const fetchImpl = options.fetchImpl ?? fetch;
  const apiBase = (options.apiBaseUrl || "https://api.github.com").replace(/\/+$/, "");
  const webBase = (options.webBaseUrl || "https://github.com").replace(/\/+$/, "");
  const url = `${apiBase}/repos/${repo}/releases/latest`;
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "code-workspace-manager-updater",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (options.etag) {
    headers["If-None-Match"] = options.etag;
  }
  const token = (options.token ?? process.env.CWM_GITHUB_TOKEN ?? "").trim();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 10_000);
  timer.unref?.();

  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    const nextEtag = response.headers.get("etag") || options.etag || "";
    if (response.status === 304) {
      return { status: "not_modified", etag: nextEtag };
    }
    if (response.status === 404) {
      return { status: "no_releases", etag: nextEtag };
    }
    if (response.status === 403 || response.status === 429) {
      const remaining = response.headers.get("x-ratelimit-remaining");
      const resetEpoch = Number(response.headers.get("x-ratelimit-reset") || "0");
      const resetAt =
        Number.isFinite(resetEpoch) && resetEpoch > 0
          ? new Date(resetEpoch * 1000).toISOString()
          : undefined;
      const isLimit = response.status === 429 || remaining === "0";
      if (isLimit && !options.disableWebFallback) {
        const fallback = await fetchLatestReleaseViaWebFallback({
          repo,
          fetchImpl,
          signal: controller.signal,
          webBaseUrl: webBase,
        });
        if (fallback) return fallback;
      }
      return {
        status: "error",
        rateLimited: isLimit,
        ...(resetAt ? { resetAt } : {}),
        message: isLimit
          ? `GitHub API 访问频次已达上限，请稍后重试${resetAt ? `（重置时间 ${resetAt}）` : ""}，或设置 CWM_GITHUB_TOKEN 提升额度`
          : `GitHub API 拒绝访问（HTTP ${response.status}）`,
      };
    }
    if (!response.ok) {
      let detail = "";
      try {
        const body = (await response.json()) as GitHubReleaseApiPayload;
        detail = body.message ? `：${body.message}` : "";
      } catch {
        // ignore non-json error body
      }
      return {
        status: "error",
        message: `检查 GitHub Release 失败（HTTP ${response.status}${detail}）`,
      };
    }

    const payload = (await response.json()) as GitHubReleaseApiPayload;
    if (payload.draft || payload.prerelease) {
      return { status: "no_releases", etag: nextEtag };
    }
    const tagName = String(payload.tag_name || "").trim();
    if (!isValidReleaseTag(tagName)) {
      return {
        status: "error",
        message: `GitHub 最新 Release 标签格式不受支持：${tagName || "(空)"}`,
      };
    }
    return {
      status: "ok",
      etag: nextEtag,
      release: {
        tagName,
        version: normalizeVersionString(tagName),
        name: String(payload.name || tagName).trim(),
        body: String(payload.body || "").trim(),
        htmlUrl:
          String(payload.html_url || "").trim() ||
          `${webBase}/${repo}/releases/tag/${encodeURIComponent(tagName)}`,
        publishedAt: String(payload.published_at || "").trim(),
        targetCommitish: String(payload.target_commitish || "").trim(),
      },
    };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      return { status: "error", message: "连接 GitHub 检查更新超时（10 秒）" };
    }
    return {
      status: "error",
      message: `检查 GitHub 更新失败：${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}
