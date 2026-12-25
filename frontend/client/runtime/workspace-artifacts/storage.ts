/**
 * Workspace 容器目录 `.cwm/` 可选沉淀槽与安全路径白名单守卫。
 * 所有写入严格限定在 `cw-<slug>/.cwm/`（子仓库目录之外），绝不污染任何子仓库 `git status`。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { PlanArtifactSource, WorkspaceCwmManifest, WorkspaceCwmPinnedEntry } from "./types.ts";

export const CWM_SLOT_DIRNAME = ".cwm";
const MANIFEST_FILENAME = "manifest.json";

function normalizeComparable(target: string, platform: NodeJS.Platform = process.platform): string {
  const resolved = path.resolve(target);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

function realpathSafe(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

export function isStrictlyInsideDir(
  rootDir: string,
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!rootDir || !targetPath) return false;
  const root = normalizeComparable(realpathSafe(rootDir), platform);
  const target = normalizeComparable(realpathSafe(targetPath), platform);
  const rel = path.relative(root, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

export function isSameOrInsideDir(
  rootDir: string,
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!rootDir || !targetPath) return false;
  const root = normalizeComparable(realpathSafe(rootDir), platform);
  const target = normalizeComparable(realpathSafe(targetPath), platform);
  const rel = path.relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

export function safeSlugFilename(raw: string, fallback = "plan"): string {
  const cleaned = raw
    .normalize("NFKC")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 64);
  return cleaned || fallback;
}

export function cwmSlotDir(workspaceDir: string): string {
  return path.join(path.resolve(workspaceDir), CWM_SLOT_DIRNAME);
}

function assertSafeCwmTarget(
  workspaceDir: string,
  mountedRepoDirs: string[],
  relInsideCwm: string,
): string {
  const cleanRel = relInsideCwm.replaceAll("\\", "/").replace(/^\/+/, "");
  if (!cleanRel || cleanRel.split("/").includes("..") || cleanRel.includes("\0")) {
    throw new Error("无效的 .cwm 沉淀文件路径");
  }
  const absWorkspace = path.resolve(workspaceDir);
  if (!fs.existsSync(absWorkspace) || !fs.statSync(absWorkspace).isDirectory()) {
    throw new Error("Workspace 本机目录不存在");
  }
  const slotRoot = cwmSlotDir(absWorkspace);
  const target = path.resolve(slotRoot, cleanRel);
  const relToSlot = path.relative(slotRoot, target);
  if (
    !relToSlot ||
    relToSlot === ".." ||
    relToSlot.startsWith(".." + path.sep) ||
    path.isAbsolute(relToSlot)
  ) {
    throw new Error("写入目标越出 Workspace .cwm 沉淀目录");
  }

  for (const repoDir of mountedRepoDirs) {
    if (!repoDir) continue;
    if (isSameOrInsideDir(repoDir, target)) {
      throw new Error("禁止向业务 Git 仓库内写入 .cwm 沉淀文件");
    }
  }
  return target;
}

function atomicWriteUtf8(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${targetPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, content, "utf8");
    fs.renameSync(tmp, targetPath);
  } finally {
    if (fs.existsSync(tmp)) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore cleanup errors
      }
    }
  }
}

export function writeWorkspaceCwmFile(
  workspaceDir: string,
  mountedRepoDirs: string[],
  relInsideCwm: string,
  content: string,
): { absPath: string; relPath: string } {
  const absPath = assertSafeCwmTarget(workspaceDir, mountedRepoDirs, relInsideCwm);
  atomicWriteUtf8(absPath, content);
  const relPath = path.relative(path.resolve(workspaceDir), absPath).split(path.sep).join("/");
  return { absPath, relPath };
}

export function readWorkspaceCwmManifest(workspaceDir: string): WorkspaceCwmManifest {
  const manifestPath = path.join(cwmSlotDir(workspaceDir), MANIFEST_FILENAME);
  if (!fs.existsSync(manifestPath)) {
    return { version: 1, pinnedPlans: [], updatedAt: "" };
  }
  try {
    const parsed = JSON.parse(
      fs.readFileSync(manifestPath, "utf8"),
    ) as Partial<WorkspaceCwmManifest>;
    const pinnedPlans = Array.isArray(parsed.pinnedPlans)
      ? parsed.pinnedPlans.filter((item): item is WorkspaceCwmPinnedEntry =>
          Boolean(item && typeof item.id === "string" && typeof item.filename === "string"),
        )
      : [];
    return {
      version: 1,
      ...(typeof parsed.adoptedPlanId === "string" && parsed.adoptedPlanId
        ? { adoptedPlanId: parsed.adoptedPlanId }
        : {}),
      pinnedPlans,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
    };
  } catch {
    return { version: 1, pinnedPlans: [], updatedAt: "" };
  }
}

export function writeWorkspaceCwmManifest(
  workspaceDir: string,
  mountedRepoDirs: string[],
  manifest: WorkspaceCwmManifest,
): WorkspaceCwmManifest {
  const next: WorkspaceCwmManifest = {
    version: 1,
    ...(manifest.adoptedPlanId ? { adoptedPlanId: manifest.adoptedPlanId } : {}),
    pinnedPlans: manifest.pinnedPlans,
    updatedAt: new Date().toISOString(),
  };
  writeWorkspaceCwmFile(
    workspaceDir,
    mountedRepoDirs,
    MANIFEST_FILENAME,
    JSON.stringify(next, null, 2) + "\n",
  );
  return next;
}

export function pinPlanToWorkspaceCwm(options: {
  workspaceDir: string;
  mountedRepoDirs: string[];
  title: string;
  markdown: string;
  source: PlanArtifactSource;
  sourceRef?: string;
  adopt?: boolean;
}): {
  entry: WorkspaceCwmPinnedEntry;
  absPath: string;
  manifest: WorkspaceCwmManifest;
} {
  const slug = safeSlugFilename(options.title, "plan");
  const hash = crypto
    .createHash("sha256")
    .update(`${options.source}:${options.sourceRef || options.title}`)
    .digest("hex")
    .slice(0, 8);
  const id = `pinned:${slug}-${hash}`;
  const filename = `${slug}-${hash}.md`;
  const frontmatter = [
    "---",
    `title: ${JSON.stringify(options.title)}`,
    `source: ${options.source}`,
    ...(options.sourceRef ? [`source_ref: ${JSON.stringify(options.sourceRef)}`] : []),
    `pinned_at: ${new Date().toISOString()}`,
    "---",
    "",
  ].join("\n");
  const body = options.markdown.trimStart().startsWith("---\n")
    ? options.markdown
    : `${frontmatter}${options.markdown.trim()}\n`;
  const written = writeWorkspaceCwmFile(
    options.workspaceDir,
    options.mountedRepoDirs,
    `plans/${filename}`,
    body,
  );
  const current = readWorkspaceCwmManifest(options.workspaceDir);
  const entry: WorkspaceCwmPinnedEntry = {
    id,
    title: options.title,
    filename,
    relPath: written.relPath,
    source: options.source,
    ...(options.sourceRef ? { sourceRef: options.sourceRef } : {}),
    pinnedAt: new Date().toISOString(),
  };
  const deduped = [entry, ...current.pinnedPlans.filter((item) => item.id !== id)].slice(0, 40);
  const manifest = writeWorkspaceCwmManifest(options.workspaceDir, options.mountedRepoDirs, {
    ...current,
    ...(options.adopt !== false ? { adoptedPlanId: id } : {}),
    pinnedPlans: deduped,
  });
  return { entry, absPath: written.absPath, manifest };
}

/**
 * 严格白名单路径解析器：
 * 仅允许读取/打开位于以下白名单根内的真实文件（拦截路径穿越与外部符号链接）：
 * 1. 当前 Workspace 容器目录
 * 2. 当前 Workspace 已挂载仓库目录
 * 3. 已验证归属当前 Workspace 的外部 Agent 特定 artifact 文件路径
 */
export function resolveWhitelistedArtifactPath(
  candidatePath: string,
  allowedRoots: string[],
  allowedExactFiles: string[],
): string {
  if (!candidatePath || !path.isAbsolute(candidatePath)) {
    throw new Error("文件路径必须是绝对路径");
  }
  const resolved = path.resolve(candidatePath);
  if (!fs.existsSync(resolved)) {
    throw new Error("目标产出文件不存在");
  }
  const stat = fs.lstatSync(resolved);
  const realTarget = fs.realpathSync(resolved);
  if (stat.isSymbolicLink()) {
    const insideAllowed =
      allowedRoots.some((root) => Boolean(root) && isSameOrInsideDir(root, realTarget)) ||
      allowedExactFiles.some(
        (file) =>
          Boolean(file) &&
          normalizeComparable(realpathSafe(file)) === normalizeComparable(realTarget),
      );
    if (!insideAllowed) {
      throw new Error("符号链接指向允许范围之外，已拒绝访问");
    }
  }
  const allowedByRoot = allowedRoots.some(
    (root) => Boolean(root) && isSameOrInsideDir(root, realTarget),
  );
  const allowedByExact = allowedExactFiles.some(
    (file) =>
      Boolean(file) && normalizeComparable(realpathSafe(file)) === normalizeComparable(realTarget),
  );
  if (!allowedByRoot && !allowedByExact) {
    throw new Error("目标文件不在当前 Workspace 产出白名单范围内");
  }
  return realTarget;
}
