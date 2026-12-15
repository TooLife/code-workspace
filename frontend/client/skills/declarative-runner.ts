import { randomUUID } from "node:crypto";
import path from "node:path";
import { createChatAgentTools } from "../agent-tools.ts";
import {
  EvidenceLedger,
  locateSearchableRepos,
  openTrace,
  runAgentLoop,
  type AgentTool,
  type LoopBudget,
} from "../runtime/index.ts";
import { createCoordinatorSearchTools } from "./shared-tools/code-search-tools.ts";
import { createLoopStepForwarder } from "./shared-tools/loop-helpers.ts";
import { buildReadonlyMcpTools } from "./shared-tools/readonly-mcp-tools.ts";
import { resolveCodeSearchScope } from "./shared-tools/target-resolver.ts";
import type { LoadedSkillDocument, RegisteredSkillHandler, SkillChatInvocation } from "./types.ts";

export type DeclarativeToolDescriptor = {
  id: string;
  label: string;
  category: "code" | "workbench" | "mcp";
  description: string;
};

export const DECLARATIVE_TOOL_CATALOG: DeclarativeToolDescriptor[] = [
  {
    id: "list_repos",
    label: "盘点本机仓库画像",
    category: "code",
    description: "列出本机已克隆仓库与业务画像",
  },
  {
    id: "search_code",
    label: "跨仓搜索代码",
    category: "code",
    description: "跨本机仓库执行 git grep 搜索",
  },
  {
    id: "find_contracts",
    label: "识别跨模块契约",
    category: "code",
    description: "扫描 HTTP/RPC/MQ/DB 静态契约",
  },
  {
    id: "read_code_slice",
    label: "读取源码切片",
    category: "code",
    description: "按行范围读取仓库指定源码文件",
  },
  {
    id: "find_files",
    label: "定位仓库文件",
    category: "code",
    description: "按路径关键词列出仓库文件",
  },
  {
    id: "search_requirements",
    label: "查询需求与正文",
    category: "workbench",
    description: "按日期/版本/关键词检索需求与验收项",
  },
  {
    id: "list_releases",
    label: "查询发布版本排期",
    category: "workbench",
    description: "查询活跃版本与关联需求",
  },
  {
    id: "list_repositories",
    label: "查询已登记仓库",
    category: "workbench",
    description: "查询仓库目录、基线分支与克隆状态",
  },
  {
    id: "list_repository_groups",
    label: "查询业务模块分组",
    category: "workbench",
    description: "查询业务模块主/辅仓库分组模板",
  },
  {
    id: "list_workspaces",
    label: "查询工作台 Workspace",
    category: "workbench",
    description: "查询活跃 Workspace 及本机挂载状态",
  },
  {
    id: "get_workspace_git_status",
    label: "读取本机 Git 代码态",
    category: "workbench",
    description: "检查 Workspace 未提交改动、提交与 diff 统计",
  },
  {
    id: "list_workspace_sessions",
    label: "读取本机 Agent 会话",
    category: "workbench",
    description: "读取外部 Coding Agent 会话历史与进度摘要",
  },
  {
    id: "get_workspace_progress_feedback",
    label: "聚合研发进度与验收对账",
    category: "workbench",
    description: "联合会话摘要、Git 状态与需求验收项",
  },
  {
    id: "list_notification_channels",
    label: "查询通知机器人渠道",
    category: "workbench",
    description: "查询已配置的飞书/企微群通知渠道（不含密钥）",
  },
  {
    id: "get_review_notification_preview",
    label: "预览版本审查通知内容",
    category: "workbench",
    description: "生成指定版本审查结果通知正文与去重状态预览",
  },
  {
    id: "search_chat_history",
    label: "检索跨会话历史对话",
    category: "workbench",
    description: "按关键词全文检索过往对话记录与决策摘要",
  },
  {
    id: "search_long_term_memory",
    label: "检索本机长期记忆",
    category: "workbench",
    description: "按关键词召回本机沉淀的偏好、架构事实与踩坑经验",
  },
  {
    id: "mcp:*",
    label: "所有本机只读 MCP 工具",
    category: "mcp",
    description: "注入本机已启用 MCP 服务器的只读工具",
  },
];

const CODE_TOOL_NAMES = new Set([
  "list_repos",
  "search_code",
  "find_contracts",
  "read_code_slice",
  "find_files",
]);

const WORKBENCH_READ_TOOL_NAMES = new Set([
  "search_requirements",
  "list_releases",
  "list_repositories",
  "list_repository_groups",
  "list_workspaces",
  "get_workspace_git_status",
  "list_workspace_sessions",
  "get_workspace_progress_feedback",
]);

const MCP_SELECTOR_PATTERN = /^mcp:(\*|[a-z0-9][a-z0-9_-]{0,48})$/;

export function isSupportedDeclarativeTool(name: string): boolean {
  return (
    CODE_TOOL_NAMES.has(name) ||
    WORKBENCH_READ_TOOL_NAMES.has(name) ||
    MCP_SELECTOR_PATTERN.test(name)
  );
}

/**
 * Determines whether a non-builtin `mode: isolated` Skill is safely runnable via
 * the generic declarative isolated runner.
 * Preserves P-14 split-brain protection: an isolated Skill with NO registered builtin handler,
 * NO `runner: declarative`, and empty `tools` stays unrunnable and excluded from indexes.
 */
export function isDeclarativeIsolatedSkill(
  doc: LoadedSkillDocument,
  hasBuiltinHandler: boolean,
): boolean {
  if (hasBuiltinHandler) return false;
  if (doc.manifest.mode !== "isolated") return false;
  const declaredTools = doc.manifest.tools ?? [];
  const explicitlyDeclarative = doc.manifest.runner === "declarative";
  if (!explicitlyDeclarative && declaredTools.length === 0) return false;
  return declaredTools.every((toolName) => isSupportedDeclarativeTool(toolName));
}

export const declarativeIsolatedSkillHandler: RegisteredSkillHandler = {
  id: "__declarative__",
  async executeFromChat(ctx: SkillChatInvocation, doc: LoadedSkillDocument) {
    const declared = doc.manifest.tools ?? [];
    const wantsCodeTools = declared.some((t) => CODE_TOOL_NAMES.has(t));
    const wantsWorkbenchTools = declared.some((t) => WORKBENCH_READ_TOOL_NAMES.has(t));
    const mcpSelectors = declared.filter((t) => MCP_SELECTOR_PATTERN.test(t));

    const state = ctx.loadState();
    const ledger = new EvidenceLedger();
    let readyRepos: Awaited<ReturnType<typeof locateSearchableRepos>>["readyRepos"] = [];
    let missingRepos: Awaited<ReturnType<typeof locateSearchableRepos>>["missingRepos"] = [];

    const assembledTools: AgentTool[] = [];

    if (wantsCodeTools) {
      const scope = await resolveCodeSearchScope(ctx);
      const located = await locateSearchableRepos({
        repositories: scope.repositories,
        repositoryPaths: state.repositoryPaths || {},
        localRoot: state.root,
        workspaceMounts: scope.workspaceMounts,
        refreshOrigin: true,
      });
      readyRepos = located.readyRepos;
      missingRepos = located.missingRepos;
      const allCodeTools = createCoordinatorSearchTools({
        readyRepos,
        missingRepos,
        ledger,
      });
      for (const tool of allCodeTools) {
        if (declared.includes(tool.name)) assembledTools.push(tool);
      }
    }

    if (wantsWorkbenchTools) {
      const allChatTools = createChatAgentTools(ctx.apiOrigin, ctx.loadState);
      for (const tool of allChatTools) {
        if (!WORKBENCH_READ_TOOL_NAMES.has(tool.name) || !declared.includes(tool.name)) continue;
        assembledTools.push({
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
          source: {
            file: "frontend/client/skills/declarative-runner.ts",
            fn: `workbench:${tool.name}`,
          },
          execute: async (args) => {
            const res = await tool.execute(args);
            return res.data;
          },
        });
      }
    }

    if (mcpSelectors.length > 0 && (state.mcpServers ?? []).some((s) => s.enabled)) {
      const readonlyMcp = await buildReadonlyMcpTools({
        state,
        selectors: mcpSelectors,
        sourceFile: "frontend/client/skills/declarative-runner.ts",
      });
      assembledTools.push(...readonlyMcp.tools);
    }

    const routed = ctx.resolveSettingsForRole
      ? ctx.resolveSettingsForRole(doc.manifest.modelRole || "coordinator")
      : { settings: ctx.settings, role: doc.manifest.modelRole || "coordinator" };

    const maxRounds = Math.min(40, Math.max(1, doc.manifest.budget.maxRounds ?? 20));
    const maxTokens = Math.min(280_000, Math.max(8_000, doc.manifest.budget.maxTokens ?? 140_000));
    const timeoutMs = Math.min(240_000, Math.max(15_000, doc.manifest.budget.timeoutMs ?? 150_000));
    const budget: LoopBudget = {
      tokens: 0,
      deadline: Date.now() + timeoutMs,
      reserveMs: Math.min(25_000, Math.floor(timeoutMs * 0.2)),
      toolRounds: 0,
      maxTokens,
      maxToolRounds: maxRounds,
    };

    const trace = openTrace(
      path.join(
        ctx.home,
        "reviews",
        "custom-skills",
        `${doc.manifest.id}-${randomUUID().slice(0, 8)}`,
      ),
      [ctx.home, state.root].filter(Boolean),
    );

    const strippedMessage = ctx.userMessage
      .replace(new RegExp(`^\\/${doc.manifest.id}(?:\\s+|$)`, "i"), "")
      .trim();

    const userPayload = JSON.stringify(
      {
        skill: {
          id: doc.manifest.id,
          name: doc.manifest.name,
          runner: "declarative",
        },
        userRequest: strippedMessage || ctx.userMessage,
        mentions: ctx.mentions,
        ...(ctx.params && Object.keys(ctx.params).length ? { params: ctx.params } : {}),
        ...(wantsCodeTools
          ? {
              readyRepos: readyRepos.map((repo) => ({
                alias: repo.alias,
                branch: repo.branch,
                ...(repo.profile
                  ? { domain: repo.profile.domain, summary: repo.profile.summary.slice(0, 160) }
                  : {}),
              })),
              missingRepos: missingRepos.map((repo) => ({
                alias: repo.alias,
                reason: repo.reason,
              })),
            }
          : {}),
      },
      null,
      2,
    );

    const onStep = createLoopStepForwarder(ctx.emitStep, {
      idPrefix: `skill-${doc.manifest.id}-step`,
      subtitle: `Custom Skill · ${doc.manifest.id}`,
      kind: (name) => (name.startsWith("mcp__") ? "mcp" : "tool"),
      title: (name) => `调用工具：${name}`,
      summary: (_name, args) => JSON.stringify(args).slice(0, 140),
      detailMaxChars: 2500,
      includeArgsInDetail: false,
    });

    ctx.recorder?.emit({
      agentId: `skill:${doc.manifest.id}`,
      ...(ctx.parentAgentId ? { parentAgentId: ctx.parentAgentId } : {}),
      source: {
        file: "frontend/client/skills/declarative-runner.ts",
        fn: "declarativeIsolatedSkillHandler.executeFromChat",
      },
      kind: "context_assembled",
      title: `声明式隔离 Skill /${doc.manifest.id} 沙盒装配完成（${assembledTools.length} 个白名单工具）`,
      data: {
        mode: "isolated",
        runner: "declarative",
        skillId: doc.manifest.id,
        skillName: doc.manifest.name,
        modelRole: routed.role,
        model: routed.settings.model,
        declaredTools: declared,
        allowlistedTools: assembledTools.map((t) => t.name),
      },
    });

    const outcome = await runAgentLoop({
      settings: routed.settings,
      system: doc.prompt,
      user: userPayload,
      tools: assembledTools,
      budget,
      trace: trace.write,
      recorder: ctx.recorder,
      agentMeta: {
        agentId: `skill:${doc.manifest.id}`,
        role: "executor",
        ...(ctx.parentAgentId ? { parentAgentId: ctx.parentAgentId } : {}),
      },
      onStep,
      onContentDelta: ctx.onTextDelta,
      streamResponses: true,
      doomLoopGuard: true,
      signal: ctx.signal,
    });

    let markdown =
      outcome.content.trim() || `已完成自定义隔离 Skill \`/${doc.manifest.id}\` 执行。`;

    if (wantsCodeTools && readyRepos.length > 0) {
      const verification = ledger.verifyMarkdownCitations(markdown, readyRepos);
      ctx.recorder?.emit({
        agentId: `skill:${doc.manifest.id}`,
        kind: "evidence_ledger",
        title: `自定义 Skill /${doc.manifest.id} 证据核验（${verification.verifiedCount}/${verification.totalRefsChecked}）`,
        source: {
          file: "frontend/client/skills/declarative-runner.ts",
          fn: "declarativeIsolatedSkillHandler.executeFromChat",
        },
        data: { skillId: doc.manifest.id, verification },
      });
      const lines = [
        markdown,
        "",
        "---",
        "",
        "### 自定义 Skill 执行覆盖",
        `- **Skill**：\`/${doc.manifest.id}\`（声明式隔离执行 · 模型 \`${routed.settings.model}\`）`,
        `- **证据账本**：实读 ${verification.touchedRepos.length} 仓 / ${verification.touchedFilesCount} 文件，坐标核验通过 ${verification.verifiedCount}/${verification.totalRefsChecked} 处。`,
      ];
      if (verification.unverifiedRefs.length) {
        lines.push(
          `- **未核实坐标提示**：${verification.unverifiedRefs
            .slice(0, 6)
            .map((item) => `${item.raw}（${item.reason}）`)
            .join("；")}`,
        );
      }
      markdown = lines.join("\n");
    }

    return {
      markdown,
      proposals: [],
      usageTokens: budget.tokens,
      data: {
        skillId: doc.manifest.id,
        runner: "declarative",
        toolsCount: assembledTools.length,
      },
    };
  },
};
