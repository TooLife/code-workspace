import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  EvidenceLedger,
  FileCheckpointer,
  GRAPH_END,
  GRAPH_START,
  HANDOFF_BRIEF_FILENAME,
  isManagedCliTool,
  locateSearchableRepos,
  normalizeRelPath,
  openTrace,
  runAgentLoop,
  runGroundedReflection,
  StateGraph,
  tryGit,
  type AgentTool,
  type ChatActionProposal,
  type ChatAgentStep,
  type EvidenceVerificationReport,
  type Ide,
  type LoopBudget,
} from "../../../runtime/index.ts";
import { getBuiltinSkillDocument } from "../../registry.ts";
import { createCoordinatorSearchTools } from "../../shared-tools/code-search-tools.ts";
import { createLoopStepForwarder } from "../../shared-tools/loop-helpers.ts";
import { buildReadonlyMcpTools } from "../../shared-tools/readonly-mcp-tools.ts";
import { fetchAllSkillPages, resolveCodeSearchScope } from "../../shared-tools/target-resolver.ts";
import type {
  LoadedSkillDocument,
  RegisteredSkillHandler,
  SkillChatInvocation,
} from "../../types.ts";
import { createAnalyzeReposBatchTool } from "../code-search/repo-worker.ts";

type WorkspaceDto = {
  id: string;
  slug: string;
  description?: string;
  requirement_id?: string | null;
  archived_at?: string | null;
};

const PREFERRED_HANDOFF_TOOLS: Array<{ ide: Ide; label: string }> = [
  { ide: "claudecode-cli", label: "Claude Code CLI" },
  { ide: "cursor-cli", label: "Cursor Agent CLI" },
  { ide: "codex-cli", label: "Codex CLI" },
  { ide: "cursor", label: "Cursor" },
  { ide: "vscode", label: "VS Code" },
];

function pickPreferredTool(toolsConfig: Record<string, string> | undefined): {
  ide: Ide;
  label: string;
} {
  if (toolsConfig) {
    for (const candidate of PREFERRED_HANDOFF_TOOLS) {
      if (toolsConfig[candidate.ide]?.trim()) return candidate;
    }
  }
  return PREFERRED_HANDOFF_TOOLS[0]!;
}

function extractHuntHandoff(markdown: string): {
  cleaned: string;
  rootCause: string;
  fixPlan: string;
  verifyCommand: string;
} {
  const match = markdown.match(/<!--\s*hunt-handoff:\s*(\{[\s\S]*?\})\s*-->/i);
  const cleaned = markdown.replace(/<!--\s*hunt-handoff:\s*\{[\s\S]*?\}\s*-->/gi, "").trim();
  if (match?.[1]) {
    try {
      const parsed = JSON.parse(match[1]) as Record<string, unknown>;
      return {
        cleaned,
        rootCause: typeof parsed.rootCause === "string" ? parsed.rootCause.trim() : "",
        fixPlan: typeof parsed.fixPlan === "string" ? parsed.fixPlan.trim() : "",
        verifyCommand: typeof parsed.verifyCommand === "string" ? parsed.verifyCommand.trim() : "",
      };
    } catch {
      // fall through
    }
  }
  const firstHeading = cleaned.match(/##\s*1\.\s*一句话根因结论[\r\n]+([\s\S]*?)(?=\n##\s|$)/);
  return {
    cleaned,
    rootCause: firstHeading?.[1]?.replace(/\s+/g, " ").trim().slice(0, 320) || "",
    fixPlan: "",
    verifyCommand: "",
  };
}

export const huntSkillHandler: RegisteredSkillHandler = {
  id: "hunt",
  async executeFromChat(ctx: SkillChatInvocation, doc: LoadedSkillDocument) {
    const question =
      (typeof ctx.params?.query === "string" && ctx.params.query.trim()) ||
      ctx.userMessage.replace(/^\/hunt(?:\s+|$)/i, "").trim();
    if (!question) {
      return {
        markdown:
          "请描述要排查的报错信息、堆栈、异常现象或回归场景（可选用 `@仓库` / `@Workspace` / `@需求` 缩小范围），例如：\n\n`/hunt @supply-goods-ms 销售品申请提交时报错 Table erp2basedata.bas_org_goods doesn't exist`",
        proposals: [],
      };
    }

    const prepStep: ChatAgentStep = {
      id: "skill-hunt-prep",
      kind: "tool",
      title: "定位排查范围、本机仓库与只读 MCP",
      subtitle: "Skill · hunt",
      tool_name: "hunt",
      duration_ms: 0,
      status: "running",
      summary: "正在解析涉及仓库、刷新源仓远端基线并检查可用只读 MCP 工具…",
      detail: "",
    };
    const prepStarted = Date.now();
    ctx.emitStep.start(prepStep);

    const state = ctx.loadState();
    const [scope, readonlyMcp] = await Promise.all([
      resolveCodeSearchScope(ctx),
      buildReadonlyMcpTools({
        state,
        selectors: ["mcp:*"],
        sourceFile: "frontend/client/skills/builtin/hunt/skill.ts",
      }),
    ]);

    const { readyRepos, missingRepos } = await locateSearchableRepos({
      repositories: scope.repositories,
      repositoryPaths: state.repositoryPaths || {},
      localRoot: state.root,
      workspaceMounts: scope.workspaceMounts,
      refreshOrigin: true,
    });

    // Resolve an attached local workspace (when user referenced @workspace or @requirement)
    let linkedLocalWorkspace: { workspace: WorkspaceDto; directory: string } | null = null;
    if (scope.workspaceNames.length === 1) {
      const allWs = await fetchAllSkillPages<WorkspaceDto>(ctx.apiOrigin, "/api/workspaces").catch(
        () => [],
      );
      const matched = allWs.find((ws) => !ws.archived_at && ws.slug === scope.workspaceNames[0]);
      const dir = matched ? state.mounts?.[matched.id]?.directory : "";
      if (matched && dir && fs.existsSync(dir)) {
        linkedLocalWorkspace = { workspace: matched, directory: dir };
      }
    }

    ctx.emitStep.done({
      ...prepStep,
      duration_ms: Math.max(1, Date.now() - prepStarted),
      status: "completed",
      summary: `已载入 ${readyRepos.length} 个本机可检索仓${readonlyMcp.serverNames.length ? ` · 只读 MCP：${readonlyMcp.serverNames.join("、")}` : ""}${linkedLocalWorkspace ? ` · 绑定本地 Workspace：${linkedLocalWorkspace.workspace.slug}` : ""}`,
      detail: JSON.stringify(
        {
          scopeMode: scope.scopeMode,
          readyRepos: readyRepos.map((r) => ({ alias: r.alias, branch: r.branch, sha: r.headSha })),
          missingRepos: missingRepos.map((r) => r.alias),
          readonlyMcpServers: readonlyMcp.serverNames,
          linkedWorkspace: linkedLocalWorkspace?.workspace.slug || null,
        },
        null,
        2,
      ),
    });

    if (readyRepos.length === 0 && readonlyMcp.tools.length === 0) {
      return {
        markdown:
          "当前电脑暂无可检索的已克隆仓库，且未启用只读 MCP 服务器，无法执行基于源码的根因排查。请先在仓库页克隆目标仓库后再试。",
        proposals: [],
      };
    }

    const coordinatorSettings =
      ctx.resolveSettingsForRole?.("coordinator").settings ?? ctx.settings;
    const workerSettings = ctx.resolveSettingsForRole?.("worker").settings ?? ctx.settings;

    const ledger = new EvidenceLedger();
    const trace = openTrace(
      path.join(ctx.home, "reviews", "hunt", `${randomUUID().slice(0, 10)}`),
      [ctx.home, state.root].filter(Boolean),
    );
    let workerTokensUsed = 0;
    const budget: LoopBudget = {
      tokens: 0,
      deadline: Date.now() + (doc.manifest.budget.timeoutMs ?? 240_000),
      reserveMs: 45_000,
      toolRounds: 0,
      maxTokens: doc.manifest.budget.maxTokens ?? 280_000,
      maxToolRounds: doc.manifest.budget.maxRounds ?? 35,
    };

    const repoByLower = new Map(readyRepos.map((r) => [r.alias.toLowerCase(), r]));
    const gitHistoryTool: AgentTool = {
      name: "git_recent_changes",
      description:
        "只读查询指定仓库最近的 Git 提交历史（可按文件路径或变更关键词 -S 筛选），用于快速定位近期引入回归的提交。",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          repo: { type: "string", description: "仓库别名" },
          path: { type: "string", description: "可选，限定相对文件路径或目录" },
          search_text: {
            type: "string",
            description: "可选，按增删代码内容关键词检索历史提交（git log -S）",
          },
          limit: { type: "integer", description: "最多返回提交条数 1~15，默认 8" },
        },
        required: ["repo"],
      },
      source: {
        file: "frontend/client/skills/builtin/hunt/skill.ts",
        fn: "git_recent_changes",
      },
      execute: async (args) => {
        const alias = String(args.repo || "").trim();
        const repo = repoByLower.get(alias.toLowerCase());
        if (!repo || !repo.isGitRepo) {
          throw new Error(
            `仓库「${alias}」不可用或不是 Git 仓库，可用仓库：${readyRepos.map((r) => r.alias).join("、")}`,
          );
        }
        const limit = Math.min(15, Math.max(1, Math.floor(Number(args.limit) || 8)));
        const ref = repo.defaultRef || "HEAD";
        const gitArgs = [
          "log",
          ref,
          `-n`,
          String(limit),
          "--stat=120,80",
          "--format=COMMIT %h %ci %an | %s",
        ];
        const searchText = typeof args.search_text === "string" ? args.search_text.trim() : "";
        if (searchText) {
          gitArgs.push("-S", searchText);
        }
        const relPath =
          typeof args.path === "string" && args.path.trim()
            ? normalizeRelPath(args.path.trim())
            : "";
        if (relPath) {
          gitArgs.push("--", relPath);
        }
        const out = await tryGit(repo.rootPath, gitArgs).catch(() => "");
        return {
          repo: repo.alias,
          ref,
          ...(relPath ? { path: relPath } : {}),
          history: (out || "未找到匹配的历史提交。").slice(0, 6000),
        };
      },
    };

    const tools: AgentTool[] = [
      ...(readyRepos.length
        ? [
            ...createCoordinatorSearchTools({ readyRepos, missingRepos, ledger }),
            createAnalyzeReposBatchTool({
              settings: workerSettings,
              readyRepos,
              parentBudget: budget,
              globalLedger: ledger,
              signal: ctx.signal,
              trace: trace.write,
              recorder: ctx.recorder,
              parentAgentId: "skill:hunt",
              emitStep: ctx.emitStep,
              onTokens: (tokens) => {
                workerTokensUsed += tokens;
              },
            }),
            gitHistoryTool,
          ]
        : []),
      ...readonlyMcp.tools,
    ];

    const userPrompt = JSON.stringify(
      {
        problem: question,
        scope: {
          mode: scope.scopeMode,
          workspaces: scope.workspaceNames,
          requirements: scope.requirementKeys ?? [],
          readonlyMcpServers: readonlyMcp.serverNames,
        },
        readyRepos: readyRepos.map((repo) => ({
          alias: repo.alias,
          source: repo.source,
          branch: repo.branch,
          headSha: repo.headSha,
          ...(repo.profile
            ? {
                domain: repo.profile.domain,
                role: repo.profile.role,
                summary: repo.profile.summary.slice(0, 200),
              }
            : {}),
        })),
        missingRepos: missingRepos.map((repo) => ({ alias: repo.alias, reason: repo.reason })),
      },
      null,
      2,
    );

    const onStep = createLoopStepForwarder(ctx.emitStep, {
      idPrefix: "skill-hunt-step",
      subtitle: "Skill · hunt",
      title: (name) =>
        name === "analyze_repos"
          ? "并发深挖候选仓库源码"
          : name === "git_recent_changes"
            ? "核查 Git 近期变更历史"
            : `调用工具：${name}`,
      summary: (_name, args) => JSON.stringify(args).slice(0, 140),
      detailMaxChars: 2500,
      includeArgsInDetail: false,
    });

    type HuntGraphState = {
      rawBody: string;
      cleanedBody: string;
      handoff: { rootCause: string; fixPlan: string; verifyCommand: string };
      verification?: EvidenceVerificationReport;
      reflectionsRun: number;
      markdown: string;
    };

    const proposals: ChatActionProposal[] = [];

    const graph = new StateGraph<HuntGraphState>("hunt-root-cause-workflow", {
      source: {
        file: "frontend/client/skills/builtin/hunt/skill.ts",
        fn: "huntSkillHandler.executeFromChat",
      },
    })
      .addNode(
        "supervisor_hunt",
        async () => {
          const outcome = await runAgentLoop({
            settings: coordinatorSettings,
            system: doc.prompt || getBuiltinSkillDocument("hunt").prompt,
            user: userPrompt,
            tools,
            budget,
            trace: trace.write,
            recorder: ctx.recorder,
            agentMeta: {
              agentId: "skill:hunt",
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
            rawBody: outcome.content.trim() || "已完成根因排查。",
          };
        },
        {
          label: "Supervisor 跨仓追踪因果链与根因举证",
          role: "supervisor",
          source: {
            file: "frontend/client/skills/builtin/hunt/skill.ts",
            fn: "huntSkillHandler.supervisor_hunt",
          },
        },
      )
      .addNode(
        "critic_reflect",
        async (graphState) => {
          const handoffMarker = graphState.rawBody.match(
            /<!--\s*hunt-handoff:\s*\{[\s\S]*?\}\s*-->/i,
          );
          const reflected = await runGroundedReflection({
            draftMarkdown: graphState.rawBody,
            ledger,
            readyRepos,
            settings: coordinatorSettings,
            question: `排查并证明问题根因：${question.slice(0, 200)}`,
            budget,
            maxReflections: 1,
            recorder: ctx.recorder,
            agentId: "critic:hunt",
            parentAgentId: "skill:hunt",
            signal: ctx.signal,
          });
          let bodyWithMarker = reflected.markdown;
          if (handoffMarker && !/<!--\s*hunt-handoff:/i.test(bodyWithMarker)) {
            bodyWithMarker = `${bodyWithMarker}\n${handoffMarker[0]}`;
          }
          const parsed = extractHuntHandoff(bodyWithMarker);
          return {
            rawBody: bodyWithMarker,
            cleanedBody: parsed.cleaned,
            handoff: {
              rootCause: parsed.rootCause,
              fixPlan: parsed.fixPlan,
              verifyCommand: parsed.verifyCommand,
            },
            verification: reflected.verification,
            reflectionsRun: reflected.reflectionsRun,
          };
        },
        {
          label: "Critic 证据核验与根因交接提炼",
          role: "critic",
          source: {
            file: "frontend/client/runtime/ai/reflection.ts",
            fn: "runGroundedReflection",
          },
        },
      )
      .addNode(
        "propose_handoff_fix",
        (graphState) => {
          if (!linkedLocalWorkspace) return;
          const { workspace, directory } = linkedLocalWorkspace;
          const pickedTool = pickPreferredTool(state.tools);
          const isCliTool = isManagedCliTool(pickedTool.ide);
          const runMode = isCliTool ? "managed" : "launch";

          const noteParts = [
            "【Hunt 根因定位结论与修复交接】",
            graphState.handoff.rootCause
              ? `- 根因结论：${graphState.handoff.rootCause}`
              : `- 排查问题：${question.slice(0, 240)}`,
          ];
          if (graphState.handoff.fixPlan) {
            noteParts.push(`- 建议修复范围：${graphState.handoff.fixPlan}`);
          }
          if (graphState.handoff.verifyCommand) {
            noteParts.push(`- 复现与验证命令：${graphState.handoff.verifyCommand}`);
          }
          const verifiedFiles = ledger
            .entries()
            .filter((e) => e.source === "slice" || e.source === "contract")
            .slice(0, 10)
            .map((e) => `${e.repo}:${e.path}${e.lineStart ? `:L${e.lineStart}` : ""}`);
          if (verifiedFiles.length) {
            noteParts.push(`- 已实读关键坐标：${verifiedFiles.join("、")}`);
          }

          const proposal: ChatActionProposal = {
            intent: "open_workspace_tool",
            title: `交接 ${pickedTool.label} 按根因修复 ${workspace.slug}`,
            payload: {
              workspace_id: workspace.id,
              workspace_slug: workspace.slug,
              ide: pickedTool.ide,
              run_mode: runMode,
              ...(runMode === "managed" ? { permission_mode: "edit" } : {}),
              inject_prompt: isCliTool,
              write_handoff_brief: true,
              handoff_note: noteParts.join("\n"),
            },
            preview: {
              workspace_slug: workspace.slug,
              workspace_description: workspace.description || "",
              ide_label: pickedTool.label,
              directory,
              repository_alias: "",
              handoff_filename: HANDOFF_BRIEF_FILENAME,
              has_requirement: Boolean(workspace.requirement_id),
              is_cli_tool: isCliTool,
            },
          };
          proposals.push(proposal);
          ctx.emitProposal(proposal);
        },
        {
          label: "生成 Coding Agent 修复交接确认卡片",
          role: "planner",
          source: {
            file: "frontend/client/skills/builtin/hunt/skill.ts",
            fn: "huntSkillHandler.propose_handoff_fix",
          },
        },
      )
      .addNode(
        "finalize_hunt",
        (graphState) => {
          const verification =
            graphState.verification ??
            ledger.verifyMarkdownCitations(graphState.rawBody, readyRepos);
          const footer = [
            "---",
            "",
            "### 根因排查取证摘要",
            `- **排查范围**：${readyRepos.length} 个本机可检索仓${readonlyMcp.serverNames.length ? ` · 只读 MCP：${readonlyMcp.serverNames.join("、")}` : ""}`,
            `- **源码实证**：实读 ${verification.touchedRepos.length} 仓 / ${verification.touchedFilesCount} 文件，坐标核验通过 ${verification.verifiedCount}/${verification.totalRefsChecked} 处。`,
          ];
          if (linkedLocalWorkspace) {
            footer.push(
              `- **修复交接**：已生成交接卡片，确认后将自动把根因与修复要点写入 \`${linkedLocalWorkspace.workspace.slug}\` 的 \`${HANDOFF_BRIEF_FILENAME}\` 并启动本机 Coding Agent。`,
            );
          }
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
          label: "输出根因报告与取证摘要",
          role: "workflow",
          source: {
            file: "frontend/client/skills/builtin/hunt/skill.ts",
            fn: "huntSkillHandler.finalize_hunt",
          },
        },
      )
      .addEdge(GRAPH_START, "supervisor_hunt")
      .addEdge("supervisor_hunt", "critic_reflect", "进入 Critic 证据核验")
      .addConditionalEdges(
        "critic_reflect",
        () =>
          linkedLocalWorkspace
            ? { next: "propose_handoff_fix", label: "存在本地 Workspace → 生成修复交接卡片" }
            : { next: "finalize_hunt", label: "纯只读排查 → 直接收口" },
        {
          propose_handoff_fix: "propose_handoff_fix",
          finalize_hunt: "finalize_hunt",
        },
      )
      .addEdge("propose_handoff_fix", "finalize_hunt")
      .addEdge("finalize_hunt", GRAPH_END);

    const result = await graph.invoke(
      {
        rawBody: "",
        cleanedBody: "",
        handoff: { rootCause: "", fixPlan: "", verifyCommand: "" },
        reflectionsRun: 0,
        markdown: "",
      },
      {
        threadId: `hunt-${randomUUID().slice(0, 8)}`,
        checkpointer: new FileCheckpointer<HuntGraphState>(ctx.home),
        recorder: ctx.recorder,
        agentId: "skill:hunt",
        parentAgentId: ctx.parentAgentId,
        signal: ctx.signal,
      },
    );

    return {
      markdown: result.state.markdown,
      proposals,
      usageTokens: budget.tokens + workerTokensUsed,
      data: {
        scopeMode: scope.scopeMode,
        linkedWorkspaceId: linkedLocalWorkspace?.workspace.id ?? null,
        readonlyMcpServers: readonlyMcp.serverNames,
        verification: result.state.verification,
      },
    };
  },
};
