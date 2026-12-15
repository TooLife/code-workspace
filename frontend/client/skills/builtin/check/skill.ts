import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  EvidenceLedger,
  FileCheckpointer,
  GRAPH_END,
  GRAPH_START,
  inspectWorkspaceDelivery,
  locateSearchableRepos,
  openTrace,
  parsePredevAnalysisJson,
  readWorkspaceFileDiff,
  runAgentLoop,
  runGroundedReflection,
  StateGraph,
  type AgentTool,
  type ChatAgentStep,
  type CheckRepoTarget,
  type EvidenceVerificationReport,
  type LoopBudget,
  type RepoCatalogEntry,
  type WorkspaceRepoMount,
} from "../../../runtime/index.ts";
import { getBuiltinSkillDocument } from "../../registry.ts";
import { createCoordinatorSearchTools } from "../../shared-tools/code-search-tools.ts";
import { createLoopStepForwarder } from "../../shared-tools/loop-helpers.ts";
import {
  fetchAllSkillPages,
  type RepositorySummaryDto,
} from "../../shared-tools/target-resolver.ts";
import type {
  LoadedSkillDocument,
  RegisteredSkillHandler,
  SkillChatInvocation,
} from "../../types.ts";

type WorkspaceDto = {
  id: string;
  slug: string;
  description?: string;
  kind?: string;
  requirement_id?: string | null;
  archived_at?: string | null;
  repositories?: Array<{
    repository_id: string;
    branch?: string;
    from_ref?: string;
    mode?: string;
    subpath?: string;
  }>;
};

type RequirementDto = {
  id: string;
  key: string;
  title: string;
  content_md?: string;
  predev_analysis_json?: string;
  cancelled_at?: string | null;
  acceptance_items?: Array<{ content: string; checked_at?: string | null }>;
};

function resolveTargetWorkspace(options: {
  workspaces: WorkspaceDto[];
  requirements: RequirementDto[];
  mounts: Record<
    string,
    { directory?: string; repositoryFolders?: Record<string, string> } | undefined
  >;
  ctx: SkillChatInvocation;
}): { workspace: WorkspaceDto | null; requirement: RequirementDto | null } {
  const activeWs = options.workspaces.filter((ws) => !ws.archived_at);
  const reqById = new Map(options.requirements.map((r) => [r.id, r]));

  const matchWorkspace = (needle: string): WorkspaceDto | undefined => {
    const low = needle.trim().toLowerCase();
    if (!low) return undefined;
    return (
      activeWs.find((ws) => ws.id.toLowerCase() === low) ||
      activeWs.find((ws) => ws.slug.toLowerCase() === low) ||
      activeWs.find((ws) => (ws.description || "").trim().toLowerCase() === low)
    );
  };

  const matchRequirement = (needle: string): RequirementDto | undefined => {
    const low = needle.trim().toLowerCase();
    if (!low) return undefined;
    const norm = low.replace(/^#/, "");
    return options.requirements.find(
      (req) =>
        !req.cancelled_at &&
        (req.id.toLowerCase() === low ||
          req.key.toLowerCase() === low ||
          req.key.replace(/^#/, "").toLowerCase() === norm ||
          req.title.trim().toLowerCase() === low),
    );
  };

  const paramWs =
    typeof options.ctx.params?.workspace === "string"
      ? options.ctx.params.workspace
      : typeof options.ctx.params?.workspace_id === "string"
        ? options.ctx.params.workspace_id
        : "";
  const wsMention = options.ctx.mentions.find((m) => m.type === "workspace");
  for (const candidate of [wsMention?.id, wsMention?.label, paramWs]) {
    if (!candidate) continue;
    const ws = matchWorkspace(candidate);
    if (ws) {
      return {
        workspace: ws,
        requirement: ws.requirement_id ? (reqById.get(ws.requirement_id) ?? null) : null,
      };
    }
  }

  const paramReq =
    typeof options.ctx.params?.requirement === "string"
      ? options.ctx.params.requirement
      : typeof options.ctx.params?.requirement_id === "string"
        ? options.ctx.params.requirement_id
        : "";
  const reqMention = options.ctx.mentions.find((m) => m.type === "requirement");
  const keyMatch = options.ctx.userMessage.match(/(?:#\d+|D-\d+|DRAFT-\d+)/i)?.[0] || "";
  for (const candidate of [reqMention?.id, reqMention?.label, paramReq, keyMatch]) {
    if (!candidate) continue;
    const req = matchRequirement(candidate);
    if (req) {
      const linked = activeWs.filter((ws) => ws.requirement_id === req.id);
      // Prefer a locally mounted workspace when multiple workspaces exist
      const mounted = linked.find((ws) => {
        const dir = options.mounts[ws.id]?.directory;
        return Boolean(dir && fs.existsSync(dir));
      });
      return { workspace: mounted || linked[0] || null, requirement: req };
    }
  }

  const msgLow = options.ctx.userMessage.toLowerCase();
  const byText = activeWs
    .slice()
    .sort((a, b) => b.slug.length - a.slug.length)
    .find((ws) => msgLow.includes(ws.slug.toLowerCase()));
  if (byText) {
    return {
      workspace: byText,
      requirement: byText.requirement_id ? (reqById.get(byText.requirement_id) ?? null) : null,
    };
  }

  return { workspace: null, requirement: null };
}

function resolveRepoFolder(
  containerDir: string,
  repoId: string,
  alias: string,
  repositoryFolders?: Record<string, string>,
): string {
  const mapped = repositoryFolders?.[repoId]?.trim();
  if (mapped) {
    const resolvedMapped = path.isAbsolute(mapped) ? mapped : path.join(containerDir, mapped);
    if (fs.existsSync(resolvedMapped)) return resolvedMapped;
  }
  const aliasDir = path.join(containerDir, alias);
  if (fs.existsSync(aliasDir)) return aliasDir;
  const idDir = path.join(containerDir, repoId);
  if (fs.existsSync(idDir)) return idDir;
  return aliasDir;
}

export const checkSkillHandler: RegisteredSkillHandler = {
  id: "check",
  async executeFromChat(ctx: SkillChatInvocation, doc: LoadedSkillDocument) {
    const [allWorkspaces, allRequirements, allRepositories] = await Promise.all([
      fetchAllSkillPages<WorkspaceDto>(ctx.apiOrigin, "/api/workspaces"),
      fetchAllSkillPages<RequirementDto>(ctx.apiOrigin, "/api/requirements?include_archived=true"),
      fetchAllSkillPages<RepositorySummaryDto>(ctx.apiOrigin, "/api/repositories"),
    ]);

    const state = ctx.loadState();
    const { workspace, requirement } = resolveTargetWorkspace({
      workspaces: allWorkspaces,
      requirements: allRequirements,
      mounts: state.mounts || {},
      ctx,
    });

    if (!workspace) {
      const mountedList = allWorkspaces
        .filter((ws) => !ws.archived_at && state.mounts?.[ws.id]?.directory)
        .slice(0, 10)
        .map((ws) => `- \`${ws.slug}\`${ws.description ? `（${ws.description}）` : ""}`)
        .join("\n");
      return {
        markdown: [
          requirement
            ? `需求 **${requirement.key} ${requirement.title}** 尚未关联任何 Workspace，无法执行交付前 Diff 验收。请先创建并挂载本地 Workspace。`
            : "请指定要执行交付验收的 `@Workspace` 或 `@需求`（例如 `/check @requirement-35100` 或 `/check @#35100`）：",
          "",
          mountedList || "- 当前电脑暂无已挂载的活跃本地 Workspace。",
        ].join("\n"),
        proposals: [],
      };
    }

    const mount = state.mounts?.[workspace.id];
    if (!mount?.directory || !fs.existsSync(mount.directory)) {
      return {
        markdown: `Workspace **\`${workspace.slug}\`** 当前为虚拟登记或尚未挂载到本机电脑，无法读取真实多仓 Git Diff。请先前往 [Workspace 详情](/workspaces/${workspace.id}) 执行「挂载到本机」后再运行 \`/check\`。`,
        proposals: [],
      };
    }

    const prepStep: ChatAgentStep = {
      id: "skill-check-inspect",
      kind: "tool",
      title: `体检 ${workspace.slug} 本机多仓 Diff 与交付风险`,
      subtitle: "Skill · check",
      tool_name: "check",
      duration_ms: 0,
      status: "running",
      summary: "正在执行只读 Git 扫描（分支提交、净变更文件、未提交改动、DDL 与测试覆盖信号）…",
      detail: "",
    };
    const prepStarted = Date.now();
    ctx.emitStep.start(prepStep);

    const repoById = new Map(allRepositories.map((r) => [r.id, r]));
    const repoTargets: CheckRepoTarget[] = [];
    const wsMounts: WorkspaceRepoMount[] = [];
    const catalogEntries: RepoCatalogEntry[] = [];

    for (const entry of workspace.repositories ?? []) {
      const repo = repoById.get(entry.repository_id);
      if (!repo) continue;
      const folderPath = resolveRepoFolder(
        mount.directory,
        repo.id,
        repo.alias,
        mount.repositoryFolders,
      );
      repoTargets.push({
        repositoryId: repo.id,
        alias: repo.alias,
        folderPath,
        branch: entry.branch || "",
        fromRef: entry.from_ref || "",
        compareBranch: repo.commit_compare_branch || "production",
      });
      if (fs.existsSync(folderPath)) {
        wsMounts.push({
          repositoryId: repo.id,
          alias: repo.alias,
          directory: folderPath,
          branch: entry.branch || "",
        });
      }
      catalogEntries.push({
        id: repo.id,
        alias: repo.alias,
        remoteUrl: repo.remote_url,
        subpath: entry.subpath || repo.subpath || "",
        commitCompareBranch: repo.commit_compare_branch || "production",
        aiSummaryJson: repo.ai_summary_json || "",
      });
    }

    const [inspection, { readyRepos, missingRepos }] = await Promise.all([
      inspectWorkspaceDelivery(repoTargets),
      locateSearchableRepos({
        repositories: catalogEntries,
        repositoryPaths: state.repositoryPaths || {},
        localRoot: state.root,
        workspaceMounts: wsMounts,
      }),
    ]);

    ctx.emitStep.done({
      ...prepStep,
      duration_ms: Math.max(1, Date.now() - prepStarted),
      status: "completed",
      summary: `已体检 ${inspection.totals.readyRepos}/${inspection.totals.repos} 仓：${inspection.totals.commits} 提交 · ${inspection.totals.changedFiles} 变更文件（+${inspection.totals.insertions}/-${inspection.totals.deletions}）· ${inspection.totals.dirtyFiles} 未提交文件`,
      detail: JSON.stringify(
        {
          workspace: workspace.slug,
          requirement: requirement ? `${requirement.key} ${requirement.title}` : null,
          totals: inspection.totals,
          repos: inspection.repos.map((r) => ({
            alias: r.alias,
            branch: r.branch,
            compareRef: r.compareRef,
            commits: r.aheadCommits.length,
            changedFiles: r.changedFiles.length,
            dirtyFiles: r.dirtyFiles.length,
            behindBaseCount: r.behindBaseCount,
            ddlFiles: r.riskSummary.ddlFiles,
            testFiles: r.riskSummary.testFiles,
          })),
        },
        null,
        2,
      ),
    });

    // Zero-token fast path when no repo has any commits or working tree edits
    if (inspection.totals.changedFiles === 0 && inspection.totals.commits === 0) {
      const pendingAcc = (requirement?.acceptance_items ?? [])
        .map((item, idx) => `${idx + 1}. [ ] ${item.content}`)
        .join("\n");
      return {
        markdown: [
          `## 1. 交付总评与阻断项`,
          `- **结论**：存在阻断项（当前 Workspace \`${workspace.slug}\` 相对基线尚无任何已提交或未提交代码改动）。`,
          "",
          `## 4. 完成与未验证账本（Completion Ledger）`,
          "1. **已完成**：已只读扫描本机挂载仓库，确认工作树干净且相对基线无差异。",
          "2. **未验证项**：需求功能实现与全部验证命令尚未开始。",
          ...(pendingAcc ? ["", "### 待覆盖的需求验收项", pendingAcc] : []),
        ].join("\n"),
        proposals: [],
        data: { workspaceId: workspace.id, totals: inspection.totals, zeroDiffFastPath: true },
      };
    }

    const coordinatorSettings =
      ctx.resolveSettingsForRole?.("coordinator").settings ?? ctx.settings;
    const ledger = new EvidenceLedger();
    const trace = openTrace(
      path.join(ctx.home, "reviews", "check", `${workspace.id}-${randomUUID().slice(0, 8)}`),
      [ctx.home, state.root].filter(Boolean),
    );
    const budget: LoopBudget = {
      tokens: 0,
      deadline: Date.now() + (doc.manifest.budget.timeoutMs ?? 220_000),
      reserveMs: 40_000,
      toolRounds: 0,
      maxTokens: doc.manifest.budget.maxTokens ?? 240_000,
      maxToolRounds: doc.manifest.budget.maxRounds ?? 28,
    };

    const inspectedByAlias = new Map(inspection.repos.map((r) => [r.alias.toLowerCase(), r]));
    const diffTool: AgentTool = {
      name: "show_workspace_file_diff",
      description:
        "读取本机 Workspace 指定仓库中单个文件的真实统一 Diff（自动合并相对基线分支的提交改动与工作树未提交改动，单次上限 10KB）。",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          repo: { type: "string", description: "仓库别名" },
          path: { type: "string", description: "仓库内相对文件路径" },
        },
        required: ["repo", "path"],
      },
      source: {
        file: "frontend/client/skills/builtin/check/skill.ts",
        fn: "show_workspace_file_diff",
      },
      execute: async (args) => {
        const repoAlias = String(args.repo || "").trim();
        const filePath = String(args.path || "").trim();
        const repoInfo = inspectedByAlias.get(repoAlias.toLowerCase());
        if (!repoInfo || !repoInfo.exists || !repoInfo.isGitRepo) {
          throw new Error(
            `仓库「${repoAlias}」未挂载或不是有效 Git 目录，可用仓库：${inspection.repos.map((r) => r.alias).join("、")}`,
          );
        }
        const result = await readWorkspaceFileDiff({
          folderPath: repoInfo.folderPath,
          filePath,
          compareRef: repoInfo.compareRef || undefined,
        });
        ledger.record({
          repo: repoInfo.alias,
          path: result.path,
          source: "slice",
        });
        return {
          repo: repoInfo.alias,
          branch: repoInfo.branch,
          compareRef: repoInfo.compareRef,
          ...result,
        };
      },
    };

    const tools: AgentTool[] = [
      diffTool,
      ...createCoordinatorSearchTools({ readyRepos, missingRepos, ledger }),
    ];

    const predevStructured = requirement?.predev_analysis_json
      ? parsePredevAnalysisJson(requirement.predev_analysis_json)
      : null;

    const userPrompt = JSON.stringify(
      {
        workspace: {
          id: workspace.id,
          slug: workspace.slug,
          description: workspace.description || "",
          directory: mount.directory,
        },
        userFocus: ctx.userMessage.replace(/^\/check(?:\s+|$)/i, "").trim(),
        requirement: requirement
          ? {
              key: requirement.key,
              title: requirement.title,
              content_md: (requirement.content_md || "").slice(0, 4000),
              acceptance_items: (requirement.acceptance_items ?? []).map((item) => ({
                content: item.content,
                checked: Boolean(item.checked_at),
              })),
              ...(predevStructured
                ? {
                    predev_risk_alerts: predevStructured.risk_alerts.slice(0, 8),
                    predev_contracts_and_order: predevStructured.contracts_and_order.slice(0, 8),
                    predev_clarifications: predevStructured.clarification_questions.slice(0, 8),
                  }
                : {}),
            }
          : null,
        deliveryInspection: {
          totals: inspection.totals,
          repos: inspection.repos.map((repo) => ({
            alias: repo.alias,
            branch: repo.branch,
            headSha: repo.headSha,
            compareRef: repo.compareRef,
            behindBaseCount: repo.behindBaseCount,
            warning: repo.warning || null,
            aheadCommits: repo.aheadCommits,
            dirtyFiles: repo.dirtyFiles,
            riskSummary: repo.riskSummary,
            changedFiles: repo.changedFiles.slice(0, 60),
            changedFilesTruncated: repo.changedFiles.length > 60,
          })),
        },
      },
      null,
      2,
    );

    const onStep = createLoopStepForwarder(ctx.emitStep, {
      idPrefix: "skill-check-step",
      subtitle: "Skill · check",
      title: (name, args) =>
        name === "show_workspace_file_diff"
          ? `审阅 Diff：${String(args.repo || "")}/${
              String(args.path || "")
                .split("/")
                .at(-1) || ""
            }`
          : `调用工具：${name}`,
      summary: (_name, args) => JSON.stringify(args).slice(0, 140),
      detailMaxChars: 2500,
      includeArgsInDetail: false,
    });

    type CheckGraphState = {
      rawBody: string;
      cleanedBody: string;
      verification?: EvidenceVerificationReport;
      reflectionsRun: number;
      markdown: string;
    };

    const graph = new StateGraph<CheckGraphState>("workspace-check-workflow", {
      source: {
        file: "frontend/client/skills/builtin/check/skill.ts",
        fn: "checkSkillHandler.executeFromChat",
      },
    })
      .addNode(
        "supervisor_check",
        async () => {
          const outcome = await runAgentLoop({
            settings: coordinatorSettings,
            system: doc.prompt || getBuiltinSkillDocument("check").prompt,
            user: userPrompt,
            tools,
            budget,
            trace: trace.write,
            recorder: ctx.recorder,
            agentMeta: {
              agentId: "skill:check",
              role: "supervisor",
              ...(ctx.parentAgentId ? { parentAgentId: ctx.parentAgentId } : {}),
            },
            onStep,
            onContentDelta: ctx.onTextDelta,
            streamResponses: true,
            doomLoopGuard: true,
            signal: ctx.signal,
          });
          return {
            rawBody: outcome.content.trim() || `已完成 Workspace \`${workspace.slug}\` 交付验收。`,
          };
        },
        {
          label: "Supervisor 审阅多仓 Diff 与验收项覆盖",
          role: "supervisor",
          source: {
            file: "frontend/client/skills/builtin/check/skill.ts",
            fn: "checkSkillHandler.supervisor_check",
          },
        },
      )
      .addNode(
        "critic_reflect",
        async (graphState) => {
          const reflected = await runGroundedReflection({
            draftMarkdown: graphState.rawBody,
            ledger,
            readyRepos,
            settings: coordinatorSettings,
            question: `验收审查 Workspace ${workspace.slug} 的代码改动与需求覆盖情况`,
            budget,
            maxReflections: 1,
            recorder: ctx.recorder,
            agentId: "critic:check",
            parentAgentId: "skill:check",
            signal: ctx.signal,
          });
          return {
            cleanedBody: reflected.markdown.trim(),
            verification: reflected.verification,
            reflectionsRun: reflected.reflectionsRun,
          };
        },
        {
          label: "Critic 证据坐标核验",
          role: "critic",
          source: {
            file: "frontend/client/runtime/ai/reflection.ts",
            fn: "runGroundedReflection",
          },
        },
      )
      .addNode(
        "finalize_check",
        (graphState) => {
          const verification =
            graphState.verification ??
            ledger.verifyMarkdownCitations(graphState.rawBody, readyRepos);
          const footer = [
            "---",
            "",
            "### 本机多仓交付体检摘要",
            `- **目标 Workspace**：\`${workspace.slug}\`${requirement ? `（关联需求 \`${requirement.key}\` ${requirement.title}）` : ""}`,
            `- **变更规模**：${inspection.totals.changedRepos}/${inspection.totals.readyRepos} 仓有改动 · ${inspection.totals.commits} 提交 · ${inspection.totals.changedFiles} 文件（+${inspection.totals.insertions} / -${inspection.totals.deletions}）${inspection.totals.dirtyFiles > 0 ? ` · **${inspection.totals.dirtyFiles} 个未提交文件**` : ""}`,
            `- **结构信号**：DDL/迁移脚本 ${inspection.totals.ddlFiles} 个 · 测试文件变动 ${inspection.totals.testFiles} 个`,
            `- **审查取证**：实读 ${verification.touchedRepos.length} 仓 / ${verification.touchedFilesCount} 文件，坐标核验通过 ${verification.verifiedCount}/${verification.totalRefsChecked} 处。`,
          ];
          if (verification.unverifiedRefs.length) {
            footer.push(
              `- **未核实坐标提示**：${verification.unverifiedRefs
                .slice(0, 6)
                .map((item) => `${item.raw}（${item.reason}）`)
                .join("；")}`,
            );
          }
          return {
            markdown: [graphState.cleanedBody || graphState.rawBody, "", ...footer].join("\n"),
          };
        },
        {
          label: "输出交付验收终稿与体检摘要",
          role: "workflow",
          source: {
            file: "frontend/client/skills/builtin/check/skill.ts",
            fn: "checkSkillHandler.finalize_check",
          },
        },
      )
      .addEdge(GRAPH_START, "supervisor_check")
      .addEdge("supervisor_check", "critic_reflect", "进入 Critic 证据核验")
      .addEdge("critic_reflect", "finalize_check")
      .addEdge("finalize_check", GRAPH_END);

    const result = await graph.invoke(
      { rawBody: "", cleanedBody: "", reflectionsRun: 0, markdown: "" },
      {
        threadId: `check-${workspace.id}-${randomUUID().slice(0, 6)}`,
        checkpointer: new FileCheckpointer<CheckGraphState>(ctx.home),
        recorder: ctx.recorder,
        agentId: "skill:check",
        parentAgentId: ctx.parentAgentId,
        signal: ctx.signal,
      },
    );

    return {
      markdown: result.state.markdown,
      proposals: [],
      usageTokens: budget.tokens,
      data: {
        workspaceId: workspace.id,
        workspaceSlug: workspace.slug,
        requirementKey: requirement?.key ?? null,
        totals: inspection.totals,
        verification: result.state.verification,
      },
    };
  },
};
