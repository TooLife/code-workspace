import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { normalizeRelPath } from "./repo-locator.ts";
import type {
  AbbreviatedRef,
  EvidenceRecord,
  EvidenceVerificationReport,
  SearchableRepo,
  UnverifiedRef,
} from "./types.ts";

/**
 * Deterministic ledger of repository files actually observed via read-only tools.
 * Used to verify coordinates cited in the final synthesis against real tool evidence.
 */
export class EvidenceLedger {
  private readonly records = new Map<string, EvidenceRecord[]>();
  private readonly repos = new Set<string>();

  record(entry: EvidenceRecord): void {
    const repo = entry.repo.trim();
    if (!repo || !entry.path.trim()) return;
    let relPath = "";
    try {
      relPath = normalizeRelPath(entry.path);
    } catch {
      return;
    }
    if (!relPath) return;
    const key = `${repo.toLowerCase()}::${relPath}`;
    const list = this.records.get(key) ?? [];
    list.push({ ...entry, repo, path: relPath });
    this.records.set(key, list);
    this.repos.add(repo);
  }

  merge(other: EvidenceLedger): void {
    for (const [key, list] of other.records.entries()) {
      const target = this.records.get(key) ?? [];
      target.push(...list);
      this.records.set(key, target);
    }
    for (const repo of other.repos) {
      this.repos.add(repo);
    }
  }

  hasFile(repoAlias: string, relPath: string): boolean {
    let normalized = "";
    try {
      normalized = normalizeRelPath(relPath);
    } catch {
      return false;
    }
    return this.records.has(`${repoAlias.toLowerCase()}::${normalized}`);
  }

  touchedRepos(): string[] {
    return [...this.repos].sort();
  }

  touchedFilesCount(): number {
    return this.records.size;
  }

  entries(): EvidenceRecord[] {
    const all: EvidenceRecord[] = [];
    for (const list of this.records.values()) {
      for (const item of list) all.push({ ...item });
    }
    return all.sort(
      (a, b) =>
        a.repo.localeCompare(b.repo) ||
        a.path.localeCompare(b.path) ||
        (a.lineStart ?? 0) - (b.lineStart ?? 0),
    );
  }

  private resolveAbbreviatedFile(repoAlias: string, abbreviatedPath: string): string | null {
    const cleaned = abbreviatedPath
      .replace(/\\/g, "/")
      .replace(/^\.\/+/, "")
      .replace(/^\/+/, "")
      .replace(/…/g, "...");
    const parts = cleaned
      .split(/\.\.\.+/)
      .map((seg) => seg.replace(/^\/+|\/+$/g, ""))
      .filter(Boolean);
    if (!parts.length) return null;
    const prefix = `${repoAlias.toLowerCase()}::`;
    const candidates: string[] = [];
    for (const key of this.records.keys()) {
      if (!key.startsWith(prefix)) continue;
      const recordedPath = key.slice(prefix.length);
      let cursor = 0;
      let matched = true;
      for (let i = 0; i < parts.length; i += 1) {
        const seg = parts[i]!;
        if (i === parts.length - 1) {
          if (!recordedPath.endsWith(seg) || recordedPath.length - seg.length < cursor) {
            matched = false;
            break;
          }
        } else {
          const found = recordedPath.indexOf(seg, cursor);
          if (found < 0) {
            matched = false;
            break;
          }
          cursor = found + seg.length;
        }
      }
      if (matched) candidates.push(recordedPath);
    }
    return candidates.length === 1 ? candidates[0]! : null;
  }

  /**
   * Scans markdown backtick coordinates like `repo-alias:src/Foo.java:L10-L40`
   * and verifies each citation against recorded tool evidence.
   */
  verifyMarkdownCitations(
    markdown: string,
    readyRepos: SearchableRepo[],
  ): EvidenceVerificationReport {
    const repoByLower = new Map(readyRepos.map((repo) => [repo.alias.toLowerCase(), repo]));
    const pattern =
      /`([A-Za-z0-9][A-Za-z0-9._-]{0,80}):([A-Za-z0-9._/@… -]+\/[A-Za-z0-9._ -]+?)(?::L?(\d+)(?:-L?(\d+))?)?`/g;

    const seen = new Set<string>();
    const abbreviatedRefs: AbbreviatedRef[] = [];
    const unverifiedRefs: UnverifiedRef[] = [];
    let totalRefsChecked = 0;
    let verifiedCount = 0;

    const plannedNewSuffix = /^\s*[（(]\s*(?:预计新增|拟新增|新增文件|新建|planned|new)\s*[)）]/i;

    for (const match of markdown.matchAll(pattern)) {
      const raw = match[0];
      const repoName = (match[1] || "").trim();
      const rawPath = (match[2] || "").trim();
      const lowerRepo = repoName.toLowerCase();
      // Ignore URL schemes like http:// or https:// or non-repo prefixes
      if (lowerRepo === "http" || lowerRepo === "https" || lowerRepo === "file") continue;
      if (!repoByLower.has(lowerRepo)) continue;
      // Planned new files explicitly tagged as (预计新增) are not existing source citations
      const after = markdown.slice(
        (match.index ?? 0) + raw.length,
        (match.index ?? 0) + raw.length + 24,
      );
      if (!match[3] && plannedNewSuffix.test(after)) continue;

      const dedupeKey = `${lowerRepo}:${rawPath}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      totalRefsChecked += 1;

      const repo = repoByLower.get(lowerRepo)!;
      if (rawPath.includes("...") || rawPath.includes("…")) {
        const resolved = this.resolveAbbreviatedFile(repo.alias, rawPath);
        if (resolved) {
          abbreviatedRefs.push({
            raw,
            repo: repo.alias,
            abbreviatedPath: rawPath,
            resolvedPath: resolved,
          });
        } else {
          unverifiedRefs.push({
            raw,
            repo: repo.alias,
            path: rawPath,
            reason: "路径含省略号且未匹配到本轮实读文件",
          });
        }
        continue;
      }

      if (this.hasFile(repo.alias, rawPath)) {
        verifiedCount += 1;
        continue;
      }

      let normalized = "";
      try {
        normalized = normalizeRelPath(rawPath);
      } catch {
        unverifiedRefs.push({ raw, repo: repo.alias, path: rawPath, reason: "路径格式不合法" });
        continue;
      }
      const abs = path.resolve(repo.rootPath, normalized);
      let exists = fs.existsSync(abs) && fs.statSync(abs).isFile();
      if (!exists && repo.isGitRepo && repo.defaultRef) {
        const probe = spawnSync(
          "git",
          ["-C", repo.rootPath, "cat-file", "-e", `${repo.defaultRef}:${normalized}`],
          {
            stdio: "ignore",
            timeout: 3_000,
          },
        );
        exists = probe.status === 0;
      }
      unverifiedRefs.push({
        raw,
        repo: repo.alias,
        path: normalized,
        reason: exists ? "本次检索未实际读取或命中该文件" : "本机仓库中不存在该文件",
      });
    }

    return {
      totalRefsChecked,
      verifiedCount,
      abbreviatedRefs,
      unverifiedRefs,
      touchedRepos: this.touchedRepos(),
      touchedFilesCount: this.touchedFilesCount(),
    };
  }
}
