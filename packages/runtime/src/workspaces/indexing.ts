import type { RepositoryMode, WorkspaceRecord } from "@code-workspace/contracts";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function stableId(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 20);
}

export function scanWorkspaces(parent: string): WorkspaceRecord[] {
  if (!fs.existsSync(parent)) return [];
  const records: WorkspaceRecord[] = [];
  for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
    if (
      !entry.isDirectory() ||
      (!entry.name.startsWith("cw-") && !entry.name.startsWith("requirements-"))
    )
      continue;
    const expected = path.join(parent, entry.name, `${entry.name}.code-workspace`);
    const fallback = fs
      .readdirSync(path.join(parent, entry.name))
      .find((name) => name.endsWith(".code-workspace"));
    const filePath = fs.existsSync(expected)
      ? expected
      : fallback
        ? path.join(parent, entry.name, fallback)
        : "";
    if (!filePath) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      const settings = parsed.settings ?? {};
      const metadata = Array.isArray(settings["codeWorkspace.repos"])
        ? settings["codeWorkspace.repos"]
        : [];
      const folders = Array.isArray(parsed.folders) ? parsed.folders : [];
      const folderByAlias = new Map(
        folders.map((folder: { name?: string; path?: string }) => [
          folder.name ?? "",
          folder.path ?? "",
        ]),
      );
      const repositories = metadata.map((repo: Record<string, unknown>) => {
        const alias = String(repo.alias ?? "");
        const declaredPath = String(folderByAlias.get(alias) ?? "");
        const folderPath =
          declaredPath && !path.isAbsolute(declaredPath)
            ? path.resolve(path.dirname(filePath), declaredPath)
            : declaredPath;
        return {
          alias,
          branch: String(repo.branch ?? ""),
          fromBranch: String(repo.from_branch ?? ""),
          fromMode: (repo.from_mode === "checkout" ? "checkout" : "worktree") as RepositoryMode,
          folderPath,
          pathExists: Boolean(folderPath && fs.existsSync(folderPath)),
        };
      });
      const prefix = entry.name.startsWith("cw-") ? "cw-" : "requirements-";
      records.push({
        id: stableId(path.resolve(filePath)),
        slug: String(settings["codeWorkspace.name"] || entry.name.slice(prefix.length)),
        filePath,
        description: String(settings["codeWorkspace.description"] ?? ""),
        mtimeMs: fs.statSync(filePath).mtimeMs,
        requirementId: null,
        repositories,
      });
    } catch {
      // An invalid external workspace is ignored and can be surfaced by diagnostics later.
    }
  }
  return records.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export function parseWorkspaceFile(filePath: string): WorkspaceRecord | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const settings = parsed.settings ?? {};
    const folders = Array.isArray(parsed.folders) ? parsed.folders : [];
    const metadata = Array.isArray(settings["codeWorkspace.repos"])
      ? settings["codeWorkspace.repos"]
      : [];
    const metadataByAlias = new Map(
      metadata.map((repo: Record<string, unknown>) => [String(repo.alias ?? ""), repo]),
    );
    const repositories = folders.map((folder: Record<string, unknown>) => {
      const declaredPath = String(folder.path ?? "");
      const folderPath = path.isAbsolute(declaredPath)
        ? declaredPath
        : path.resolve(path.dirname(filePath), declaredPath);
      const alias = String(folder.name || path.basename(folderPath));
      const repo = metadataByAlias.get(alias) ?? {};
      return {
        alias,
        branch: String(repo.branch ?? ""),
        fromBranch: String(repo.from_branch ?? ""),
        fromMode: (repo.from_mode === "checkout" ? "checkout" : "worktree") as RepositoryMode,
        folderPath,
        pathExists: fs.existsSync(folderPath),
      };
    });
    let slug = path.basename(filePath, ".code-workspace");
    if (slug.startsWith("cw-")) slug = slug.slice(3);
    if (slug.startsWith("requirements-")) slug = slug.slice(13);
    return {
      id: stableId(path.resolve(filePath)),
      slug: String(settings["codeWorkspace.name"] || slug),
      filePath: path.resolve(filePath),
      description: String(settings["codeWorkspace.description"] ?? ""),
      mtimeMs: fs.statSync(filePath).mtimeMs,
      requirementId: null,
      repositories,
    };
  } catch {
    return null;
  }
}

export function scanWorkspacePaths(sources: string[], maxDepth = 3): WorkspaceRecord[] {
  const files = new Set<string>();
  const walk = (directory: string, depth: number) => {
    if (depth < 0) return;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === ".workbench" || entry.name === "node_modules")
        continue;
      const target = path.join(directory, entry.name);
      if (entry.isFile() && entry.name.endsWith(".code-workspace")) files.add(path.resolve(target));
      if (entry.isDirectory()) walk(target, depth - 1);
    }
  };
  for (const source of sources) {
    const resolved = path.resolve(source);
    if (!fs.existsSync(resolved)) continue;
    const stat = fs.statSync(resolved);
    if (stat.isFile() && resolved.endsWith(".code-workspace")) files.add(resolved);
    if (stat.isDirectory()) walk(resolved, maxDepth);
  }
  return [...files]
    .map(parseWorkspaceFile)
    .filter((record): record is WorkspaceRecord => Boolean(record))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
}
