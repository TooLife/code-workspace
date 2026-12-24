import { randomUUID } from "node:crypto";
import path from "node:path";
import { clientBackendFetch } from "../../../api-client.ts";
import { fetchRepositoryGroups } from "../../../agent-tool-helpers.ts";
import {
  EvidenceLedger,
  FileCheckpointer,
  GRAPH_END,
  GRAPH_START,
  locateSearchableRepos,
  normalizeCollisionWarnings,
  openTrace,
  runAgentLoop,
  runGroundedReflection,
  StateGraph,
  type AgentTool,
  type ChatAgentStep,
  type EvidenceVerificationReport,
  type LoopBudget,
  type PredevCollisionWarning,
} from "../../../runtime/index.ts";
import { getBuiltinSkillDocument } from "../../registry.ts";
import { createCoordinatorSearchTools } from "../../shared-tools/code-search-tools.ts";
import {
  composeSkillUserContent,
  createLoopStepForwarder,
} from "../../shared-tools/loop-helpers.ts";
import { buildReadonlyMcpTools } from "../../shared-tools/readonly-mcp-tools.ts";
import { resolveCodeSearchScope } from "../../shared-tools/target-resolver.ts";
import type {
  LoadedSkillDocument,
  RegisteredSkillHandler,
  SkillChatInvocation,
} from "../../types.ts";
import { createAnalyzeReposBatchTool } from "../code-search/repo-worker.ts";

async function fetchRepoCollisions(
  apiOrigin: string,
  repoIds: string[],
): Promise<PredevCollisionWarning[]> {
  if (repoIds.length === 0) return [];
  const query = new URLSearchParams({ repository_ids: repoIds.join(",") });
  const res = await clientBackendFetch(
    apiOrigin,
    `/api/requirements/collisions?${query.toString()}`,
  ).catch(() => null);
  if (!res?.ok) return [];
  const body = (await res.json().catch(() => null)) as { items?: unknown } | null;
  return normalizeCollisionWarnings(body?.items);
}

export const thinkSkillHandler: RegisteredSkillHandler = {
  id: "think",
  async executeFromChat(ctx: SkillChatInvocation, doc: LoadedSkillDocument) {
    const topic =
      (typeof ctx.params?.query === "string" && ctx.params.query.trim()) ||
      ctx.userMessage.replace(/^\/think(?:\s+|$)/i, "").trim();
    if (!topic) {
      return {
        markdown:
          "请说明想论证的方案问题、架构取舍或待定范围（可选 `@仓库` / `@Workspace` / `@需求` 聚焦范围），例如：\n\n`/think @supply-goods-ms 新品准入审核通知该接企微应用消息还是抽成通用通知事件？`",
        proposals: [],
      };
    }

    const prepStep: ChatAgentStep = {
      id: "skill-think-prep",
      kind: "tool",
      title: "盘点目标仓库、业务分组、碰撞需求与只读 MCP",
      subtitle: "Skill · think",
      tool_name: "think",
      duration_ms: 0,
      status: "running",
      summary: "正在刷新目标仓远端基线、拉取业务分组与活跃需求碰撞信息…",
      detail: "",
    };
    const prepStarted = Date.now();
    ctx.emitStep.start(prepStep);

    const state = ctx.loadState();
    const [scope, groups, readonlyMcp] = await Promise.all([
      resolveCodeSearchScope(ctx),
      fetchRepositoryGroups(ctx.apiOrigin).catch(() => []),
      buildReadonlyMcpTools({
        state,
        selectors: ["mcp:*"],
        sourceFile: "frontend/client/skills/builtin/think/skill.ts",
      }),
    ]);

    const explicitRepoIds =
      scope.scopeMode !== "all" ? scope.repositories.map((repo) => repo.id) : [];

    const [{ readyRepos, missingRepos }, collisionWarnings] = await Promise.all([
      locateSearchableRepos({
        repositories: scope.repositories,
        repositoryPaths: state.repositoryPaths || {},
        localRoot: state.root,
        workspaceMounts: scope.workspaceMounts,
        refreshOrigin: true,
      }),
      fetchRepoCollisions(ctx.apiOrigin, explicitRepoIds),
    ]);

    ctx.emitStep.done({
      ...prepStep,
      duration_ms: Math.max(1, Date.now() - prepStarted),
      status: "completed",
      summary: `已载入 ${readyRepos.length} 个本机可检索仓${groups.length ? ` · ${groups.length} 个业务分组` : ""}${collisionWarnings.length ? ` · ${collisionWarnings.length} 条并行碰撞` : ""}${readonlyMcp.serverNames.length ? ` · 只读 MCP：${readonlyMcp.serverNames.join("、")}` : ""}`,
      detail: JSON.stringify(
        {
          scopeMode: scope.scopeMode,
          readyRepos: readyRepos.map((r) => ({ alias: r.alias, branch: r.branch, sha: r.headSha })),
          missingRepos: missingRepos.map((r) => r.alias),
          groupCount: groups.length,
          collisionCount: collisionWarnings.length,
          readonlyMcpServers: readonlyMcp.serverNames,
        },
        null,
        2,
      ),
    });

    if (readyRepos.length === 0 && readonlyMcp.tools.length === 0) {
      return {
        markdown:
          "当前电脑暂无可检索的已克隆仓库，且未启用只读 MCP 服务器，无法开展基于真实源码的方案论证。请先在仓库页克隆相关仓库后再试。",
        proposals: [],
      };
    }

    const coordinatorSettings =
      ctx.resolveSettingsForRole?.("coordinator").settings ?? ctx.settings;
    const workerSettings = ctx.resolveSettingsForRole?.("worker").settings ?? ctx.settings;

    const ledger = new EvidenceLedger();
    const trace = openTrace(
      path.join(ctx.home, "reviews", "think", `${randomUUID().slice(0, 10)}`),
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
              parentAgentId: "skill:think",
              emitStep: ctx.emitStep,
              onTokens: (tokens) => {
                workerTokensUsed += tokens;
              },
            }),
          ]
        : []),
      ...readonlyMcp.tools,
    ];

    const userPrompt = JSON.stringify(
      {
        topic,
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
                summary: repo.profile.summary.slice(0, 220),
                strongHints: repo.profile.matchHints.strong.slice(0, 10),
              }
            : {}),
        })),
        missingRepos: missingRepos.map((repo) => ({
          alias: repo.alias,
          reason: repo.reason,
          ...(repo.profile
            ? { domain: repo.profile.domain, summary: repo.profile.summary.slice(0, 140) }
            : {}),
        })),
        repositoryGroups: groups.map((g) => ({
          name: g.name,
          description: g.description,
          primary: g.members.filter((m) => m.is_primary).map((m) => m.alias),
          secondary: g.members.filter((m) => !m.is_primary).map((m) => m.alias),
        })),
        collisionWarnings: collisionWarnings.slice(0, 10).map((item) => ({
          requirement_key: item.requirement_key,
          requirement_title: item.requirement_title,
          shared_repositories: item.shared_repository_aliases,
          release_name: item.release_name ?? null,
          overlapping_code_anchors: item.overlapping_code_anchors ?? [],
        })),
      },
      null,
      2,
    );

    const onStep = createLoopStepForwarder(ctx.emitStep, {
      idPrefix: "skill-think-step",
      subtitle: "Skill · think",
      title: (name) => (name === "analyze_repos" ? "并发深挖候选仓库源码" : `调用工具：${name}`),
      summary: (_name, args) => JSON.stringify(args).slice(0, 140),
      detailMaxChars: 2500,
      includeArgsInDetail: false,
    });

    type ThinkGraphState = {
      rawBody: string;
      verification?: EvidenceVerificationReport;
      reflectionsRun: number;
      markdown: string;
    };

    const graph = new StateGraph<ThinkGraphState>("think-design-workflow", {
      source: {
        file: "frontend/client/skills/builtin/think/skill.ts",
        fn: "thinkSkillHandler.executeFromChat",
      },
    })
      .addNode(
        "supervisor_think",
        async () => {
          const outcome = await runAgentLoop({
            settings: coordinatorSettings,
            system: doc.prompt || getBuiltinSkillDocument("think").prompt,
            user: composeSkillUserContent(userPrompt, ctx),
            tools,
            budget,
            trace: trace.write,
            recorder: ctx.recorder,
            agentMeta: {
              agentId: "skill:think",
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
            rawBody: outcome.content.trim() || "已完成跨仓方案论证。",
          };
        },
        {
          label: "Supervisor 跨仓调研现状与方案权衡",
          role: "supervisor",
          source: {
            file: "frontend/client/skills/builtin/think/skill.ts",
            fn: "thinkSkillHandler.supervisor_think",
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
            question: `跨仓方案论证与决策计划：${topic.slice(0, 200)}`,
            budget,
            maxReflections: 1,
            recorder: ctx.recorder,
            agentId: "critic:think",
            parentAgentId: "skill:think",
            signal: ctx.signal,
          });
          ctx.recorder?.emit({
            agentId: "skill:think",
            kind: "evidence_ledger",
            title: `方案论证证据核验（通过 ${reflected.verification.verifiedCount}/${reflected.verification.totalRefsChecked}）`,
            source: {
              file: "frontend/client/skills/builtin/think/skill.ts",
              fn: "thinkSkillHandler.critic_reflect",
            },
            data: {
              scopeMode: scope.scopeMode,
              verification: reflected.verification,
              observedEntries: ledger.entries(),
              reflectionsRun: reflected.reflectionsRun,
            },
          });
          return {
            rawBody: reflected.markdown,
            verification: reflected.verification,
            reflectionsRun: reflected.reflectionsRun,
          };
        },
        {
          label: "Critic 证据核验与方案严谨性复核",
          role: "critic",
          source: {
            file: "frontend/client/runtime/ai/reflection.ts",
            fn: "runGroundedReflection",
          },
        },
      )
      .addNode(
        "finalize_think",
        (graphState) => {
          const verification =
            graphState.verification ??
            ledger.verifyMarkdownCitations(graphState.rawBody, readyRepos);
          const footer = [
            "---",
            "",
            "### 方案论证取证摘要",
            `- **调研范围**：${readyRepos.length} 个本机可检索仓${missingRepos.length ? `（未克隆 ${missingRepos.length} 仓）` : ""}${readonlyMcp.serverNames.length ? ` · 只读 MCP：${readonlyMcp.serverNames.join("、")}` : ""}`,
            `- **源码实证**：实读 ${verification.touchedRepos.length} 仓 / ${verification.touchedFilesCount} 文件，坐标核验通过 ${verification.verifiedCount}/${verification.totalRefsChecked} 处。`,
          ];
          if (collisionWarnings.length > 0) {
            footer.push(
              `- **并行需求碰撞**：检测到 ${collisionWarnings.length} 条同仓活跃需求（${collisionWarnings
                .slice(0, 4)
                .map((item) => `\`${item.requirement_key}\` ${item.requirement_title}`)
                .join("、")}）。`,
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
          footer.push(
            "- **下一步建议**：拍板后可直接运行 `/requirement-draft` 生成带方案与验收项的需求，或在已有需求上运行 `/impact-analysis` 进入建仓流程。",
          );
          return {
            markdown: [graphState.rawBody, "", ...footer].join("\n"),
          };
        },
        {
          label: "输出决策完备方案与取证摘要",
          role: "workflow",
          source: {
            file: "frontend/client/skills/builtin/think/skill.ts",
            fn: "thinkSkillHandler.finalize_think",
          },
        },
      )
      .addEdge(GRAPH_START, "supervisor_think")
      .addEdge("supervisor_think", "critic_reflect", "进入 Critic 证据核验")
      .addEdge("critic_reflect", "finalize_think")
      .addEdge("finalize_think", GRAPH_END);

    const result = await graph.invoke(
      {
        rawBody: "",
        reflectionsRun: 0,
        markdown: "",
      },
      {
        threadId: `think-${randomUUID().slice(0, 8)}`,
        checkpointer: new FileCheckpointer<ThinkGraphState>(ctx.home),
        recorder: ctx.recorder,
        agentId: "skill:think",
        parentAgentId: ctx.parentAgentId,
        signal: ctx.signal,
      },
    );

    return {
      markdown: result.state.markdown,
      proposals: [],
      usageTokens: budget.tokens + workerTokensUsed,
      data: {
        scopeMode: scope.scopeMode,
        collisionCount: collisionWarnings.length,
        readonlyMcpServers: readonlyMcp.serverNames,
        verification: result.state.verification,
      },
    };
  },
};
