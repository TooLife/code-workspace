import { runGit } from "../git/commands.ts";
import { gitExecution } from "../git/context.ts";
import type { SchemaMigrationPreviewItem, UpdateDiffSummary } from "./types.ts";

const ALEMBIC_VERSION_FILE_RE = /^backend\/alembic\/versions\/[^/]+\.py$/;
const MANIFEST_PATHS = new Set(["package.json", "frontend/package.json"]);
const UV_LOCK_PATHS = new Set(["backend/uv.lock", "backend/pyproject.toml"]);

function extractDependencyFingerprint(rawJson: string): string {
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    return JSON.stringify({
      dependencies: parsed.dependencies ?? {},
      devDependencies: parsed.devDependencies ?? {},
      optionalDependencies: parsed.optionalDependencies ?? {},
      peerDependencies: parsed.peerDependencies ?? {},
      overrides: parsed.overrides ?? {},
    });
  } catch {
    return rawJson;
  }
}

function extractLockfilePackagesFingerprint(rawJson: string): string {
  try {
    const parsed = JSON.parse(rawJson) as {
      lockfileVersion?: unknown;
      packages?: Record<string, Record<string, unknown>>;
    };
    const packages = parsed.packages ? { ...parsed.packages } : {};
    // 忽略根包与 workspace 包自身的纯 version 字段变动，仅在依赖集合变化时触发 npm ci
    for (const key of ["", "frontend"]) {
      if (packages[key] && typeof packages[key] === "object") {
        const clone = { ...packages[key] };
        delete clone.version;
        packages[key] = clone;
      }
    }
    return JSON.stringify({ lockfileVersion: parsed.lockfileVersion, packages });
  } catch {
    return rawJson;
  }
}

const DESTRUCTIVE_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
  { label: "drop_table（删除数据表）", pattern: /\bop\.drop_table\s*\(/ },
  { label: "drop_column（删除字段）", pattern: /\bop\.drop_column\s*\(/ },
  { label: "alter_column（修改列类型或约束）", pattern: /\bop\.alter_column\s*\(/ },
  { label: "rename_table（重命名数据表）", pattern: /\bop\.rename_table\s*\(/ },
  { label: "DROP TABLE / DROP COLUMN SQL", pattern: /\bDROP\s+(?:TABLE|COLUMN)\b/i },
  { label: "TRUNCATE TABLE SQL", pattern: /\bTRUNCATE\s+TABLE\b/i },
];

function extractUpgradeFunctionBody(content: string): string {
  const upgradeMatch = /def\s+upgrade\s*\([^)]*\)[^:]*:/m.exec(content);
  if (!upgradeMatch) return content;
  const start = upgradeMatch.index;
  const downgradeMatch = /\ndef\s+downgrade\s*\([^)]*\)[^:]*:/m.exec(content.slice(start));
  return downgradeMatch ? content.slice(start, start + downgradeMatch.index) : content.slice(start);
}

export function parseMigrationContent(file: string, content: string): SchemaMigrationPreviewItem {
  const revMatch = /revision(?:\s*:\s*str)?\s*=\s*["']([^"']+)["']/.exec(content);
  const revision =
    revMatch?.[1]?.trim() || file.replace(/^backend\/alembic\/versions\//, "").replace(/\.py$/, "");

  const docMatch = /^\s*(?:"""|''')([\s\S]*?)(?:"""|''')/.exec(content);
  const firstDocLine = docMatch?.[1]
    ?.split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  const summary = firstDocLine || file.split("/").pop() || file;

  // 只扫描 upgrade() 函数体，避免把 downgrade() 里的 op.drop_table 误报为升级高危操作
  const upgradeBody = extractUpgradeFunctionBody(content);
  const destructiveOps: string[] = [];
  for (const rule of DESTRUCTIVE_PATTERNS) {
    if (rule.pattern.test(upgradeBody)) {
      destructiveOps.push(rule.label);
    }
  }

  return {
    file,
    revision,
    summary,
    destructiveOps,
    riskLevel: destructiveOps.length > 0 ? "destructive" : "normal",
  };
}

async function execGit(repoRoot: string, args: string[], gitExe?: string): Promise<string> {
  if (gitExe) {
    return await new Promise<string>((resolve, reject) => {
      gitExecution.run({ executable: gitExe }, () => {
        runGit(repoRoot, args, { timeoutMs: 30_000 }).then(resolve, reject);
      });
    });
  }
  return await runGit(repoRoot, args, { timeoutMs: 30_000 });
}

export async function inspectTargetDiff(options: {
  repoRoot: string;
  targetTag: string;
  targetRef: string;
  gitExe?: string;
}): Promise<UpdateDiffSummary> {
  const targetCommit = (
    await execGit(options.repoRoot, ["rev-list", "-n", "1", options.targetRef], options.gitExe)
  ).trim();
  const rawDiff = await execGit(
    options.repoRoot,
    ["diff", "--name-status", "HEAD", targetCommit],
    options.gitExe,
  );
  const lines = rawDiff
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  let lockfileChanged = false;
  let backendChanged = false;
  let uvLockChanged = false;
  const changedManifests: string[] = [];
  let lockfileTouched = false;
  const migrationFiles: string[] = [];

  for (const line of lines) {
    const parts = line.split("\t");
    const status = parts[0] || "";
    const filePath = (parts[parts.length - 1] || "").replaceAll("\\", "/");
    if (!filePath) continue;
    if (filePath === "package-lock.json") lockfileTouched = true;
    if (MANIFEST_PATHS.has(filePath)) changedManifests.push(filePath);
    if (filePath.startsWith("backend/")) backendChanged = true;
    if (UV_LOCK_PATHS.has(filePath)) uvLockChanged = true;
    if (ALEMBIC_VERSION_FILE_RE.test(filePath) && !status.startsWith("D")) {
      migrationFiles.push(filePath);
    }
  }

  if (lockfileTouched) {
    try {
      const [beforeLock, afterLock] = await Promise.all([
        execGit(options.repoRoot, ["show", "HEAD:package-lock.json"], options.gitExe),
        execGit(options.repoRoot, ["show", `${targetCommit}:package-lock.json`], options.gitExe),
      ]);
      lockfileChanged =
        extractLockfilePackagesFingerprint(beforeLock) !==
        extractLockfilePackagesFingerprint(afterLock);
    } catch {
      lockfileChanged = true;
    }
  }
  if (!lockfileChanged && changedManifests.length > 0) {
    for (const manifest of changedManifests) {
      try {
        const [beforeManifest, afterManifest] = await Promise.all([
          execGit(options.repoRoot, ["show", `HEAD:${manifest}`], options.gitExe),
          execGit(options.repoRoot, ["show", `${targetCommit}:${manifest}`], options.gitExe),
        ]);
        if (
          extractDependencyFingerprint(beforeManifest) !==
          extractDependencyFingerprint(afterManifest)
        ) {
          lockfileChanged = true;
          break;
        }
      } catch {
        lockfileChanged = true;
        break;
      }
    }
  }

  const migrations: SchemaMigrationPreviewItem[] = [];
  for (const file of migrationFiles.sort()) {
    try {
      const content = await execGit(
        options.repoRoot,
        ["show", `${targetCommit}:${file}`],
        options.gitExe,
      );
      migrations.push(parseMigrationContent(file, content));
    } catch {
      migrations.push({
        file,
        revision: file.split("/").pop()?.replace(/\.py$/, "") || file,
        summary: file.split("/").pop() || file,
        destructiveOps: [],
        riskLevel: "normal",
      });
    }
  }

  return {
    targetTag: options.targetTag,
    targetCommit,
    changedFilesCount: lines.length,
    lockfileChanged,
    backendChanged,
    uvLockChanged,
    migrations,
    hasDestructiveMigration: migrations.some((item) => item.riskLevel === "destructive"),
  };
}
