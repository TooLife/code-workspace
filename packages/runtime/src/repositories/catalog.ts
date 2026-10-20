import type { RepositoryMode } from "@code-workspace/contracts";
import fs from "node:fs";
import path from "node:path";

export interface CatalogRepository {
  alias: string;
  path: string;
  subpath: string;
  lastFormBranch: string;
  lastFromMode: RepositoryMode;
}

export interface Catalog {
  parent: string;
  base: string;
  repos: CatalogRepository[];
}

export function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return trimmed;
}

export function loadCatalog(
  parent: string,
  defaultBase = "origin/main",
  catalogPath = path.join(parent, "repos.yaml"),
): Catalog {
  if (!fs.existsSync(catalogPath)) return { parent, base: defaultBase, repos: [] };

  const lines = fs.readFileSync(catalogPath, "utf8").split(/\r?\n/);
  let catalogParent = parent;
  let base = defaultBase;
  let current: CatalogRepository | null = null;
  const repos: CatalogRepository[] = [];

  for (const rawLine of lines) {
    const line = rawLine.replace(/\s+#.*$/, "");
    if (!line.trim()) continue;
    const rootMatch = line.match(/^(parent|base):\s*(.*)$/);
    if (rootMatch) {
      if (rootMatch[1] === "parent") catalogParent = unquote(rootMatch[2]);
      if (rootMatch[1] === "base") base = unquote(rootMatch[2]);
      continue;
    }
    const repoMatch = line.match(/^\s{2}([^:#][^:]*):\s*$/);
    if (repoMatch) {
      current = {
        alias: unquote(repoMatch[1]),
        path: "",
        subpath: "",
        lastFormBranch: "",
        lastFromMode: "worktree",
      };
      repos.push(current);
      continue;
    }
    const fieldMatch = line.match(/^\s{4}([A-Za-z_]+):\s*(.*)$/);
    if (!current || !fieldMatch) continue;
    const value = unquote(fieldMatch[2]);
    if (fieldMatch[1] === "path") current.path = value;
    if (fieldMatch[1] === "subpath") current.subpath = value;
    if (fieldMatch[1] === "last_form_branch") current.lastFormBranch = value;
    if (fieldMatch[1] === "last_from_mode" && (value === "worktree" || value === "checkout")) {
      current.lastFromMode = value;
    }
  }

  return {
    parent: catalogParent || parent,
    base,
    repos: repos.filter((repo) => repo.alias && repo.path),
  };
}

export function yamlString(value: string): string {
  return JSON.stringify(value);
}

export function saveCatalog(
  catalog: Catalog,
  catalogPath = path.join(catalog.parent, "repos.yaml"),
): void {
  const lines = [
    `parent: ${yamlString(catalog.parent)}`,
    `base: ${yamlString(catalog.base)}`,
    "repos:",
  ];
  for (const repo of catalog.repos) {
    lines.push(`  ${repo.alias}:`);
    lines.push(`    path: ${yamlString(repo.path)}`);
    if (repo.subpath) lines.push(`    subpath: ${yamlString(repo.subpath)}`);
    if (repo.lastFormBranch) lines.push(`    last_form_branch: ${yamlString(repo.lastFormBranch)}`);
    lines.push(`    last_from_mode: ${repo.lastFromMode}`);
  }
  fs.mkdirSync(path.dirname(catalogPath), { recursive: true });
  fs.writeFileSync(catalogPath, `${lines.join("\n")}\n`);
}
