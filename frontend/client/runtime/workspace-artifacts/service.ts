/**
 * Workspace 5 类统一产出物聚合服务（只读聚合为主 + `.cwm/` 沉淀槽）。
 * 统一收口：
 * 1. Plans & 设计方案（外部 6 大 Agent 原生 Plan/Todo + 托管 CLI plan 轮 + 编排汇报 + 需求前置分析 + .cwm 钉选 + 交接简报）
 * 2. 多仓统一 Git Diff（working_tree / vs_base 双视角 + 文件级 Agent 归因）
 * 3. New Files & 风险标签（复用脚本变更识别）
 * 4. 容器目录非 Git 产物与 Agent 媒体截图
 * 5. 验证命令证据与跨 Agent 血缘时间线
 */
import fs from "node:fs";
import path from "node:path";
import { listAgentSessionDigests, type AgentSessionDigest } from "../agent-sessions/digest.ts";
import type { AgentTool, SessionScope } from "../agent-sessions/types.ts";
import {
  collectWorkspaceGitSummary,
  isLikelyBinary,
  normalizeGitPath,
  readWorkspaceFileDiff,
  type GitDiffScope,
  type GitSummaryRepoTarget,
} from "../git/diff.ts";
import type { PublicOrchestrationBatch } from "../orchestration/types.ts";
import type { ManagedCliRunRecord } from "../tools/managed-cli.ts";
import { HANDOFF_BRIEF_FILENAME } from "../workspaces/handoff.ts";
import { reconcilePlanAgainstDiffs } from "./reconcile.ts";
import {
  CWM_SLOT_DIRNAME,
  isSameOrInsideDir,
  readWorkspaceCwmManifest,
  resolveWhitelistedArtifactPath,
} from "./storage.ts";
import type {
  ArtifactAttribution,
  ArtifactContentResponse,
  ArtifactTimelineItem,
  ContainerFileArtifact,
  ContainerFileKind,
  DiffFileArtifact,
  PlanArtifact,
  PlanArtifactSource,
  VerificationArtifact,
  WorkspaceArtifactRepoSummary,
  WorkspaceArtifactsSnapshot,
} from "./types.ts";

const TOOL_LABELS: Record<string, string> = {
  antigravity: "Antigravity",
  claude: "Claude Code",
  "claudecode-cli": "Claude Code CLI",
  cursor: "Cursor",
  "cursor-cli": "Cursor CLI",
  codex: "Codex",
  "codex-cli": "Codex CLI",
  grok: "Grok Build",
  "grok-cli": "Grok CLI",
  opencode: "OpenCode",
  "opencode-cli": "OpenCode CLI",
  predev: "需求前置分析",
  handoff: "交接简报",
  pinned: "已钉选方案",
  workspace_doc: "工作区文档",
  orchestration: "子 Agent 汇报",
  managed_cli: "托管 CLI",
};

const IGNORE_CONTAINER_DIRS = new Set([
  ".git",
  "node_modules",
  "target",
  "dist",
  "build",
  ".venv",
  "venv",
  "__pycache__",
  ".idea",
  ".vscode",
]);

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const CODE_EXTS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".java",
  ".go",
  ".rs",
  ".sql",
  ".sh",
  ".ps1",
  ".json",
  ".yaml",
  ".yml",
  ".xml",
  ".css",
  ".html",
]);
const MAX_READ_TEXT_BYTES = 256 * 1024;
const MAX_CONTAINER_FILES = 60;

export type CollectWorkspaceArtifactsInput = {
  workspaceId: string;
  workspaceDirectory: string;
  workspaceFile?: string;
  scope?: GitDiffScope;
  repoTargets: GitSummaryRepoTarget[];
  userHome: string;
  managedRuns?: ManagedCliRunRecord[];
  orchestrations?: PublicOrchestrationBatch[];
  requirementPredev?: {
    key?: string;
    title?: string;
    markdown?: string;
    updatedAt?: string | null;
  };
};

function toolLabel(key: string): string {
  return TOOL_LABELS[key] || key;
}

function classifyContainerFileKind(filename: string): ContainerFileKind {
  const ext = path.extname(filename).toLowerCase();
  if (ext === ".md" || ext === ".mdx") return "markdown";
  if (IMAGE_EXTS.has(ext)) return "image";
  if (CODE_EXTS.has(ext)) return "code";
  if (ext === ".txt" || ext === ".log" || ext === ".csv") return "text";
  return "binary";
}

function excerptMarkdown(raw: string, maxLen = 220): string {
  const cleaned = raw
    .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "")
    .replace(/^#+\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function readSmallUtf8(
  filePath: string,
  maxBytes = MAX_READ_TEXT_BYTES,
): {
  text: string;
  truncated: boolean;
  binary: boolean;
  sizeBytes: number;
} {
  const stat = fs.statSync(filePath);
  const sizeBytes = stat.size;
  const readSize = Math.min(sizeBytes, maxBytes);
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(readSize);
    const bytes = fs.readSync(fd, buf, 0, readSize, 0);
    const slice = buf.subarray(0, bytes);
    if (isLikelyBinary(slice)) {
      return { text: "", truncated: false, binary: true, sizeBytes };
    }
    return {
      text: slice.toString("utf8"),
      truncated: sizeBytes > maxBytes,
      binary: false,
      sizeBytes,
    };
  } finally {
    fs.closeSync(fd);
  }
}

function firstHeadingOrName(text: string, fallback: string): string {
  const stripped = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  const m = stripped.match(/^#\s+(.+)$/m);
  return m?.[1]?.trim().slice(0, 110) || fallback;
}

function scanContainerNonGitFiles(
  workspaceDirectory: string,
  mountedRepoDirs: string[],
): ContainerFileArtifact[] {
  if (!workspaceDirectory || !fs.existsSync(workspaceDirectory)) return [];
  const absWs = path.resolve(workspaceDirectory);
  const results: ContainerFileArtifact[] = [];

  const walk = (dir: string, depth: number, inCwm: boolean) => {
    if (depth < 0 || results.length >= MAX_CONTAINER_FILES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= MAX_CONTAINER_FILES) break;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;

      if (entry.isDirectory()) {
        if (IGNORE_CONTAINER_DIRS.has(entry.name)) continue;
        // Skip mounted Git repository directories so repo files are never double-counted here
        if (mountedRepoDirs.some((repoDir) => isSameOrInsideDir(repoDir, full))) continue;
        // Also skip any nested git worktrees that are not listed in mountedRepoDirs
        if (fs.existsSync(path.join(full, ".git"))) continue;
        const nextInCwm = inCwm || entry.name === CWM_SLOT_DIRNAME;
        walk(full, depth - 1, nextInCwm);
        continue;
      }

      if (!entry.isFile()) continue;
      if (entry.name === ".DS_Store" || entry.name === "Thumbs.db") continue;
      if (entry.name.endsWith(".code-workspace")) continue;
      if (inCwm && entry.name === "manifest.json") continue;

      try {
        const st = fs.statSync(full);
        const relPath = path.relative(absWs, full).split(path.sep).join("/");
        const kind = classifyContainerFileKind(entry.name);
        results.push({
          id: `container:${relPath}`,
          name: entry.name,
          relPath,
          absPath: path.resolve(full),
          kind,
          category: inCwm ? "cwm_slot" : "workspace_root",
          sizeBytes: st.size,
          updatedAt: new Date(st.mtimeMs).toISOString(),
          contentKey: `container:${encodeURIComponent(relPath)}`,
        });
      } catch {
        // skip vanished file
      }
    }
  };

  walk(absWs, 2, false);
  return results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function buildAttributionMap(
  workspaceDirectory: string,
  repoTargets: GitSummaryRepoTarget[],
  managedRuns: ManagedCliRunRecord[],
  digests: AgentSessionDigest[],
  orchestrations: PublicOrchestrationBatch[],
): Map<string, ArtifactAttribution> {
  const map = new Map<string, ArtifactAttribution>();
  const dispatchByRunId = new Map<string, { dispatchId: string; role: string; title: string }>();
  for (const batch of orchestrations) {
    for (const worker of batch.workers) {
      for (const runId of worker.cliRunIds) {
        dispatchByRunId.set(runId, {
          dispatchId: worker.dispatchId,
          role: worker.role,
          title: worker.title,
        });
      }
    }
  }

  const recordKey = (repoAlias: string, relPath: string, attr: ArtifactAttribution) => {
    const key = `${repoAlias.toLowerCase()}:${normalizeGitPath(relPath).toLowerCase()}`;
    if (!map.has(key)) map.set(key, attr);
  };

  // 1. Managed CLI runs (highest precision because acceptance report captures exact repo + file)
  const sortedRuns = [...managedRuns].sort((a, b) =>
    (b.finishedAt || b.startedAt).localeCompare(a.finishedAt || a.startedAt),
  );
  for (const run of sortedRuns) {
    if (!run.acceptance) continue;
    const workerMeta = dispatchByRunId.get(run.runId);
    for (const repo of run.acceptance.repos) {
      for (const file of repo.files) {
        recordKey(repo.alias, file.path, {
          tool: run.tool,
          label: workerMeta ? `${toolLabel(run.tool)} · ${workerMeta.role}` : toolLabel(run.tool),
          runId: run.runId,
          ...(workerMeta ? { dispatchId: workerMeta.dispatchId } : {}),
          ...(run.externalSessionId ? { sessionId: run.externalSessionId } : {}),
          action: file.status === "??" || file.status === "A" ? "created" : "edited",
        });
      }
    }
  }

  // 2. External Agent sessions (strictly writtenFiles / createdFiles, not read-only touches)
  for (const digest of digests) {
    const createdSet = new Set(
      (digest.createdFiles ?? []).map((f) => normalizeGitPath(f).toLowerCase()),
    );
    const writes = [...new Set([...(digest.createdFiles ?? []), ...(digest.writtenFiles ?? [])])];
    for (const rawFile of writes) {
      const norm = normalizeGitPath(rawFile);
      const isCreated = createdSet.has(norm.toLowerCase());
      const attr: ArtifactAttribution = {
        tool: digest.tool,
        label: toolLabel(digest.tool),
        sessionId: digest.id,
        action: isCreated ? "created" : "edited",
      };
      // Try matching against each mounted repo target
      for (const target of repoTargets) {
        const absFolder = path.resolve(target.folderPath);
        const relRepoFromWs = normalizeGitPath(path.relative(workspaceDirectory, absFolder));
        if (norm.toLowerCase().startsWith(target.alias.toLowerCase() + "/")) {
          recordKey(target.alias, norm.slice(target.alias.length + 1), attr);
        } else if (
          relRepoFromWs &&
          norm.toLowerCase().startsWith(relRepoFromWs.toLowerCase() + "/")
        ) {
          recordKey(target.alias, norm.slice(relRepoFromWs.length + 1), attr);
        } else if (path.isAbsolute(rawFile) && isSameOrInsideDir(absFolder, rawFile)) {
          const relInside = normalizeGitPath(path.relative(absFolder, rawFile));
          recordKey(target.alias, relInside, attr);
        } else if (repoTargets.length === 1) {
          recordKey(target.alias, norm, attr);
        } else if (fs.existsSync(path.join(absFolder, norm))) {
          recordKey(target.alias, norm, attr);
        }
      }
    }
  }

  return map;
}

function collectManagedRunVerifications(runs: ManagedCliRunRecord[]): VerificationArtifact[] {
  const out: VerificationArtifact[] = [];
  const VERIFY_RE =
    /\b(?:npm\s+(?:run\s+)?(?:test|check|build|typecheck|lint)|vitest|jest|pytest|mvn\s+[^\n]*(?:test|compile|verify)|cargo\s+test|go\s+test|tsc\b)\b/i;

  for (const run of runs.slice(0, 12)) {
    const pendingById = new Map<string, { command: string; ts: string }>();
    for (const ev of run.events) {
      if (ev.kind === "tool_use" && ev.detail && VERIFY_RE.test(ev.detail)) {
        const name = (ev.toolName || "").toLowerCase();
        if (
          name.includes("bash") ||
          name.includes("shell") ||
          name.includes("exec") ||
          name.includes("cmd") ||
          name.includes("run")
        ) {
          if (ev.toolId) pendingById.set(ev.toolId, { command: ev.detail, ts: ev.timestamp });
          else {
            out.push({
              id: `verify:run:${run.runId}:${ev.seq}`,
              command: ev.detail.slice(0, 200),
              status: run.status === "running" ? "running" : "unknown",
              sourceTool: run.tool,
              toolLabel: toolLabel(run.tool),
              runId: run.runId,
              ...(run.dispatchId ? { dispatchId: run.dispatchId } : {}),
              timestamp: ev.timestamp,
              outputExcerpt: "",
            });
          }
        }
      } else if (ev.kind === "tool_result" && ev.toolId && pendingById.has(ev.toolId)) {
        const call = pendingById.get(ev.toolId)!;
        pendingById.delete(ev.toolId);
        out.push({
          id: `verify:run:${run.runId}:${ev.seq}`,
          command: call.command.slice(0, 200),
          status: ev.isError ? "failed" : "passed",
          sourceTool: run.tool,
          toolLabel: toolLabel(run.tool),
          runId: run.runId,
          ...(run.dispatchId ? { dispatchId: run.dispatchId } : {}),
          timestamp: ev.timestamp || call.ts,
          outputExcerpt: (ev.detail || ev.summary || "").slice(0, 400),
        });
      }
    }
  }
  return out;
}

/** 聚合指定本机 Workspace 的全部 5 类产出物、Plan 对账与跨 Agent 时间线。 */
export async function collectWorkspaceArtifacts(
  input: CollectWorkspaceArtifactsInput,
): Promise<WorkspaceArtifactsSnapshot> {
  const scope: GitDiffScope = input.scope === "vs_base" ? "vs_base" : "working_tree";
  const absWs = path.resolve(input.workspaceDirectory);
  const mountedRepoDirs = input.repoTargets.map((t) => path.resolve(t.folderPath)).filter(Boolean);
  const repoAliases = input.repoTargets.map((t) => t.alias);
  const managedRuns = input.managedRuns ?? [];
  const orchestrations = input.orchestrations ?? [];

  const sessionScope: SessionScope = {
    containerDir: absWs,
    workspaceFile: input.workspaceFile || "",
    mountPaths: [absWs, ...mountedRepoDirs],
  };

  const [gitReport, sessionDigests] = await Promise.all([
    collectWorkspaceGitSummary(input.repoTargets, scope),
    Promise.resolve(
      fs.existsSync(absWs)
        ? listAgentSessionDigests(input.userHome, sessionScope, { limit: 15 })
        : [],
    ),
  ]);

  const attributionMap = buildAttributionMap(
    absWs,
    input.repoTargets,
    managedRuns,
    sessionDigests,
    orchestrations,
  );

  // 1. Diffs & New Files
  const diffs: DiffFileArtifact[] = [];
  const repos: WorkspaceArtifactRepoSummary[] = [];

  for (const repo of gitReport.repos) {
    repos.push({
      ...(repo.repositoryId ? { repositoryId: repo.repositoryId } : {}),
      alias: repo.alias,
      branch: repo.branch,
      baseRef: repo.baseRef,
      changedFiles: repo.files.length,
      newFiles: repo.newFilesCount,
      insertions: repo.insertions,
      deletions: repo.deletions,
      aheadCommits: repo.aheadCommits,
      available: repo.available,
      ...(repo.unavailableReason ? { unavailableReason: repo.unavailableReason } : {}),
    });

    for (const file of repo.files) {
      const attrKey = `${repo.alias.toLowerCase()}:${file.path.toLowerCase()}`;
      const attributedTo = attributionMap.get(attrKey);
      diffs.push({
        id: `diff:${repo.alias}:${file.path}`,
        ...(repo.repositoryId ? { repositoryId: repo.repositoryId } : {}),
        repoAlias: repo.alias,
        path: file.path,
        status: file.status,
        insertions: file.insertions,
        deletions: file.deletions,
        binary: file.binary,
        isNewFile: file.isNewFile,
        staged: file.staged,
        unstaged: file.unstaged,
        riskTags: file.riskTags,
        contentKey: `diff:${encodeURIComponent(repo.alias)}:${encodeURIComponent(file.path)}`,
        ...(attributedTo ? { attributedTo } : {}),
      });
    }
  }
  const newFiles = diffs.filter((d) => d.isNewFile);

  // 2. Container non-Git files & Agent media
  const containerFiles = scanContainerNonGitFiles(absWs, mountedRepoDirs);
  for (const digest of sessionDigests) {
    for (const media of digest.mediaFiles ?? []) {
      containerFiles.push({
        id: `media:${digest.tool}:${digest.id}:${media.name}`,
        name: media.name,
        relPath: `${toolLabel(digest.tool)}/${media.name}`,
        absPath: media.filePath,
        kind: "image",
        category: "agent_media",
        sizeBytes: media.sizeBytes,
        updatedAt: media.updatedAt,
        sourceTool: digest.tool,
        sessionId: digest.id,
        contentKey: `agent-file:${encodeURIComponent(media.filePath)}`,
      });
    }
  }

  // 3. Plans (Pinned .cwm/plans + Orchestration reported plans + Managed CLI plan runs + External Agent plans + Predev + Handoff)
  const manifest = readWorkspaceCwmManifest(absWs);
  const adoptedId = manifest.adoptedPlanId || "";
  const plans: PlanArtifact[] = [];
  const seenPlanFilePaths = new Set<string>();
  const workerByDispatchId = new Map<
    string,
    {
      dispatchId: string;
      tool: string;
      agentId?: string;
      role: string;
      taskKey: string;
      title: string;
      repositoryAlias?: string;
      startedAt?: string;
      finishedAt?: string;
      updatedAt: string;
      hasReportedPlan: boolean;
    }
  >();
  for (const batch of orchestrations) {
    for (const worker of batch.workers) {
      workerByDispatchId.set(worker.dispatchId, {
        dispatchId: worker.dispatchId,
        tool: worker.agentId || worker.tool,
        agentId: worker.agentId,
        role: worker.role,
        taskKey: worker.taskKey,
        title: worker.title,
        repositoryAlias: worker.repositoryAlias,
        startedAt: worker.startedAt,
        finishedAt: worker.finishedAt,
        updatedAt: worker.updatedAt,
        hasReportedPlan: worker.reportedPlans.length > 0,
      });
    }
  }

  const normalizeEngineFamily = (raw?: string): string => {
    const v = String(raw || "").toLowerCase();
    if (v.includes("claude")) return "claude";
    if (v.includes("codex")) return "codex";
    if (v.includes("grok")) return "grok";
    if (v.includes("antigravity") || v === "agy") return "antigravity";
    if (v.includes("cursor")) return "cursor";
    if (v.includes("opencode")) return "opencode";
    return v;
  };

  const pushPlan = (item: Omit<PlanArtifact, "reconciliation">, rawMarkdown: string) => {
    const reconciliation = reconcilePlanAgainstDiffs(rawMarkdown, repoAliases, diffs);
    plans.push({
      ...item,
      ...(reconciliation ? { reconciliation } : {}),
    });
  };

  // 3a. Pinned plans in cw-<slug>/.cwm/plans/
  for (const pinned of manifest.pinnedPlans) {
    const full = path.resolve(absWs, pinned.relPath);
    if (!fs.existsSync(full)) continue;
    seenPlanFilePaths.add(full);
    const loaded = readSmallUtf8(full);
    pushPlan(
      {
        id: pinned.id,
        title: pinned.title,
        source: "pinned",
        toolLabel: `${toolLabel(pinned.source)} · 已钉选`,
        agentTool: pinned.source,
        status: adoptedId === pinned.id ? "adopted" : "draft",
        pinned: true,
        updatedAt: pinned.pinnedAt,
        filePath: full,
        relPath: pinned.relPath,
        contentKey: `container:${encodeURIComponent(pinned.relPath)}`,
        previewExcerpt: excerptMarkdown(loaded.text),
      },
      loaded.text,
    );
  }

  // 3b. Orchestration worker reported plans
  for (const batch of orchestrations) {
    for (const worker of batch.workers) {
      for (const rp of worker.reportedPlans) {
        const full = path.resolve(rp.absPath);
        if (!fs.existsSync(full) || seenPlanFilePaths.has(full)) continue;
        seenPlanFilePaths.add(full);
        const loaded = readSmallUtf8(full);
        const id = `orch-plan:${worker.dispatchId}:${rp.id}`;
        pushPlan(
          {
            id,
            title: rp.title || firstHeadingOrName(loaded.text, path.basename(full)),
            source: "orchestration",
            toolLabel: `${toolLabel(worker.tool)} · ${worker.role}`,
            agentTool: worker.agentId || worker.tool,
            role: worker.role,
            taskKey: worker.taskKey,
            ...(worker.repositoryAlias ? { repositoryAlias: worker.repositoryAlias } : {}),
            status: adoptedId === id ? "adopted" : "draft",
            pinned: false,
            updatedAt: rp.reportedAt,
            filePath: full,
            relPath: rp.relPath,
            contentKey: `container:${encodeURIComponent(rp.relPath)}`,
            dispatchId: worker.dispatchId,
            previewExcerpt: excerptMarkdown(loaded.text),
          },
          loaded.text,
        );
      }
    }
  }

  // 3c. External Agent sessions (Antigravity / Claude / Cursor / Codex / Grok / OpenCode)
  for (const digest of sessionDigests) {
    for (const p of digest.plans ?? []) {
      if (p.filePath) {
        const full = path.resolve(p.filePath);
        if (!fs.existsSync(full) || seenPlanFilePaths.has(full)) continue;
        seenPlanFilePaths.add(full);
        const loaded = readSmallUtf8(full);
        pushPlan(
          {
            id: p.id,
            title: p.title || firstHeadingOrName(loaded.text, path.basename(full)),
            source: digest.tool as PlanArtifactSource,
            toolLabel: toolLabel(digest.tool),
            status: adoptedId === p.id ? "adopted" : "draft",
            pinned: false,
            updatedAt: p.updatedAt || digest.updatedAt,
            filePath: full,
            contentKey: `agent-file:${encodeURIComponent(full)}`,
            sessionId: digest.id,
            previewExcerpt: excerptMarkdown(loaded.text),
            ...(p.todoSummary ? { todoSummary: p.todoSummary } : {}),
          },
          loaded.text,
        );
      } else if (p.markdown) {
        pushPlan(
          {
            id: p.id,
            title: p.title,
            source: digest.tool as PlanArtifactSource,
            toolLabel: toolLabel(digest.tool),
            status: adoptedId === p.id ? "adopted" : "draft",
            pinned: false,
            updatedAt: p.updatedAt || digest.updatedAt,
            contentKey: `session-plan:${encodeURIComponent(digest.tool)}:${encodeURIComponent(digest.id)}:${encodeURIComponent(p.id)}`,
            sessionId: digest.id,
            previewExcerpt: excerptMarkdown(p.markdown),
            ...(p.todoSummary ? { todoSummary: p.todoSummary } : {}),
          },
          p.markdown,
        );
      }
    }
  }

  // 3d. Managed CLI plan-mode runs
  for (const run of managedRuns) {
    if (run.permissionMode !== "plan" || !run.finalSummary?.trim()) continue;
    const id = `managed-plan:${run.runId}`;
    const linkedWorker = run.dispatchId ? workerByDispatchId.get(run.dispatchId) : undefined;
    pushPlan(
      {
        id,
        title: firstHeadingOrName(run.finalSummary, run.prompt.slice(0, 72) || "托管只读方案"),
        source: "managed_cli",
        toolLabel: linkedWorker
          ? `${toolLabel(run.tool)} · ${linkedWorker.role}`
          : `${toolLabel(run.tool)} · Plan 模式`,
        agentTool: linkedWorker?.tool || run.tool,
        ...(linkedWorker
          ? {
              role: linkedWorker.role,
              taskKey: linkedWorker.taskKey,
              ...(linkedWorker.repositoryAlias
                ? { repositoryAlias: linkedWorker.repositoryAlias }
                : {}),
            }
          : {}),
        status: adoptedId === id ? "adopted" : "draft",
        pinned: false,
        updatedAt: run.finishedAt || run.startedAt,
        contentKey: `cli-run-plan:${encodeURIComponent(run.runId)}`,
        runId: run.runId,
        ...(run.dispatchId ? { dispatchId: run.dispatchId } : {}),
        previewExcerpt: excerptMarkdown(run.finalSummary),
      },
      run.finalSummary,
    );
  }

  // 3e. Requirement predev analysis
  if (input.requirementPredev?.markdown?.trim()) {
    const id = "predev:requirement";
    pushPlan(
      {
        id,
        title: input.requirementPredev.key
          ? `${input.requirementPredev.key} 前置研发分析`
          : "需求前置研发分析",
        source: "predev",
        toolLabel: toolLabel("predev"),
        status: adoptedId === id ? "adopted" : "draft",
        pinned: false,
        updatedAt: input.requirementPredev.updatedAt || gitReport.collectedAt,
        contentKey: "predev:requirement",
        previewExcerpt: excerptMarkdown(input.requirementPredev.markdown),
      },
      input.requirementPredev.markdown,
    );
  }

  // 3f. Workspace .cwm-handoff.md & loose markdown plans inside cw-<slug>/
  const handoffPath = path.join(absWs, HANDOFF_BRIEF_FILENAME);
  if (fs.existsSync(handoffPath) && !seenPlanFilePaths.has(path.resolve(handoffPath))) {
    const full = path.resolve(handoffPath);
    seenPlanFilePaths.add(full);
    const loaded = readSmallUtf8(full);
    const st = fs.statSync(full);
    const id = "handoff:brief";
    pushPlan(
      {
        id,
        title: "研发上下文交接简报 (.cwm-handoff.md)",
        source: "handoff",
        toolLabel: toolLabel("handoff"),
        status: adoptedId === id ? "adopted" : "draft",
        pinned: false,
        updatedAt: new Date(st.mtimeMs).toISOString(),
        filePath: full,
        relPath: HANDOFF_BRIEF_FILENAME,
        contentKey: `container:${encodeURIComponent(HANDOFF_BRIEF_FILENAME)}`,
        previewExcerpt: excerptMarkdown(loaded.text),
      },
      loaded.text,
    );
  }

  for (const cf of containerFiles) {
    if (cf.kind !== "markdown" || !cf.absPath || seenPlanFilePaths.has(cf.absPath)) continue;
    if (cf.relPath.startsWith(`${CWM_SLOT_DIRNAME}/dispatches/`)) continue;
    seenPlanFilePaths.add(cf.absPath);
    const loaded = readSmallUtf8(cf.absPath);
    const id = `ws-doc:${cf.relPath}`;
    const normRel = cf.relPath.toLowerCase();
    const inferredSource: PlanArtifactSource = normRel.startsWith(".cursor/plans/")
      ? "cursor"
      : normRel.startsWith(".claude/plans/")
        ? "claude"
        : "workspace_doc";
    const inferredLabel =
      inferredSource === "cursor"
        ? toolLabel("cursor")
        : inferredSource === "claude"
          ? toolLabel("claude")
          : cf.category === "cwm_slot"
            ? ".cwm 沉淀文档"
            : toolLabel("workspace_doc");
    pushPlan(
      {
        id,
        title: firstHeadingOrName(loaded.text, cf.name),
        source: inferredSource,
        toolLabel: inferredLabel,
        status: adoptedId === id ? "adopted" : "draft",
        pinned: false,
        updatedAt: cf.updatedAt,
        filePath: cf.absPath,
        relPath: cf.relPath,
        contentKey: cf.contentKey,
        previewExcerpt: excerptMarkdown(loaded.text),
      },
      loaded.text,
    );
  }

  // 3g. Deduplicate same-session native plans and attribute/fold native copies overlapping orchestration workers
  const normalizePlanTitle = (raw: string) =>
    raw.toLowerCase().replace(/[\s:：·\-—_（）()「」【】[\]]+/g, "");
  const bestBySessionTitle = new Map<string, PlanArtifact>();
  const droppedPlanIds = new Set<string>();
  const planPriority = (p: PlanArtifact) =>
    (p.status === "adopted" ? 100 : 0) +
    (p.pinned ? 50 : 0) +
    (p.source === "orchestration" ? 30 : 0) +
    (p.filePath ? 10 : 0);

  for (const p of plans) {
    if (!p.sessionId || p.source === "orchestration" || p.source === "pinned") continue;
    const key = `${normalizeEngineFamily(p.source)}:${p.sessionId}:${normalizePlanTitle(p.title)}`;
    const existing = bestBySessionTitle.get(key);
    if (!existing) {
      bestBySessionTitle.set(key, p);
      continue;
    }
    if (planPriority(p) > planPriority(existing)) {
      droppedPlanIds.add(existing.id);
      bestBySessionTitle.set(key, p);
    } else {
      droppedPlanIds.add(p.id);
    }
  }

  for (const p of plans) {
    if (droppedPlanIds.has(p.id)) continue;
    if (
      p.dispatchId ||
      p.pinned ||
      p.status === "adopted" ||
      p.source === "orchestration" ||
      p.source === "predev" ||
      p.source === "handoff" ||
      p.source === "workspace_doc"
    ) {
      continue;
    }
    const pTime = Date.parse(p.updatedAt);
    if (!Number.isFinite(pTime)) continue;
    const pFamily = normalizeEngineFamily(p.agentTool || p.source);
    let matchedWorker: ReturnType<typeof workerByDispatchId.get>;
    for (const worker of workerByDispatchId.values()) {
      if (normalizeEngineFamily(worker.tool) !== pFamily) continue;
      const startMs = worker.startedAt ? Date.parse(worker.startedAt) : NaN;
      const endMs = worker.finishedAt
        ? Date.parse(worker.finishedAt)
        : Date.parse(worker.updatedAt);
      if (!Number.isFinite(endMs)) continue;
      const windowStart = Number.isFinite(startMs) ? startMs - 15_000 : endMs - 120_000;
      const windowEnd = endMs + 20_000;
      if (pTime >= windowStart && pTime <= windowEnd) {
        matchedWorker = worker;
        break;
      }
    }
    if (matchedWorker) {
      if (matchedWorker.hasReportedPlan) {
        // 该子 Agent 已上报正式 .cwm/plans 产物，折叠原生临时副产物避免重复刷屏
        droppedPlanIds.add(p.id);
      } else {
        p.dispatchId = matchedWorker.dispatchId;
        p.agentTool = matchedWorker.tool;
        p.role = matchedWorker.role;
        p.taskKey = matchedWorker.taskKey;
        if (matchedWorker.repositoryAlias) p.repositoryAlias = matchedWorker.repositoryAlias;
        p.toolLabel = `${toolLabel(matchedWorker.tool)} · ${matchedWorker.role}`;
      }
    }
  }

  const dedupedPlans = plans.filter((p) => !droppedPlanIds.has(p.id));
  plans.length = 0;
  plans.push(...dedupedPlans);

  plans.sort((a, b) => {
    if (a.status === "adopted" && b.status !== "adopted") return -1;
    if (b.status === "adopted" && a.status !== "adopted") return 1;
    if (a.pinned && !b.pinned) return -1;
    if (b.pinned && !a.pinned) return 1;
    return b.updatedAt.localeCompare(a.updatedAt);
  });

  // 3h. Reverse-lookup human-readable title & Agent attribution for containerFiles
  const planByRelPath = new Map<string, PlanArtifact>();
  for (const p of plans) {
    if (p.relPath) planByRelPath.set(p.relPath, p);
  }
  for (const cf of containerFiles) {
    const dispatchMatch = cf.relPath.match(/(?:^|\/)dispatches\/(dsp-[a-z0-9-]+)-brief\.md$/i);
    if (dispatchMatch) {
      const worker = workerByDispatchId.get(dispatchMatch[1]);
      if (worker) {
        cf.displayTitle = `${worker.role} · 任务简报`;
        cf.sourceTool = worker.tool;
        cf.dispatchId = worker.dispatchId;
        cf.role = worker.role;
        cf.taskKey = worker.taskKey;
        if (worker.repositoryAlias) cf.repositoryAlias = worker.repositoryAlias;
        cf.attributedTo = {
          tool: worker.tool,
          label: toolLabel(worker.tool),
          dispatchId: worker.dispatchId,
          action: "created",
        };
        continue;
      }
    }
    const matchedPlan = planByRelPath.get(cf.relPath);
    if (matchedPlan) {
      const engine = matchedPlan.agentTool || matchedPlan.source;
      cf.displayTitle = matchedPlan.title;
      cf.sourceTool = engine;
      if (matchedPlan.dispatchId) cf.dispatchId = matchedPlan.dispatchId;
      if (matchedPlan.role) cf.role = matchedPlan.role;
      if (matchedPlan.taskKey) cf.taskKey = matchedPlan.taskKey;
      if (matchedPlan.repositoryAlias) cf.repositoryAlias = matchedPlan.repositoryAlias;
      cf.attributedTo = {
        tool: engine,
        label: toolLabel(engine),
        ...(matchedPlan.dispatchId ? { dispatchId: matchedPlan.dispatchId } : {}),
        ...(matchedPlan.sessionId ? { sessionId: matchedPlan.sessionId } : {}),
        action: "created",
      };
      continue;
    }
    if (cf.relPath === HANDOFF_BRIEF_FILENAME) {
      cf.displayTitle = "研发上下文交接简报";
      cf.sourceTool = "handoff";
    } else if (cf.category === "agent_media" && cf.sourceTool) {
      cf.displayTitle = cf.name;
      cf.attributedTo = {
        tool: cf.sourceTool,
        label: toolLabel(cf.sourceTool),
        ...(cf.sessionId ? { sessionId: cf.sessionId } : {}),
        action: "created",
      };
    }
  }

  // 4. Verifications (Orchestration summaries + Managed CLI commands + External Session commands)
  const verifications: VerificationArtifact[] = [];
  for (const batch of orchestrations) {
    for (const worker of batch.workers) {
      if (worker.workerSummary?.verificationCommand) {
        verifications.push({
          id: `verify:worker:${worker.dispatchId}`,
          command: worker.workerSummary.verificationCommand,
          status:
            worker.workerSummary.verificationPassed === true
              ? "passed"
              : worker.workerSummary.verificationPassed === false
                ? "failed"
                : "unknown",
          sourceTool: worker.tool,
          toolLabel: `${toolLabel(worker.tool)} · ${worker.role}`,
          dispatchId: worker.dispatchId,
          timestamp: worker.workerSummary.reportedAt,
          outputExcerpt: worker.workerSummary.summary.slice(0, 400),
        });
      }
    }
  }
  verifications.push(...collectManagedRunVerifications(managedRuns));
  for (const digest of sessionDigests) {
    for (const [idx, v] of (digest.verifications ?? []).entries()) {
      verifications.push({
        id: `verify:session:${digest.tool}:${digest.id}:${idx}`,
        command: v.command,
        status: v.status,
        sourceTool: digest.tool,
        toolLabel: toolLabel(digest.tool),
        sessionId: digest.id,
        timestamp: v.timestamp || digest.updatedAt,
        outputExcerpt: v.outputExcerpt || "",
      });
    }
  }
  verifications.sort((a, b) => b.timestamp.localeCompare(a.timestamp));

  // 5. Cross-Agent Timeline
  const timeline: ArtifactTimelineItem[] = [];
  for (const p of plans.slice(0, 12)) {
    const engine = p.agentTool || p.source;
    timeline.push({
      id: `tl:plan:${p.id}`,
      timestamp: p.updatedAt,
      kind: "plan",
      title: `产出方案：${p.title}`,
      detail: `${p.toolLabel}${p.reconciliation ? ` · 已覆盖 ${p.reconciliation.matchedChanged.length}/${p.reconciliation.plannedFiles.length} 个计划文件` : ""}`,
      tool: engine,
      toolLabel: toolLabel(engine),
      ...(p.role ? { role: p.role } : {}),
      ...(p.repositoryAlias ? { repositoryAlias: p.repositoryAlias } : {}),
      ...(p.dispatchId ? { dispatchId: p.dispatchId } : {}),
      ...(p.sessionId ? { sessionId: p.sessionId } : {}),
      artifactId: p.id,
    });
  }
  for (const batch of orchestrations.slice(0, 8)) {
    for (const worker of batch.workers) {
      const engine = worker.agentId || worker.tool;
      timeline.push({
        id: `tl:worker:${worker.dispatchId}`,
        timestamp: worker.finishedAt || worker.startedAt || worker.updatedAt,
        kind: "dispatch",
        title: `子 Agent [${worker.role}]：${worker.title}`,
        detail: `${toolLabel(engine)}${worker.repositoryAlias ? ` · 仓库 ${worker.repositoryAlias}` : ""} · 状态 ${worker.status}（第 ${worker.attempt} 轮）`,
        tool: engine,
        toolLabel: toolLabel(engine),
        role: worker.role,
        ...(worker.repositoryAlias ? { repositoryAlias: worker.repositoryAlias } : {}),
        dispatchId: worker.dispatchId,
      });
      for (const rev of worker.reviewHistory) {
        timeline.push({
          id: `tl:rev:${worker.dispatchId}:${rev.attempt}`,
          timestamp: rev.reviewedAt,
          kind: "review",
          title:
            rev.verdict === "approved"
              ? `主 Agent 验收通过：${worker.title}`
              : `主 Agent 验收打回（第 ${rev.attempt} 轮）：${worker.title}`,
          detail: rev.feedback.slice(0, 220),
          tool: engine,
          toolLabel: toolLabel(engine),
          role: worker.role,
          ...(worker.repositoryAlias ? { repositoryAlias: worker.repositoryAlias } : {}),
          dispatchId: worker.dispatchId,
        });
      }
    }
    for (const dec of batch.decisions) {
      timeline.push({
        id: `tl:dec:${dec.decisionId}`,
        timestamp: dec.answeredAt || dec.createdAt,
        kind: "decision",
        title:
          dec.status === "pending"
            ? `等待拍板（Decision Gate）：${dec.question.slice(0, 80)}`
            : `已答复决策：${dec.question.slice(0, 80)}`,
        detail: dec.answer ? `答复：${dec.answer.slice(0, 180)}` : `${dec.workerRole} 发起提问`,
        tool: dec.tool,
        toolLabel: toolLabel(dec.tool),
        role: dec.workerRole,
        dispatchId: dec.dispatchId,
      });
    }
  }
  for (const v of verifications.slice(0, 10)) {
    timeline.push({
      id: `tl:verify:${v.id}`,
      timestamp: v.timestamp,
      kind: "verification",
      title: `验证命令（${v.status === "passed" ? "通过" : v.status === "failed" ? "失败" : "已执行"}）`,
      detail: `${v.toolLabel} · ${v.command}`,
      tool: v.sourceTool,
      toolLabel: toolLabel(v.sourceTool),
      ...(v.dispatchId ? { dispatchId: v.dispatchId } : {}),
      ...(v.sessionId ? { sessionId: v.sessionId } : {}),
    });
  }
  timeline.sort((a, b) => b.timestamp.localeCompare(a.timestamp));

  // Active orchestration counts
  let activeWorkersCount = 0;
  let pendingDecisionsCount = 0;
  for (const batch of orchestrations) {
    for (const w of batch.workers) {
      if (
        w.status === "queued" ||
        w.status === "waiting_lock" ||
        w.status === "running" ||
        w.status === "waiting_decision" ||
        w.status === "reviewing" ||
        w.status === "retrying"
      ) {
        activeWorkersCount += 1;
      }
    }
    for (const d of batch.decisions) {
      if (d.status === "pending") pendingDecisionsCount += 1;
    }
  }

  const adoptedPlan = plans.find((p) => p.status === "adopted");
  const riskFilesCount = diffs.filter((d) =>
    d.riskTags.some((tag) => tag === "ddl_or_script" || tag === "dependency" || tag === "config"),
  ).length;

  return {
    workspaceId: input.workspaceId,
    workspaceDirectory: absWs,
    scope,
    collectedAt: gitReport.collectedAt,
    summary: {
      planCount: plans.length,
      ...(adoptedPlan ? { adoptedPlanTitle: adoptedPlan.title } : {}),
      scannedRepos: gitReport.totals.scannedRepos,
      changedRepos: gitReport.totals.changedRepos,
      changedFiles: gitReport.totals.changedFiles,
      newFiles: gitReport.totals.newFiles,
      insertions: gitReport.totals.insertions,
      deletions: gitReport.totals.deletions,
      riskFilesCount,
      containerFilesCount: containerFiles.length,
      activeWorkersCount,
      pendingDecisionsCount,
      latestVerificationStatus: verifications[0]?.status ?? "none",
    },
    repos,
    plans,
    diffs,
    newFiles,
    containerFiles,
    verifications: verifications.slice(0, 20),
    timeline: timeline.slice(0, 40),
  };
}

export type ReadArtifactContentInput = CollectWorkspaceArtifactsInput & {
  contentKey: string;
};

/** 收集允许读取的外部 Agent 精确文件白名单（仅限归属当前 Workspace 的会话产物）。 */
export function collectAllowedExternalArtifactFiles(
  workspaceDirectory: string,
  workspaceFile: string,
  mountedRepoDirs: string[],
  userHome: string,
): string[] {
  const absWs = path.resolve(workspaceDirectory);
  if (!fs.existsSync(absWs)) return [];
  const digests = listAgentSessionDigests(
    userHome,
    { containerDir: absWs, workspaceFile, mountPaths: [absWs, ...mountedRepoDirs] },
    { limit: 20 },
  );
  const files: string[] = [];
  for (const d of digests) {
    for (const p of d.plans ?? []) {
      if (p.filePath) files.push(path.resolve(p.filePath));
    }
    for (const m of d.mediaFiles ?? []) {
      if (m.filePath) files.push(path.resolve(m.filePath));
    }
  }
  return [...new Set(files)];
}

/** 按 `contentKey` 按需读取单个产出物的正文或 Unified Diff（严格白名单校验）。 */
export async function readWorkspaceArtifactContent(
  input: ReadArtifactContentInput,
): Promise<ArtifactContentResponse> {
  const key = input.contentKey.trim();
  const absWs = path.resolve(input.workspaceDirectory);
  const mountedRepoDirs = input.repoTargets.map((t) => path.resolve(t.folderPath)).filter(Boolean);
  const scope: GitDiffScope = input.scope === "vs_base" ? "vs_base" : "working_tree";

  // 1. Diff file: diff:<repoAlias>:<relPath>
  if (key.startsWith("diff:")) {
    const rest = key.slice("diff:".length);
    const sep = rest.indexOf(":");
    if (sep <= 0) throw new Error("无效的 Diff 产出标识");
    const repoAlias = decodeURIComponent(rest.slice(0, sep));
    const relPath = decodeURIComponent(rest.slice(sep + 1));
    const repo = input.repoTargets.find(
      (item) => item.alias.toLowerCase() === repoAlias.toLowerCase(),
    );
    if (!repo) throw new Error(`找不到仓库 ${repoAlias}`);
    const diff = await readWorkspaceFileDiff(repo.folderPath, relPath, {
      scope,
      compareBranch: repo.compareBranch,
    });
    const absFile = path.resolve(repo.folderPath, relPath);
    return {
      kind: "diff",
      title: `${repo.alias} / ${diff.path}`,
      format: diff.binary ? "binary" : "diff",
      content: diff.patch,
      truncated: diff.truncated,
      binary: diff.binary,
      repoAlias: repo.alias,
      relPath: diff.path,
      ...(fs.existsSync(absFile) ? { filePath: absFile } : {}),
      ...(diff.sizeBytes !== undefined ? { sizeBytes: diff.sizeBytes } : {}),
    };
  }

  // 2. Predev analysis inline markdown
  if (key === "predev:requirement") {
    const md = input.requirementPredev?.markdown?.trim() || "";
    if (!md) throw new Error("该 Workspace 关联需求暂无前置研发分析");
    return {
      kind: "plan",
      title: input.requirementPredev?.key
        ? `${input.requirementPredev.key} 前置研发分析`
        : "需求前置研发分析",
      format: "markdown",
      content: md,
    };
  }

  // 3. Managed CLI plan-mode run output
  if (key.startsWith("cli-run-plan:")) {
    const runId = decodeURIComponent(key.slice("cli-run-plan:".length));
    const run = (input.managedRuns ?? []).find((r) => r.runId === runId);
    if (!run?.finalSummary) throw new Error("未找到对应的托管运行方案内容");
    return {
      kind: "plan",
      title: firstHeadingOrName(run.finalSummary, run.prompt.slice(0, 72) || "托管方案"),
      format: "markdown",
      content: run.finalSummary,
    };
  }

  // 4. Inline session plan: session-plan:<tool>:<sessionId>:<planId>
  if (key.startsWith("session-plan:")) {
    const parts = key.slice("session-plan:".length).split(":");
    if (parts.length < 3) throw new Error("无效的会话方案标识");
    const tool = decodeURIComponent(parts[0]) as AgentTool;
    const sessionId = decodeURIComponent(parts[1]);
    const planId = decodeURIComponent(parts.slice(2).join(":"));
    const digests = listAgentSessionDigests(
      input.userHome,
      {
        containerDir: absWs,
        workspaceFile: input.workspaceFile || "",
        mountPaths: [absWs, ...mountedRepoDirs],
      },
      { limit: 20 },
    );
    const digest = digests.find((d) => d.tool === tool && d.id === sessionId);
    const plan = digest?.plans?.find((p) => p.id === planId);
    if (!plan?.markdown) throw new Error("未找到对应的会话内联计划内容");
    return {
      kind: "plan",
      title: plan.title,
      format: "markdown",
      content: plan.markdown,
    };
  }

  // 5. Container file: container:<relPath>
  if (key.startsWith("container:")) {
    const relPath = decodeURIComponent(key.slice("container:".length));
    if (relPath.split(/[\\/]/).includes("..")) throw new Error("禁止路径穿越访问");
    const candidate = path.resolve(absWs, relPath);
    const safePath = resolveWhitelistedArtifactPath(candidate, [absWs], []);
    const fileKind = classifyContainerFileKind(path.basename(safePath));
    if (fileKind === "image") {
      const st = fs.statSync(safePath);
      return {
        kind: "image",
        title: path.basename(safePath),
        format: "image",
        content: "",
        filePath: safePath,
        relPath,
        sizeBytes: st.size,
        mediaUrl: `/local/workspaces/${encodeURIComponent(input.workspaceId)}/artifacts/media?key=${encodeURIComponent(key)}`,
      };
    }
    const loaded = readSmallUtf8(safePath);
    return {
      kind: fileKind === "markdown" ? "plan" : "file",
      title:
        fileKind === "markdown"
          ? firstHeadingOrName(loaded.text, path.basename(safePath))
          : relPath,
      format: loaded.binary ? "binary" : fileKind === "markdown" ? "markdown" : "text",
      content: loaded.text,
      truncated: loaded.truncated,
      binary: loaded.binary,
      filePath: safePath,
      relPath,
      sizeBytes: loaded.sizeBytes,
    };
  }

  // 6. External agent artifact file: agent-file:<absPath>
  if (key.startsWith("agent-file:")) {
    const candidate = decodeURIComponent(key.slice("agent-file:".length));
    const allowedFiles = collectAllowedExternalArtifactFiles(
      absWs,
      input.workspaceFile || "",
      mountedRepoDirs,
      input.userHome,
    );
    const safePath = resolveWhitelistedArtifactPath(
      candidate,
      [absWs, ...mountedRepoDirs],
      allowedFiles,
    );
    const fileKind = classifyContainerFileKind(path.basename(safePath));
    if (fileKind === "image") {
      const st = fs.statSync(safePath);
      return {
        kind: "image",
        title: path.basename(safePath),
        format: "image",
        content: "",
        filePath: safePath,
        sizeBytes: st.size,
        mediaUrl: `/local/workspaces/${encodeURIComponent(input.workspaceId)}/artifacts/media?key=${encodeURIComponent(key)}`,
      };
    }
    const loaded = readSmallUtf8(safePath);
    return {
      kind: fileKind === "markdown" ? "plan" : "file",
      title:
        fileKind === "markdown"
          ? firstHeadingOrName(loaded.text, path.basename(safePath))
          : path.basename(safePath),
      format: loaded.binary ? "binary" : fileKind === "markdown" ? "markdown" : "text",
      content: loaded.text,
      truncated: loaded.truncated,
      binary: loaded.binary,
      filePath: safePath,
      sizeBytes: loaded.sizeBytes,
    };
  }

  throw new Error("不支持的产出内容标识：" + key);
}
