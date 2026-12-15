import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  defaultManagedCliRunner,
  detectIdeAvailability,
  HANDOFF_BRIEF_FILENAME,
  isManagedCliTool,
  listAgentSessionDigests,
  runGit,
  type ChatAgentTool,
  type Ide,
} from "./runtime/index.ts";
import { stateDirectory, type ClientState } from "./state.ts";
import {
  fetchAllApiPages,
  fetchRepositoryGroups,
  resolveReleaseStrict as resolveReleaseFromList,
  resolveRepositoryGroupStrict,
  resolveRequirementStrict,
  resolveWorkspaceStrict,
  type ActionDiffChange,
  type ReleaseDto,
  type RepositoryDto,
  type RequirementDto,
  type WorkspaceDto,
} from "./agent-tool-helpers.ts";

export type WorkflowToolsOptions = {
  previewReviewNotification?: (releaseId: string) => Promise<{
    channel?: { platform?: string; purpose?: string };
    content?: string;
    token?: string;
    already_sent?: boolean;
    stale?: boolean;
  }>;
};

export const WORKSPACE_TOOL_LABELS: Record<Ide, string> = {
  "cursor-agent": "Cursor Agent",
  "grok-build": "Grok Build",
  "grok-cli": "Grok Build 终端",
  vscode: "VS Code",
  idea: "IntelliJ IDEA",
  codex: "Codex",
  claude: "Claude Code App",
  opencode: "OpenCode App",
  antigravity: "Antigravity Agent",
  cursor: "Cursor",
  "codex-cli": "Codex 终端",
  "cursor-cli": "Cursor CLI",
  "opencode-cli": "OpenCode 终端",
  "claudecode-cli": "Claude Code 终端",
};

const SUPPORTED_AGENT_IDES: Ide[] = [
  "cursor-agent",
  "grok-build",
  "grok-cli",
  "vscode",
  "idea",
  "codex",
  "codex-cli",
  "claude",
  "claudecode-cli",
  "cursor-cli",
  "opencode",
  "opencode-cli",
  "antigravity",
];

function resolveMountedRepoFolder(
  workspaceDir: string,
  repositoryId: string,
  alias: string,
  repositoryFolders?: Record<string, string>,
): string {
  const mapped = repositoryFolders?.[repositoryId];
  if (mapped) {
    const mappedPath = path.isAbsolute(mapped) ? mapped : path.join(workspaceDir, mapped);
    if (fs.existsSync(mappedPath)) return mappedPath;
  }
  const legacy = path.join(workspaceDir, repositoryId);
  if (fs.existsSync(legacy)) return legacy;
  return path.join(workspaceDir, alias);
}

async function safeGit(cwd: string, args: string[]): Promise<string | null> {
  try {
    return await runGit(
      cwd,
      ["-c", "core.hooksPath=" + (process.platform === "win32" ? "NUL" : "/dev/null"), ...args],
      { timeoutMs: 12_000 },
    );
  } catch {
    return null;
  }
}

async function resolveBaseRef(cwd: string, compareBranch: string): Promise<string> {
  const candidates = [
    compareBranch ? `origin/${compareBranch}` : "",
    compareBranch,
    "origin/production",
    "production",
    "origin/main",
    "main",
    "origin/master",
    "master",
  ].filter(Boolean);
  for (const ref of candidates) {
    const ok = await safeGit(cwd, ["rev-parse", "--verify", "--quiet", ref]);
    if (ok !== null && ok.trim()) return ref;
  }
  return "";
}

function parsePorcelainStatus(raw: string) {
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  const files: Array<{ status: string; path: string }> = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const xy = line.slice(0, 2);
    const filePath = line.slice(3).trim();
    if (xy === "??") {
      untracked += 1;
    } else {
      if (xy[0] && xy[0] !== " ") staged += 1;
      if (xy[1] && xy[1] !== " ") unstaged += 1;
    }
    if (files.length < 25) {
      files.push({ status: xy.trim() || "?", path: filePath });
    }
  }
  return {
    dirty: staged + unstaged + untracked > 0,
    staged,
    unstaged,
    untracked,
    total_dirty_files: staged + unstaged + untracked,
    files,
  };
}

function parseCommits(raw: string) {
  return raw
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [sha = "", shortSha = "", subject = "", author = "", date = ""] = line.split("\x1f");
      return { sha, short_sha: shortSha, subject, author, date };
    });
}

function parseNumstat(raw: string) {
  const files: Array<{ path: string; added: number; deleted: number }> = [];
  let totalAdded = 0;
  let totalDeleted = 0;
  let totalFiles = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    totalFiles += 1;
    const added = parts[0] === "-" ? 0 : Number.parseInt(parts[0], 10) || 0;
    const deleted = parts[1] === "-" ? 0 : Number.parseInt(parts[1], 10) || 0;
    totalAdded += added;
    totalDeleted += deleted;
    if (files.length < 30) {
      files.push({ path: parts.slice(2).join("\t"), added, deleted });
    }
  }
  return {
    total_changed_files: totalFiles,
    total_added: totalAdded,
    total_deleted: totalDeleted,
    files,
  };
}

function resolveActiveReleaseStrict(
  releases: ReleaseDto[],
  raw: string,
  actionLabel: string,
): ReleaseDto {
  return resolveReleaseFromList(
    releases.filter((item) => !item.archived_at),
    raw,
    actionLabel,
  );
}

function normalizeIdeInput(raw: string, fallback: Ide = "cursor-agent"): Ide {
  const value = raw.trim().toLowerCase();
  if (!value) return fallback;
  const aliasMap: Record<string, Ide> = {
    "cursor-agent": "cursor-agent",
    cursor: "cursor-agent",
    "cursor agent": "cursor-agent",
    "grok-build": "grok-build",
    "grok build": "grok-build",
    grok: "grok-build",
    "grok-cli": "grok-cli",
    "grok cli": "grok-cli",
    grok终端: "grok-cli",
    vscode: "vscode",
    "vs code": "vscode",
    code: "vscode",
    idea: "idea",
    intellij: "idea",
    "intellij idea": "idea",
    codex: "codex",
    "codex-cli": "codex-cli",
    "codex cli": "codex-cli",
    codex终端: "codex-cli",
    claude: "claude",
    "claude code": "claude",
    "claudecode-cli": "claudecode-cli",
    "claude-cli": "claudecode-cli",
    "claude cli": "claudecode-cli",
    "cursor-cli": "cursor-cli",
    "cursor cli": "cursor-cli",
    opencode: "opencode",
    "opencode-cli": "opencode-cli",
    "opencode cli": "opencode-cli",
    antigravity: "antigravity",
  };
  const resolved = aliasMap[value];
  if (!resolved) {
    throw new Error(
      `不支持的工具「${raw}」，可选：${SUPPORTED_AGENT_IDES.map((id) => `${id}（${WORKSPACE_TOOL_LABELS[id]}）`).join("、")}`,
    );
  }
  return resolved;
}

async function resolveTargetWorkspacesForRead(
  apiOrigin: string,
  args: Record<string, unknown>,
): Promise<{
  workspaces: WorkspaceDto[];
  requirement: RequirementDto | null;
  allRequirements: RequirementDto[];
}> {
  const wsQuery = String(args.workspace || args.workspace_id || args.slug || "").trim();
  const reqQuery = String(args.requirement || args.requirement_id || args.key || "").trim();
  if (!wsQuery && !reqQuery) {
    throw new Error("请提供 workspace（ID 或 slug）或 requirement（需求编号或 ID）");
  }
  const [allWorkspaces, allRequirements] = await Promise.all([
    fetchAllApiPages<WorkspaceDto>(apiOrigin, "/api/workspaces"),
    fetchAllApiPages<RequirementDto>(apiOrigin, "/api/requirements?include_archived=true"),
  ]);
  const activeWorkspaces = allWorkspaces.filter((item) => !item.archived_at);
  if (wsQuery) {
    const target = resolveWorkspaceStrict(activeWorkspaces, wsQuery, "读取");
    const linkedReq = target.requirement_id
      ? (allRequirements.find((r) => r.id === target.requirement_id) ?? null)
      : null;
    return { workspaces: [target], requirement: linkedReq, allRequirements };
  }
  const targetReq = resolveRequirementStrict(
    allRequirements.filter((r) => !r.cancelled_at),
    reqQuery,
    "读取",
  );
  const linked = activeWorkspaces.filter((item) => item.requirement_id === targetReq.id);
  return { workspaces: linked, requirement: targetReq, allRequirements };
}

export function createChatWorkflowTools(
  apiOrigin: string,
  loadState: () => ClientState,
  options: WorkflowToolsOptions = {},
): ChatAgentTool[] {
  return [
    {
      name: "get_workspace_git_status",
      label: "读取本机 Git 代码态",
      category: "Workspaces",
      description:
        "只读工具：检查指定 Workspace 或需求关联 Workspace 在当前电脑的真实 Git 状态，包括当前分支、未提交改动、未推送提交计数、相对基线分支的新增提交与改动文件统计，并附带关联需求正文与验收项，便于分析改动风险与需求完成度。",
      parameters: {
        type: "object",
        properties: {
          workspace: { type: "string", description: "可选，Workspace ID 或 slug" },
          requirement: {
            type: "string",
            description: "可选，需求 ID 或编号（将自动解析该需求关联的所有 Workspace）",
          },
        },
      },
      execute: async (args) => {
        const state = loadState();
        const [{ workspaces, requirement, allRequirements }, repositories] = await Promise.all([
          resolveTargetWorkspacesForRead(apiOrigin, args),
          fetchAllApiPages<RepositoryDto>(apiOrigin, "/api/repositories"),
        ]);
        const repoById = new Map(repositories.map((repo) => [repo.id, repo]));
        const reqById = new Map(allRequirements.map((req) => [req.id, req]));

        if (!workspaces.length) {
          return {
            summary: requirement
              ? `需求 ${requirement.key} 尚未关联 Workspace`
              : "未找到关联的 Workspace",
            data: {
              requirement: requirement
                ? {
                    id: requirement.id,
                    key: requirement.key,
                    title: requirement.title,
                    content_md: (requirement.content_md || "").slice(0, 1200),
                    acceptance_items: (requirement.acceptance_items ?? []).map((item) => ({
                      content: item.content,
                      checked: Boolean(item.checked_at),
                    })),
                  }
                : null,
              workspaces: [],
            },
          };
        }

        const results = await Promise.all(
          workspaces.map(async (ws) => {
            const mount = state.mounts[ws.id];
            const linkedReq = ws.requirement_id ? reqById.get(ws.requirement_id) : undefined;
            if (!mount?.directory || !fs.existsSync(mount.directory)) {
              return {
                id: ws.id,
                slug: ws.slug,
                description: ws.description,
                mounted: false,
                directory: "",
                requirement: linkedReq
                  ? {
                      key: linkedReq.key,
                      title: linkedReq.title,
                      content_excerpt: (linkedReq.content_md || "").slice(0, 1000),
                      acceptance_items: (linkedReq.acceptance_items ?? []).map((a) => ({
                        content: a.content,
                        checked: Boolean(a.checked_at),
                      })),
                    }
                  : null,
                repositories: (ws.repositories ?? []).map((entry) => ({
                  alias: repoById.get(entry.repository_id)?.alias || entry.repository_id,
                  configured_branch: entry.branch || "",
                  mode: entry.mode || "worktree",
                  exists_locally: false,
                })),
              };
            }

            const repoStatuses = await Promise.all(
              (ws.repositories ?? []).map(async (entry) => {
                const repo = repoById.get(entry.repository_id);
                const alias = repo?.alias || entry.repository_id;
                const compareBranch = repo?.commit_compare_branch || "production";
                const folder = resolveMountedRepoFolder(
                  mount.directory,
                  entry.repository_id,
                  alias,
                  mount.repositoryFolders,
                );
                if (!fs.existsSync(folder)) {
                  return {
                    alias,
                    configured_branch: entry.branch || "",
                    mode: entry.mode || "worktree",
                    exists_locally: false,
                    error: "本机目录不存在（可在 Workspace 详情页补齐仓库）",
                  };
                }

                const [branchRaw, headRaw, porcelainRaw, upstreamRaw, baseRef] = await Promise.all([
                  safeGit(folder, ["rev-parse", "--abbrev-ref", "HEAD"]),
                  safeGit(folder, ["log", "-1", "--format=%H%x1f%h%x1f%s%x1f%an%x1f%cI"]),
                  safeGit(folder, ["status", "--porcelain=v1"]),
                  safeGit(folder, ["rev-list", "--left-right", "--count", "@{u}...HEAD"]),
                  resolveBaseRef(folder, compareBranch),
                ]);

                let upstream: { ahead: number; behind: number } | null = null;
                if (upstreamRaw && upstreamRaw.trim()) {
                  const [behindStr = "0", aheadStr = "0"] = upstreamRaw.trim().split(/\s+/);
                  upstream = {
                    behind: Number.parseInt(behindStr, 10) || 0,
                    ahead: Number.parseInt(aheadStr, 10) || 0,
                  };
                }

                let commitsAhead: ReturnType<typeof parseCommits> = [];
                let diffSummary: ReturnType<typeof parseNumstat> | null = null;
                if (baseRef) {
                  const [logRaw, numstatRaw] = await Promise.all([
                    safeGit(folder, [
                      "log",
                      "--no-merges",
                      "-n",
                      "15",
                      "--format=%H%x1f%h%x1f%s%x1f%an%x1f%cI",
                      `${baseRef}..HEAD`,
                    ]),
                    safeGit(folder, ["diff", "--numstat", `${baseRef}...HEAD`]),
                  ]);
                  if (logRaw) commitsAhead = parseCommits(logRaw);
                  if (numstatRaw !== null) diffSummary = parseNumstat(numstatRaw);
                }

                const headCommit = headRaw ? parseCommits(headRaw)[0] || null : null;
                const workingTree = parsePorcelainStatus(porcelainRaw || "");
                return {
                  alias,
                  configured_branch: entry.branch || "",
                  current_branch: (branchRaw || "").trim() || "(detached)",
                  mode: entry.mode || "worktree",
                  exists_locally: true,
                  head: headCommit,
                  working_tree: workingTree,
                  upstream,
                  base_ref: baseRef || null,
                  commits_ahead_of_base: commitsAhead,
                  diff_vs_base: diffSummary,
                };
              }),
            );

            return {
              id: ws.id,
              slug: ws.slug,
              description: ws.description,
              mounted: true,
              directory: mount.directory,
              requirement: linkedReq
                ? {
                    key: linkedReq.key,
                    title: linkedReq.title,
                    content_excerpt: (linkedReq.content_md || "").slice(0, 1000),
                    acceptance_items: (linkedReq.acceptance_items ?? []).map((a) => ({
                      content: a.content,
                      checked: Boolean(a.checked_at),
                    })),
                  }
                : null,
              repositories: repoStatuses,
            };
          }),
        );

        const mountedCount = results.filter((item) => item.mounted).length;
        return {
          summary: `已读取 ${results.length} 个 Workspace 的本机 Git 状态（${mountedCount} 个已挂载本机）`,
          data: {
            workspaces: results,
          },
        };
      },
    },
    {
      name: "list_workspace_sessions",
      label: "读取本机 Agent 会话与进度摘要",
      category: "Workspaces",
      description:
        "只读工具：读取指定 Workspace 或需求关联 Workspace 在当前电脑上的 Cursor / Claude Code / Codex / OpenCode 历史会话记录及进度摘要（标题、工具、状态、最新结论、触达文件与阻塞点），用于回顾研发上下文和进度回流。",
      parameters: {
        type: "object",
        properties: {
          workspace: { type: "string", description: "可选，Workspace ID 或 slug" },
          requirement: { type: "string", description: "可选，需求 ID 或编号" },
          limit: { type: "number", description: "可选，每个 Workspace 最多返回条数，默认 10" },
        },
      },
      execute: async (args) => {
        const state = loadState();
        const limit = Math.max(1, Math.min(30, Number(args.limit) || 10));
        const { workspaces, requirement } = await resolveTargetWorkspacesForRead(apiOrigin, args);
        if (!workspaces.length) {
          return {
            summary: requirement
              ? `需求 ${requirement.key} 尚未关联 Workspace`
              : "未找到关联的 Workspace",
            data: { workspaces: [] },
          };
        }
        let totalSessions = 0;
        const items = workspaces.map((ws) => {
          const mount = state.mounts[ws.id];
          if (!mount?.directory) {
            return {
              id: ws.id,
              slug: ws.slug,
              mounted: false,
              session_count: 0,
              sessions: [],
              note: "未挂载到当前电脑，虚拟 Workspace 无本地 Agent 会话",
            };
          }
          const digests = listAgentSessionDigests(
            os.homedir(),
            {
              containerDir: mount.directory,
              workspaceFile: mount.workspaceFile,
              mountPaths: [mount.directory],
            },
            { limit },
          );
          totalSessions += digests.length;
          return {
            id: ws.id,
            slug: ws.slug,
            mounted: true,
            directory: mount.directory,
            session_count: digests.length,
            sessions: digests.map((s) => ({
              id: s.id,
              tool: s.tool,
              title: s.title,
              status: s.status || "unknown",
              updated_at: s.updatedAt || null,
              turn_count: s.turnCount,
              latest_assistant_summary: s.latestAssistantSummary,
              recent_user_requests: s.recentUserRequests,
              touched_files: s.touchedFiles,
              pending_or_blocked: s.pendingOrBlocked,
            })),
          };
        });
        return {
          summary: `共读取 ${totalSessions} 条本机 Agent 会话与进度摘要`,
          data: { total_sessions: totalSessions, workspaces: items },
        };
      },
    },
    {
      name: "get_workspace_progress_feedback",
      label: "聚合研发进度与验收对账",
      category: "Workspaces",
      description:
        "只读工具：联动聚合本机外部 Coding Agent 会话进度（Claude/Codex/Cursor/OpenCode 最新结论、触达文件与阻塞状态）、本机 Git 提交/改动文件，以及关联需求的验收项清单，用于全面回答「做到哪一步了 / 哪些验收项待补 / 外部 Agent 是否卡住」。",
      parameters: {
        type: "object",
        properties: {
          workspace: { type: "string", description: "可选，Workspace ID 或 slug" },
          requirement: { type: "string", description: "可选，需求 ID 或编号" },
        },
      },
      execute: async (args) => {
        const state = loadState();
        const [{ workspaces, requirement, allRequirements }, repositories] = await Promise.all([
          resolveTargetWorkspacesForRead(apiOrigin, args),
          fetchAllApiPages<RepositoryDto>(apiOrigin, "/api/repositories"),
        ]);
        const repoById = new Map(repositories.map((repo) => [repo.id, repo]));
        const reqById = new Map(allRequirements.map((req) => [req.id, req]));

        if (!workspaces.length) {
          return {
            summary: requirement
              ? `需求 ${requirement.key} 尚未关联 Workspace`
              : "未找到关联的 Workspace",
            data: {
              requirement: requirement
                ? {
                    id: requirement.id,
                    key: requirement.key,
                    title: requirement.title,
                    acceptance_items: (requirement.acceptance_items ?? []).map((a) => ({
                      content: a.content,
                      checked: Boolean(a.checked_at),
                    })),
                  }
                : null,
              workspaces: [],
            },
          };
        }

        const reports = await Promise.all(
          workspaces.map(async (ws) => {
            const mount = state.mounts[ws.id];
            const linkedReq = ws.requirement_id ? reqById.get(ws.requirement_id) : undefined;
            const acceptance = (linkedReq?.acceptance_items ?? []).map((a) => ({
              content: a.content,
              checked: Boolean(a.checked_at),
            }));
            if (!mount?.directory || !fs.existsSync(mount.directory)) {
              return {
                id: ws.id,
                slug: ws.slug,
                mounted: false,
                requirement: linkedReq
                  ? {
                      id: linkedReq.id,
                      key: linkedReq.key,
                      title: linkedReq.title,
                      acceptance_done: acceptance.filter((a) => a.checked).length,
                      acceptance_total: acceptance.length,
                      acceptance_items: acceptance,
                    }
                  : null,
                handoff_brief_exists: false,
                sessions: [],
                repositories: [],
              };
            }

            const digests = listAgentSessionDigests(
              os.homedir(),
              {
                containerDir: mount.directory,
                workspaceFile: mount.workspaceFile,
                mountPaths: [mount.directory],
              },
              { limit: 8 },
            );

            const repoSummaries = await Promise.all(
              (ws.repositories ?? []).map(async (entry) => {
                const repo = repoById.get(entry.repository_id);
                const alias = repo?.alias || entry.repository_id;
                const folder = resolveMountedRepoFolder(
                  mount.directory,
                  entry.repository_id,
                  alias,
                  mount.repositoryFolders,
                );
                if (!fs.existsSync(folder)) {
                  return { alias, exists_locally: false };
                }
                const [branchRaw, porcelainRaw, baseRef] = await Promise.all([
                  safeGit(folder, ["rev-parse", "--abbrev-ref", "HEAD"]),
                  safeGit(folder, ["status", "--porcelain=v1"]),
                  resolveBaseRef(folder, repo?.commit_compare_branch || "production"),
                ]);
                let commitsCount = 0;
                let changedFiles: string[] = [];
                if (baseRef) {
                  const [logRaw, nameOnlyRaw] = await Promise.all([
                    safeGit(folder, [
                      "log",
                      "--no-merges",
                      "--oneline",
                      "-n",
                      "10",
                      `${baseRef}..HEAD`,
                    ]),
                    safeGit(folder, ["diff", "--name-only", `${baseRef}...HEAD`]),
                  ]);
                  commitsCount = (logRaw || "").split(/\r?\n/).filter(Boolean).length;
                  changedFiles = (nameOnlyRaw || "").split(/\r?\n/).filter(Boolean).slice(0, 30);
                }
                const wt = parsePorcelainStatus(porcelainRaw || "");
                return {
                  alias,
                  exists_locally: true,
                  branch: (branchRaw || "").trim(),
                  base_ref: baseRef || null,
                  commits_ahead: commitsCount,
                  changed_files: changedFiles,
                  dirty_files: wt.total_dirty_files,
                };
              }),
            );

            return {
              id: ws.id,
              slug: ws.slug,
              mounted: true,
              directory: mount.directory,
              handoff_brief_exists: fs.existsSync(
                path.join(mount.directory, HANDOFF_BRIEF_FILENAME),
              ),
              requirement: linkedReq
                ? {
                    id: linkedReq.id,
                    key: linkedReq.key,
                    title: linkedReq.title,
                    acceptance_done: acceptance.filter((a) => a.checked).length,
                    acceptance_total: acceptance.length,
                    acceptance_items: acceptance,
                  }
                : null,
              blockers: digests
                .filter((d) => d.pendingOrBlocked)
                .map((d) => ({ tool: d.tool, title: d.title, reason: d.pendingOrBlocked })),
              sessions: digests.map((d) => ({
                id: d.id,
                tool: d.tool,
                title: d.title,
                status: d.status,
                updated_at: d.updatedAt,
                latest_assistant_summary: d.latestAssistantSummary,
                touched_files: d.touchedFiles,
                pending_or_blocked: d.pendingOrBlocked,
              })),
              recent_managed_runs: defaultManagedCliRunner
                .listRuns(stateDirectory(), ws.id)
                .slice(0, 5)
                .map((r) => ({
                  run_id: r.runId,
                  thread_id: r.threadId,
                  turn_index: r.turnIndex,
                  tool: r.tool,
                  tier: r.tier,
                  permission_mode: r.permissionMode,
                  status: r.status,
                  started_at: r.startedAt,
                  finished_at: r.finishedAt,
                  exit_code: r.exitCode,
                  ...(r.externalSessionId ? { external_session_id: r.externalSessionId } : {}),
                  ...(r.finalSummary ? { final_summary: r.finalSummary.slice(0, 4000) } : {}),
                  ...(r.acceptance ? { acceptance_totals: r.acceptance.totals } : {}),
                  output_tail: r.output.slice(-600),
                  ...(r.error ? { error: r.error } : {}),
                })),
              repositories: repoSummaries,
            };
          }),
        );

        return {
          summary: `已聚合 ${reports.length} 个 Workspace 的外部 Agent 会话进度、Git 改动与验收项状态`,
          data: {
            hint: "如需根据最新进度更新需求正文或验收项，请调用 propose_update_requirement 生成确认卡片。",
            workspaces: reports,
          },
        };
      },
    },
    {
      name: "propose_open_workspace_tool",
      label: "整理打开本地工具提案",
      category: "Workspaces",
      description:
        "生成「打开本地 IDE / 派发 CLI Agent」确认卡片，用户确认后在本机客户端启动 Cursor Agent、Grok Build、VS Code、IntelliJ IDEA、Codex、Claude Code、OpenCode、Antigravity 或其 CLI 终端打开指定 Workspace；对 5 款 CLI 工具（claudecode-cli / codex-cli / cursor-cli / opencode-cli / grok-cli）支持打开前自动写入 `.cwm-handoff.md` 并免复制自动注入开局提示词，或选择 `run_mode='managed'` 在本机后台托管非交互运行。",
      parameters: {
        type: "object",
        properties: {
          workspace: { type: "string", description: "必填，Workspace ID 或 slug" },
          ide: {
            type: "string",
            description:
              "可选，工具标识：cursor-agent / grok-build / grok-cli / vscode / idea / codex / codex-cli / claude / claudecode-cli / cursor-cli / opencode / opencode-cli / antigravity，留空时优先选择本机可用的默认工具（cursor-agent / grok-build / vscode）",
          },
          repository: {
            type: "string",
            description: "可选，仅打开该 Workspace 内指定仓库别名对应的子目录",
          },
          write_handoff_brief: {
            type: "boolean",
            description:
              "可选，是否在启动前向 Workspace 根目录写入 `.cwm-handoff.md` 交接简报（含需求正文、验收项与仓库画像），关联需求或使用 CLI 时默认 true",
          },
          handoff_note: {
            type: "string",
            description: "可选，附加写入交接简报的链路分析锚点或本轮开发聚焦指令",
          },
          inject_prompt: {
            type: "boolean",
            description:
              "可选，使用 CLI 工具时是否免复制自动把开局提示词/任务指令直接注入启动参数，CLI 默认 true",
          },
          run_mode: {
            type: "string",
            enum: ["interactive", "managed"],
            description:
              "可选，执行模式：interactive（交互打开，默认）或 managed（仅 CLI 工具支持，在本机后台托管执行；Claude Code / Cursor CLI 支持结构化流式、多轮续聊与统一 Git Diff 验收）",
          },
          permission_mode: {
            type: "string",
            enum: ["plan", "edit", "auto"],
            description:
              "可选，仅 run_mode='managed' 时生效：plan（只读分析）、edit（编辑代码，默认）、auto（全自动高权限，需用户显式确认）",
          },
          resume_run_id: {
            type: "string",
            description:
              "可选，仅 run_mode='managed' 时生效：指定历史托管运行的 run_id，在同一对话线程内多轮续聊",
          },
        },
        required: ["workspace"],
      },
      execute: async (args) => {
        const state = loadState();
        const [allWorkspaces, repositories] = await Promise.all([
          fetchAllApiPages<WorkspaceDto>(apiOrigin, "/api/workspaces"),
          fetchAllApiPages<RepositoryDto>(apiOrigin, "/api/repositories"),
        ]);
        const target = resolveWorkspaceStrict(
          allWorkspaces.filter((item) => !item.archived_at),
          String(args.workspace || ""),
          "打开",
        );
        const mount = state.mounts[target.id];
        if (!mount?.directory || !fs.existsSync(mount.directory)) {
          throw new Error(
            `Workspace ${target.slug} 尚未在当前电脑挂载本地副本，请先挂载到本机后再打开工具`,
          );
        }
        const availability = detectIdeAvailability(state.tools);
        const preferredDefaultIde: Ide =
          (["cursor-agent", "grok-build", "vscode"] as Ide[]).find((id) => availability[id]) ??
          "cursor-agent";
        const ide = normalizeIdeInput(String(args.ide || ""), preferredDefaultIde);
        const repoQuery = String(args.repository || "").trim();
        let repositoryId = "";
        let repositoryAlias = "";
        let targetDir = mount.directory;
        if (repoQuery) {
          const repoById = new Map(repositories.map((r) => [r.id, r]));
          const matchedMount = (target.repositories ?? []).find((entry) => {
            const repo = repoById.get(entry.repository_id);
            return (
              entry.repository_id === repoQuery ||
              (repo && repo.alias.toLowerCase() === repoQuery.toLowerCase())
            );
          });
          if (!matchedMount) {
            throw new Error(`Workspace ${target.slug} 未挂载仓库「${repoQuery}」`);
          }
          const repo = repoById.get(matchedMount.repository_id);
          repositoryId = matchedMount.repository_id;
          repositoryAlias = repo?.alias || matchedMount.repository_id;
          targetDir = resolveMountedRepoFolder(
            mount.directory,
            repositoryId,
            repositoryAlias,
            mount.repositoryFolders,
          );
          if (!fs.existsSync(targetDir)) {
            throw new Error(`仓库 ${repositoryAlias} 在本机目录尚未就绪`);
          }
        }
        const isCliTool = isManagedCliTool(ide);
        const runMode: "interactive" | "managed" =
          isCliTool && args.run_mode === "managed" ? "managed" : "interactive";
        const permissionMode =
          args.permission_mode === "plan" ||
          args.permission_mode === "edit" ||
          args.permission_mode === "auto"
            ? args.permission_mode
            : "edit";
        const resumeRunId = typeof args.resume_run_id === "string" ? args.resume_run_id.trim() : "";
        const writeHandoffBrief =
          args.write_handoff_brief === undefined
            ? Boolean((target.requirement_id || isCliTool) && !resumeRunId)
            : Boolean(args.write_handoff_brief);
        const injectPrompt =
          args.inject_prompt === undefined ? isCliTool : Boolean(args.inject_prompt && isCliTool);
        const handoffNote = typeof args.handoff_note === "string" ? args.handoff_note.trim() : "";
        const ideLabel = WORKSPACE_TOOL_LABELS[ide] || ide;
        const verb = runMode === "managed" ? "后台托管运行" : "打开";
        const title = repositoryAlias
          ? `用 ${ideLabel} ${verb} ${target.slug} / ${repositoryAlias}`
          : `用 ${ideLabel} ${verb} ${target.slug}`;
        return {
          summary: `已生成${runMode === "managed" ? "托管运行 CLI" : "打开工具"}确认卡片：${title}${writeHandoffBrief ? "（含交接简报）" : ""}`,
          data: {
            workspace_id: target.id,
            slug: target.slug,
            ide,
            run_mode: runMode,
            ...(runMode === "managed" ? { permission_mode: permissionMode } : {}),
            ...(resumeRunId ? { resume_run_id: resumeRunId } : {}),
            inject_prompt: injectPrompt,
            directory: targetDir,
            write_handoff_brief: writeHandoffBrief,
          },
          proposal: {
            intent: "open_workspace_tool",
            title,
            payload: {
              workspace_id: target.id,
              workspace_slug: target.slug,
              ide,
              run_mode: runMode,
              ...(runMode === "managed" ? { permission_mode: permissionMode } : {}),
              ...(resumeRunId ? { resume_run_id: resumeRunId } : {}),
              inject_prompt: injectPrompt,
              write_handoff_brief: writeHandoffBrief,
              ...(handoffNote ? { handoff_note: handoffNote } : {}),
              ...(repositoryId
                ? { repository_id: repositoryId, repository_alias: repositoryAlias }
                : {}),
            },
            preview: {
              workspace_slug: target.slug,
              workspace_description: target.description || "",
              ide_label: ideLabel,
              directory: targetDir,
              repository_alias: repositoryAlias,
              handoff_filename: HANDOFF_BRIEF_FILENAME,
              has_requirement: Boolean(target.requirement_id),
              is_cli_tool: isCliTool,
            },
          },
        };
      },
    },
    {
      name: "propose_archive_release",
      label: "整理归档版本提案",
      category: "Releases",
      description:
        "生成「归档发布版本」确认卡片，先实时拉取归档影响预览（受影响的需求与 Workspace 数量、版本号冻结提示与排期顺序校验），由用户确认后归档。",
      parameters: {
        type: "object",
        properties: {
          release: { type: "string", description: "必填，版本号、发布日期或版本 ID" },
        },
        required: ["release"],
      },
      execute: async (args) => {
        const releases = await fetchAllApiPages<ReleaseDto>(apiOrigin, "/api/releases");
        const target = resolveActiveReleaseStrict(releases, String(args.release || ""), "归档");
        if (!target.published_at && !target.release_date) {
          throw new Error(`版本 ${target.name} 尚未确定发布日期，无法归档`);
        }

        const previewRes = await fetch(
          `${apiOrigin}/api/releases/${encodeURIComponent(target.id)}/archive-preview`,
        );
        const archivePreview = (await previewRes.json().catch(() => ({}))) as {
          message?: string;
          name?: string;
          requirement_count?: number;
          workspace_count?: number;
          requirements?: Array<{ key: string; title: string; workspace_slug?: string }>;
        };
        if (!previewRes.ok) {
          throw new Error(
            archivePreview.message || `获取归档预览失败（HTTP ${previewRes.status}）`,
          );
        }

        let planSummary = "重新归档已发布批次，保留既有版本号。";
        if (!target.published_at) {
          const planRes = await fetch(
            `${apiOrigin}/api/releases/${encodeURIComponent(target.id)}/plan-preview?operation=publish`,
          );
          const planBody = (await planRes.json().catch(() => ({}))) as {
            message?: string;
            summary?: string;
          };
          if (!planRes.ok) {
            throw new Error(planBody.message || `当前版本暂不允许归档（HTTP ${planRes.status}）`);
          }
          planSummary = planBody.summary || "归档后版本将标记为已发布，版本号永久冻结。";
        }

        return {
          summary: `已生成归档版本 ${target.name} 确认卡片（涉及 ${archivePreview.requirement_count ?? 0} 条需求）`,
          data: {
            release_id: target.id,
            release_name: target.name,
            requirement_count: archivePreview.requirement_count ?? 0,
            workspace_count: archivePreview.workspace_count ?? 0,
          },
          proposal: {
            intent: "archive_release",
            title: `归档版本 ${target.name}`,
            payload: {
              release_id: target.id,
              release_name: target.name,
            },
            preview: {
              release_name: target.name,
              release_date: target.release_date || "",
              published: Boolean(target.published_at),
              plan_summary: planSummary,
              requirement_count: archivePreview.requirement_count ?? 0,
              workspace_count: archivePreview.workspace_count ?? 0,
              requirements: (archivePreview.requirements ?? []).slice(0, 12),
            },
          },
        };
      },
    },
    {
      name: "propose_send_notification",
      label: "整理发送群通知提案",
      category: "Releases",
      description:
        "生成「发送版本审查通知 / 推送计划通知」确认卡片：先实时拉取通知正文预览、Webhook 渠道、是否已重复发送与审查报告是否过期，由用户在卡片内核对（必要时勾选过期/重复确认）后发出。",
      parameters: {
        type: "object",
        properties: {
          release: { type: "string", description: "必填，版本号、发布日期或版本 ID" },
          kind: {
            type: "string",
            enum: ["review", "push_plan"],
            description: "必填：review（版本审查通知）或 push_plan（版本推送计划通知）",
          },
          content: {
            type: "string",
            description: "可选，仅 push_plan 可自定义覆盖通知文案；留空使用系统生成预览",
          },
        },
        required: ["release", "kind"],
      },
      execute: async (args) => {
        const kind = args.kind === "push_plan" ? "push_plan" : "review";
        const releases = await fetchAllApiPages<ReleaseDto>(apiOrigin, "/api/releases");
        const target = resolveActiveReleaseStrict(
          releases,
          String(args.release || ""),
          kind === "review" ? "发送审查通知" : "发送推送计划通知",
        );

        let previewData: {
          channel?: { platform?: string; purpose?: string };
          content?: string;
          token?: string;
          already_sent?: boolean;
          stale?: boolean;
          message?: string;
        };

        if (kind === "review") {
          if (options.previewReviewNotification) {
            previewData = await options.previewReviewNotification(target.id);
          } else {
            const res = await fetch(
              `${apiOrigin}/api/releases/${encodeURIComponent(target.id)}/review/notification-preview`,
            );
            previewData = (await res.json().catch(() => ({}))) as typeof previewData;
            if (!res.ok) {
              throw new Error(previewData.message || `获取审查通知预览失败（HTTP ${res.status}）`);
            }
          }
        } else {
          const res = await fetch(
            `${apiOrigin}/api/releases/${encodeURIComponent(target.id)}/push-plan/notification-preview`,
          );
          previewData = (await res.json().catch(() => ({}))) as typeof previewData;
          if (!res.ok) {
            throw new Error(
              previewData.message || `获取推送计划通知预览失败（HTTP ${res.status}）`,
            );
          }
        }

        const finalContent =
          kind === "push_plan" && typeof args.content === "string" && args.content.trim()
            ? args.content
            : String(previewData.content || "");
        const kindLabel = kind === "review" ? "版本审查通知" : "推送计划通知";
        const platform = previewData.channel?.platform || "";

        return {
          summary: `已生成发送${kindLabel}确认卡片（${target.name}）`,
          data: {
            kind,
            release_id: target.id,
            release_name: target.name,
            already_sent: Boolean(previewData.already_sent),
            stale: Boolean(previewData.stale),
          },
          proposal: {
            intent: "send_notification",
            title: `发送 ${target.name} ${kindLabel}`,
            payload: {
              kind,
              release_id: target.id,
              release_name: target.name,
              token: String(previewData.token || ""),
              content: finalContent,
              confirm_repeat: false,
              confirm_stale: false,
            },
            preview: {
              kind,
              kind_label: kindLabel,
              release_name: target.name,
              release_date: target.release_date || "",
              platform,
              already_sent: Boolean(previewData.already_sent),
              stale: Boolean(previewData.stale),
              content: finalContent,
            },
          },
        };
      },
    },
    {
      name: "propose_manage_repository_group",
      label: "整理管理仓库分组提案",
      category: "Repositories",
      description:
        "生成「创建 / 更新 / 删除仓库业务模块分组」确认卡片，支持设置分组名称、说明以及主要仓库（建 Workspace 模板默认勾选）与辅助仓库列表。",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["create", "update", "delete"],
            description: "操作类型：create（新建分组）、update（修改分组）、delete（删除分组）",
          },
          group: {
            type: "string",
            description: "update/delete 时必填，目标分组名称或 ID",
          },
          name: {
            type: "string",
            description: "create 时必填、update 时可选，分组名称（如 ERP价格模块）",
          },
          description: { type: "string", description: "可选，分组说明" },
          primary_repositories: {
            type: "array",
            items: { type: "string" },
            description: "可选，主要仓库别名或 ID 列表",
          },
          secondary_repositories: {
            type: "array",
            items: { type: "string" },
            description: "可选，辅助仓库别名或 ID 列表",
          },
        },
        required: ["action"],
      },
      execute: async (args) => {
        const action =
          args.action === "delete" ? "delete" : args.action === "update" ? "update" : "create";
        const [groups, repositories] = await Promise.all([
          fetchRepositoryGroups(apiOrigin),
          fetchAllApiPages<RepositoryDto>(apiOrigin, "/api/repositories"),
        ]);
        const repoById = new Map(repositories.map((r) => [r.id, r]));
        const resolveRepo = (raw: string): RepositoryDto => {
          const needle = raw.trim().toLowerCase();
          const found = repositories.find(
            (r) => r.id.toLowerCase() === needle || r.alias.toLowerCase() === needle,
          );
          if (!found) {
            throw new Error(`未找到已登记仓库「${raw}」`);
          }
          return found;
        };

        const buildMembers = (
          primaryRaw: unknown,
          secondaryRaw: unknown,
        ): Array<{ repository_id: string; alias: string; is_primary: boolean }> => {
          const map = new Map<
            string,
            { repository_id: string; alias: string; is_primary: boolean }
          >();
          if (Array.isArray(secondaryRaw)) {
            for (const raw of secondaryRaw) {
              const repo = resolveRepo(String(raw || ""));
              map.set(repo.id, { repository_id: repo.id, alias: repo.alias, is_primary: false });
            }
          }
          if (Array.isArray(primaryRaw)) {
            for (const raw of primaryRaw) {
              const repo = resolveRepo(String(raw || ""));
              map.set(repo.id, { repository_id: repo.id, alias: repo.alias, is_primary: true });
            }
          }
          return [...map.values()];
        };

        if (action === "create") {
          const name = String(args.name || "").trim();
          if (!name) throw new Error("请提供要创建的仓库分组名称");
          if (groups.some((g) => g.name.toLowerCase() === name.toLowerCase())) {
            throw new Error(`仓库分组「${name}」已存在，如需调整请使用 action='update'`);
          }
          const description = String(args.description || "").trim();
          const members = buildMembers(args.primary_repositories, args.secondary_repositories);
          return {
            summary: `已生成新建仓库分组「${name}」确认卡片（含 ${members.length} 个仓库）`,
            data: { action, name, member_count: members.length },
            proposal: {
              intent: "manage_repository_group",
              title: `新建仓库分组：${name}`,
              payload: {
                action: "create",
                name,
                description,
                members,
              },
              preview: {
                action: "create",
                member_count: members.length,
                primary_count: members.filter((m) => m.is_primary).length,
              },
            },
          };
        }

        const targetQuery = String(args.group || args.name || "").trim();
        const target = resolveRepositoryGroupStrict(
          groups,
          targetQuery,
          action === "delete" ? "删除" : "更新",
        );

        if (action === "delete") {
          return {
            summary: `已生成删除仓库分组「${target.name}」确认卡片`,
            data: { action, group_id: target.id, name: target.name },
            proposal: {
              intent: "manage_repository_group",
              title: `删除仓库分组：${target.name}`,
              payload: {
                action: "delete",
                group_id: target.id,
                name: target.name,
                description: target.description || "",
                members: [],
              },
              preview: {
                action: "delete",
                group_name: target.name,
                member_count: target.members.length,
                member_aliases: target.members.map(
                  (m) => m.alias || repoById.get(m.repository_id)?.alias || m.repository_id,
                ),
              },
            },
          };
        }

        const nextName =
          typeof args.name === "string" && args.name.trim() ? args.name.trim() : target.name;
        const nextDesc =
          args.description !== undefined
            ? String(args.description || "").trim()
            : target.description || "";
        const hasPrimaryArg = Array.isArray(args.primary_repositories);
        const hasSecondaryArg = Array.isArray(args.secondary_repositories);
        const currentMembers = target.members.map((m) => ({
          repository_id: m.repository_id,
          alias: m.alias || repoById.get(m.repository_id)?.alias || m.repository_id,
          is_primary: Boolean(m.is_primary),
        }));
        const nextMembers =
          hasPrimaryArg || hasSecondaryArg
            ? buildMembers(
                hasPrimaryArg
                  ? args.primary_repositories
                  : currentMembers.filter((m) => m.is_primary).map((m) => m.repository_id),
                hasSecondaryArg
                  ? args.secondary_repositories
                  : currentMembers.filter((m) => !m.is_primary).map((m) => m.repository_id),
              )
            : currentMembers;

        const changes: ActionDiffChange[] = [];
        if (nextName !== target.name) {
          changes.push({ field: "name", label: "分组名称", before: target.name, after: nextName });
        }
        if (nextDesc !== (target.description || "")) {
          changes.push({
            field: "description",
            label: "说明",
            before: target.description || "无",
            after: nextDesc || "无",
          });
        }
        const formatMembers = (items: typeof currentMembers) =>
          items.length
            ? items.map((m) => `${m.alias}${m.is_primary ? "（主）" : "（辅）"}`).join("、")
            : "无";
        if (formatMembers(nextMembers) !== formatMembers(currentMembers)) {
          changes.push({
            field: "members",
            label: "仓库成员",
            before: formatMembers(currentMembers),
            after: formatMembers(nextMembers),
          });
        }
        if (!changes.length) {
          throw new Error(`仓库分组「${target.name}」未检测到任何变更`);
        }

        return {
          summary: `已生成更新仓库分组「${target.name}」确认卡片（${changes.length} 项变更）`,
          data: { action, group_id: target.id, name: nextName, changes_count: changes.length },
          proposal: {
            intent: "manage_repository_group",
            title: `更新仓库分组：${target.name}`,
            payload: {
              action: "update",
              group_id: target.id,
              name: nextName,
              description: nextDesc,
              members: nextMembers,
            },
            preview: {
              action: "update",
              group_name: target.name,
              changes,
            },
          },
        };
      },
    },
  ];
}
