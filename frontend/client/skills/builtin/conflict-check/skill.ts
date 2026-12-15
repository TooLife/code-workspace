import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  analyzeRepositoryConflicts,
  FileCheckpointer,
  GRAPH_END,
  GRAPH_START,
  openTrace,
  runAgentLoop,
  runGit,
  safeRelativePath,
  StateGraph,
  type AgentTool,
  type ChatAgentStep,
  type ConflictBranchInput,
  type LoopBudget,
  type RepoConflictReport,
} from "../../../runtime/index.ts";
import { getBuiltinSkillDocument } from "../../registry.ts";
import { createLoopStepForwarder } from "../../shared-tools/loop-helpers.ts";
import {
  fetchAllSkillPages,
  resolveTargetRelease,
  type RepositorySummaryDto,
} from "../../shared-tools/target-resolver.ts";
import type {
  LoadedSkillDocument,
  RegisteredSkillHandler,
  SkillChatInvocation,
} from "../../types.ts";

type RequirementDto = {
  id: string;
  key: string;
  title: string;
  cancelled_at?: string | null;
};

type WorkspaceDto = {
  id: string;
  slug: string;
  requirement_id?: string | null;
  archived_at?: string | null;
  repositories?: Array<{ repository_id: string; branch?: string }>;
};

const MAX_DIFF_CHARS = 8_000;

function resolveLocalRepoDir(
  repoId: string,
  alias: string,
  state: ReturnType<SkillChatInvocation["loadState"]>,
  workspaces: WorkspaceDto[],
): string {
  const cloned = state.repositoryPaths?.[repoId];
  if (cloned && fs.existsSync(cloned)) return cloned;
  for (const ws of workspaces) {
    const mount = state.mounts?.[ws.id];
    if (!mount?.directory) continue;
    const byId = path.join(mount.directory, repoId);
    if (fs.existsSync(byId)) return byId;
    const byAlias = path.join(mount.directory, alias);
    if (fs.existsSync(byAlias)) return byAlias;
  }
  return "";
}

function renderDeterministicMatrix(
  releaseName: string,
  releaseDate: string | null,
  reports: RepoConflictReport[],
): string {
  const lines: string[] = [
    `### 确定性扫描矩阵（${releaseName}${releaseDate ? ` · ${releaseDate}` : ""}）`,
    "",
    "| 仓库 | 状态 | 参与分支数 | 真实合并冲突对 | 重叠文件数 | 多分支脚本/DDL | 说明 |",
    "| :--- | :--- | ---: | ---: | ---: | ---: | :--- |",
  ];
  for (const report of reports) {
    const gitConflictCount = report.pairChecks.filter((p) => p.status === "git_conflict").length;
    const statusLabel =
      report.status === "CONFLICT"
        ? "CONFLICT（冲突）"
        : report.status === "WARN"
          ? "WARN（重叠/需关注）"
          : report.status === "SKIPPED"
            ? "SKIPPED（跳过）"
            : "PASS（无冲突）";
    const note =
      report.reason ||
      (gitConflictCount > 0
        ? report.pairChecks
            .filter((p) => p.status === "git_conflict")
            .slice(0, 2)
            .map(
              (p) =>
                `\`${p.branchA}\` × \`${p.branchB}\`（${p.conflictingFiles.slice(0, 3).join(", ")}）`,
            )
            .join("；")
        : report.overlaps.length > 0
          ? `重叠：${report.overlaps
              .slice(0, 3)
              .map((o) => `\`${o.path}\``)
              .join("、")}`
          : report.scriptOverlaps.length > 0
            ? "多个分支包含 SQL/实体脚本改动"
            : "分支改动互不重叠");
    lines.push(
      `| \`${report.alias}\` | ${statusLabel} | ${report.branches.length} | ${gitConflictCount} | ${report.overlaps.length} | ${report.scriptOverlaps.length} | ${note.replaceAll("|", "\\|")} |`,
    );
  }
  return lines.join("\n");
}

function buildDiffTools(reports: RepoConflictReport[]): AgentTool[] {
  const reportByAlias = new Map(reports.map((r) => [r.alias.toLowerCase(), r]));
  return [
    {
      name: "show_branch_file_diff",
      description: "读取指定仓库中某条版本内分支相对基线分支在单个重叠文件上的 diff 片段。",
      parameters: {
        type: "object",
        properties: {
          repository: { type: "string", description: "仓库别名" },
          branch: { type: "string", description: "版本内分支名" },
          file_path: { type: "string", description: "仓库内相对文件路径" },
        },
        required: ["repository", "branch", "file_path"],
      },
      execute: async (args) => {
        const alias = String(args.repository || "").trim();
        const branch = String(args.branch || "").trim();
        const filePath = safeRelativePath(String(args.file_path || "").trim());
        const report = reportByAlias.get(alias.toLowerCase());
        if (!report || !report.repoDir) return { error: `未知或未克隆仓库：${alias}` };
        const stat = report.branches.find((b) => b.branch === branch);
        if (!stat || !stat.resolvedRef) return { error: `仓库 ${alias} 中未找到分支 ${branch}` };
        const diff = await runGit(
          report.repoDir,
          ["diff", "--unified=3", `${report.baseRef}...${stat.resolvedRef}`, "--", filePath],
          { timeoutMs: 12_000 },
        );
        return {
          repository: report.alias,
          branch: stat.branch,
          file_path: filePath,
          truncated: diff.length > MAX_DIFF_CHARS,
          diff: diff.slice(0, MAX_DIFF_CHARS),
        };
      },
    },
    {
      name: "read_branch_file",
      description: "读取指定分支上某个重叠文件的指定行范围（用于确认上下文逻辑）。",
      parameters: {
        type: "object",
        properties: {
          repository: { type: "string", description: "仓库别名" },
          branch: { type: "string", description: "分支名" },
          file_path: { type: "string", description: "相对文件路径" },
          start_line: { type: "number", description: "起始行（1-based）" },
          end_line: { type: "number", description: "结束行（1-based）" },
        },
        required: ["repository", "branch", "file_path"],
      },
      execute: async (args) => {
        const alias = String(args.repository || "").trim();
        const branch = String(args.branch || "").trim();
        const filePath = safeRelativePath(String(args.file_path || "").trim());
        const startLine = Math.max(1, Number(args.start_line) || 1);
        const endLine = Math.max(
          startLine,
          Math.min(startLine + 120, Number(args.end_line) || startLine + 80),
        );
        const report = reportByAlias.get(alias.toLowerCase());
        if (!report || !report.repoDir) return { error: `未知或未克隆仓库：${alias}` };
        const stat = report.branches.find((b) => b.branch === branch);
        if (!stat || !stat.resolvedRef) return { error: `仓库 ${alias} 中未找到分支 ${branch}` };
        const content = await runGit(report.repoDir, ["show", `${stat.resolvedRef}:${filePath}`], {
          timeoutMs: 12_000,
        });
        const lines = content.split(/\r?\n/);
        const slice = lines
          .slice(startLine - 1, endLine)
          .map((line, idx) => `${startLine + idx}: ${line}`)
          .join("\n");
        return {
          repository: report.alias,
          branch: stat.branch,
          file_path: filePath,
          total_lines: lines.length,
          content: slice.slice(0, MAX_DIFF_CHARS),
        };
      },
    },
  ];
}

export const conflictCheckSkillHandler: RegisteredSkillHandler = {
  id: "conflict-check",
  async executeFromChat(ctx: SkillChatInvocation, doc: LoadedSkillDocument) {
    const { release, candidates } = await resolveTargetRelease(ctx);
    if (!release) {
      const list = candidates
        .slice(0, 12)
        .map((rel) => `- \`${rel.name}\`${rel.release_date ? `（${rel.release_date}）` : ""}`)
        .join("\n");
      return {
        markdown: [
          "请明确指定要执行跨需求冲突预警的发布版本（可通过 `@` 引用版本，或输入版本号/发布日期）：",
          "",
          list || "- 当前暂无活跃版本。",
        ].join("\n"),
        proposals: [],
      };
    }

    type ConflictGraphState = {
      repoCount: number;
      conflictCount: number;
      warnCount: number;
      skippedCount: number;
      usageTokens: number;
      markdown: string;
    };

    let reports: RepoConflictReport[] = [];
    let matrixMd = "";
    let activeReqsCount = 0;

    const graph = new StateGraph<ConflictGraphState>("conflict-check-workflow", {
      source: {
        file: "frontend/client/skills/builtin/conflict-check/skill.ts",
        fn: "conflictCheckSkillHandler.executeFromChat",
      },
    })
      .addNode(
        "scan_git_conflicts",
        async () => {
          const scanStep: ChatAgentStep = {
            id: "skill-conflict-check-scan",
            kind: "tool",
            title: `扫描版本 ${release.name} 多需求分支重叠与预合并冲突`,
            subtitle: "Skill · conflict-check",
            tool_name: "conflict-check",
            duration_ms: 0,
            status: "running",
            summary: "正在汇总版本需求关联分支并执行只读 Git 预合并检测…",
            detail: "",
          };
          const scanStarted = Date.now();
          ctx.emitStep.start(scanStep);

          const state = ctx.loadState();
          const [allRequirements, allWorkspaces, allRepositories] = await Promise.all([
            fetchAllSkillPages<RequirementDto>(
              ctx.apiOrigin,
              "/api/requirements?include_archived=true",
            ),
            fetchAllSkillPages<WorkspaceDto>(
              ctx.apiOrigin,
              "/api/workspaces?include_archived=true",
            ),
            fetchAllSkillPages<RepositorySummaryDto>(ctx.apiOrigin, "/api/repositories"),
          ]);

          const releaseReqIds = new Set(release.requirement_ids ?? []);
          const activeReqs = allRequirements.filter(
            (req) => releaseReqIds.has(req.id) && !req.cancelled_at,
          );
          activeReqsCount = activeReqs.length;
          const activeReqMap = new Map(activeReqs.map((req) => [req.id, req]));
          const repoMap = new Map(allRepositories.map((repo) => [repo.id, repo]));
          const releaseWorkspaces = allWorkspaces.filter(
            (ws) => !ws.archived_at && ws.requirement_id && activeReqMap.has(ws.requirement_id),
          );

          const repoBranchMap = new Map<string, Map<string, ConflictBranchInput>>();
          for (const ws of releaseWorkspaces) {
            const req = ws.requirement_id ? activeReqMap.get(ws.requirement_id) : undefined;
            if (!req) continue;
            for (const entry of ws.repositories ?? []) {
              const branch = (entry.branch || "").trim();
              if (!branch) continue;
              const perRepo =
                repoBranchMap.get(entry.repository_id) ?? new Map<string, ConflictBranchInput>();
              const existing = perRepo.get(branch) ?? {
                branch,
                requirements: [],
                workspaceSlugs: [],
              };
              if (!existing.requirements.some((r) => r.id === req.id)) {
                existing.requirements.push({ id: req.id, key: req.key, title: req.title });
              }
              if (!existing.workspaceSlugs.includes(ws.slug)) {
                existing.workspaceSlugs.push(ws.slug);
              }
              perRepo.set(branch, existing);
              repoBranchMap.set(entry.repository_id, perRepo);
            }
          }

          reports = [];
          for (const [repoId, branchesByName] of repoBranchMap.entries()) {
            const repo = repoMap.get(repoId);
            const alias = repo?.alias || repoId;
            const branches = [...branchesByName.values()];
            if (branches.length < 2) {
              reports.push({
                repositoryId: repoId,
                alias,
                repoDir: "",
                baseRef: repo?.commit_compare_branch || "production",
                status: "PASS",
                branches: branches.map((b) => ({
                  branch: b.branch,
                  resolvedRef: b.branch,
                  requirements: b.requirements.map((r) => ({ key: r.key, title: r.title })),
                  changedFiles: [],
                  scriptFiles: [],
                })),
                overlaps: [],
                scriptOverlaps: [],
                pairChecks: [],
                reason: "该仓库本版本仅 1 条开发分支，无跨分支冲突",
              });
              continue;
            }
            const repoDir = resolveLocalRepoDir(repoId, alias, state, releaseWorkspaces);
            const report = await analyzeRepositoryConflicts({
              repositoryId: repoId,
              alias,
              repoDir,
              compareBranch: repo?.commit_compare_branch || "production",
              branches,
            });
            reports.push(report);
          }

          const conflictCount = reports.filter((r) => r.status === "CONFLICT").length;
          const warnCount = reports.filter((r) => r.status === "WARN").length;
          const skippedCount = reports.filter((r) => r.status === "SKIPPED").length;

          ctx.emitStep.done({
            ...scanStep,
            duration_ms: Math.max(1, Date.now() - scanStarted),
            status: "completed",
            summary: `已扫描 ${reports.length} 个仓库：${conflictCount} 个冲突、${warnCount} 个重叠预警、${skippedCount} 个跳过`,
            detail: JSON.stringify(
              reports.map((r) => ({
                alias: r.alias,
                status: r.status,
                branches: r.branches.length,
                overlaps: r.overlaps.length,
                conflicts: r.pairChecks.filter((p) => p.status === "git_conflict").length,
              })),
              null,
              2,
            ),
          });

          matrixMd = renderDeterministicMatrix(release.name, release.release_date, reports);
          return {
            repoCount: reports.length,
            conflictCount,
            warnCount,
            skippedCount,
          };
        },
        {
          label: "确定性 Git diff 与 merge-tree 冲突扫描",
          role: "workflow",
          source: {
            file: "frontend/client/runtime/reviews/conflict-check.ts",
            fn: "analyzeRepositoryConflicts",
          },
        },
      )
      .addNode(
        "fast_pass_report",
        (graphState) => {
          if (graphState.repoCount === 0) {
            return {
              markdown: `版本 **${release.name}** 当前共有 ${activeReqsCount} 条有效需求，但尚未在关联 Workspace 中挂载任何分支，暂无可检测的跨分支冲突。`,
            };
          }
          const verdict = graphState.skippedCount
            ? `版本 **${release.name}** 已就绪仓库均未发现跨分支冲突或文件重叠，但有 **${graphState.skippedCount}** 个仓库尚未在当前电脑克隆（已跳过）。`
            : `版本 **${release.name}** 跨需求冲突预警通过（**PASS**）：所有多分支仓库均无文本冲突、无同文件重叠改动、无多分支脚本竞争。`;
          return { markdown: [verdict, "", matrixMd].join("\n") };
        },
        {
          label: "零冲突确定性快速 PASS（免 LLM 消耗）",
          role: "workflow",
          source: {
            file: "frontend/client/skills/builtin/conflict-check/skill.ts",
            fn: "conflictCheckSkillHandler.fast_pass_report",
          },
        },
      )
      .addNode(
        "ai_semantic_review",
        async () => {
          const state = ctx.loadState();
          const coordinatorSettings =
            ctx.resolveSettingsForRole?.("coordinator").settings ?? ctx.settings;
          const trace = openTrace(
            path.join(
              ctx.home,
              "reviews",
              "conflict-check",
              `${release.id}-${randomUUID().slice(0, 8)}`,
            ),
            [ctx.home, state.root].filter(Boolean),
          );
          const budget: LoopBudget = {
            tokens: 0,
            deadline: Date.now() + (doc.manifest.budget.timeoutMs ?? 180_000),
            reserveMs: 30_000,
            toolRounds: 0,
            maxTokens: doc.manifest.budget.maxTokens ?? 120_000,
            maxToolRounds: doc.manifest.budget.maxRounds ?? 16,
          };
          const skippedRepos = reports.filter((r) => r.status === "SKIPPED");
          const userPrompt = JSON.stringify(
            {
              release: {
                id: release.id,
                name: release.name,
                release_date: release.release_date,
                activeRequirementCount: activeReqsCount,
              },
              riskyRepositories: reports
                .filter((r) => r.status === "CONFLICT" || r.status === "WARN")
                .map((r) => ({
                  alias: r.alias,
                  status: r.status,
                  baseRef: r.baseRef,
                  branches: r.branches.map((b) => ({
                    branch: b.branch,
                    requirements: b.requirements,
                    changedFilesCount: b.changedFiles.length,
                    scriptFiles: b.scriptFiles,
                    ...(b.error ? { error: b.error } : {}),
                  })),
                  overlaps: r.overlaps.slice(0, 30),
                  scriptOverlaps: r.scriptOverlaps.slice(0, 20),
                  pairChecks: r.pairChecks.filter((p) => p.status !== "clean"),
                })),
              skippedRepositories: skippedRepos.map((r) => ({ alias: r.alias, reason: r.reason })),
            },
            null,
            2,
          );
          const onStep = createLoopStepForwarder(ctx.emitStep, {
            idPrefix: "skill-conflict-step",
            subtitle: "Skill · conflict-check",
            title: (_name, args) =>
              `抽查重叠改动：${String(args.repository || "")}/${
                String(args.file_path || "")
                  .split("/")
                  .at(-1) || ""
              }`,
            summary: (_name, args) => `${String(args.branch || "")}`,
            detailMaxChars: 2500,
            includeArgsInDetail: false,
          });
          const outcome = await runAgentLoop({
            settings: coordinatorSettings,
            system: doc.prompt || getBuiltinSkillDocument("conflict-check").prompt,
            user: userPrompt,
            tools: buildDiffTools(reports),
            budget,
            trace: trace.write,
            recorder: ctx.recorder,
            agentMeta: {
              agentId: "skill:conflict-check",
              role: "supervisor",
              ...(ctx.parentAgentId ? { parentAgentId: ctx.parentAgentId } : {}),
            },
            onStep,
            onContentDelta: ctx.onTextDelta,
            streamResponses: true,
            doomLoopGuard: true,
            signal: ctx.signal,
          });
          const markdown = [
            outcome.content.trim() || `已完成版本 **${release.name}** 的跨需求冲突预警扫描。`,
            "",
            "---",
            "",
            matrixMd,
          ].join("\n");
          return { markdown, usageTokens: budget.tokens };
        },
        {
          label: "AI 语义冲突抽查与合并顺序建议",
          role: "supervisor",
          source: {
            file: "frontend/client/skills/builtin/conflict-check/skill.ts",
            fn: "conflictCheckSkillHandler.ai_semantic_review",
          },
        },
      )
      .addEdge(GRAPH_START, "scan_git_conflicts")
      .addConditionalEdges(
        "scan_git_conflicts",
        (graphState) =>
          graphState.conflictCount === 0 && graphState.warnCount === 0
            ? { next: "fast_pass_report", label: "零冲突/重叠 → 确定性短路 PASS" }
            : {
                next: "ai_semantic_review",
                label: `检出 ${graphState.conflictCount} 冲突/${graphState.warnCount} 重叠 → AI 语义复核`,
              },
        {
          fast_pass_report: "fast_pass_report",
          ai_semantic_review: "ai_semantic_review",
        },
      )
      .addEdge("fast_pass_report", GRAPH_END)
      .addEdge("ai_semantic_review", GRAPH_END);

    const graphResult = await graph.invoke(
      {
        repoCount: 0,
        conflictCount: 0,
        warnCount: 0,
        skippedCount: 0,
        usageTokens: 0,
        markdown: "",
      },
      {
        threadId: `conflict-check-${release.id}-${randomUUID().slice(0, 6)}`,
        checkpointer: new FileCheckpointer<ConflictGraphState>(ctx.home),
        recorder: ctx.recorder,
        agentId: "skill:conflict-check",
        parentAgentId: ctx.parentAgentId,
        signal: ctx.signal,
      },
    );

    return {
      markdown: graphResult.state.markdown,
      proposals: [],
      ...(graphResult.state.usageTokens ? { usageTokens: graphResult.state.usageTokens } : {}),
      data: { releaseId: release.id, reports, threadId: graphResult.threadId },
    };
  },
};
