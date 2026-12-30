import path from "node:path";
import type { FastifyInstance } from "fastify";
import {
  isSensitiveConfigKey,
  recallLongTermMemories,
  saveLongTermMemory,
  type ChatActionProposal,
  type ChatAgentTool,
  type FlightRecorder,
  type LongTermMemoryKind,
  type McpApprovalPolicy,
  type OrchestrationManager,
  type UpdateManager,
} from "./runtime/index.ts";
import { clientBackendFetch } from "./api-client.ts";
import { normalizeIncomingMcpServer } from "./mcp-routes.ts";
import type { PipelineWatcherManager } from "./pipeline-watcher.ts";
import { isTeamModeEnabled, stateDirectory, type ClientState } from "./state.ts";
import { createSystemControlTools } from "./agent-system-control.ts";
import {
  deriveRepositoryAlias,
  deriveWorkspaceSlug,
  fetchAllApiPages,
  fetchRepositoryGroups,
  fetchTeamMembers,
  findRepositoryGroup,
  findRequirement,
  resolveOwnerSlug,
  resolveRequirementStrict,
  resolveWorkspaceStrict,
  validateRemoteUrl,
  type ReleaseDto,
  type RepositoryDto,
  type RequirementDto,
  type WorkspaceDto,
} from "./agent-tool-helpers.ts";
import { createChatCollaborationTools } from "./agent-collaboration-tools.ts";
import { createTaskPlanTool } from "./agent-task-plan-tool.ts";
import { createChatUpdateTools } from "./agent-update-tools.ts";
import { createChatWorkflowTools, type WorkflowToolsOptions } from "./agent-workflow-tools.ts";

export {
  deriveRepositoryAlias,
  deriveWorkspaceSlug,
  fetchAllApiPages,
  validateRemoteUrl,
} from "./agent-tool-helpers.ts";

export type ChatSystemPromptParts = {
  systemBase: string;
  rules: string;
  ruleCount: number;
  mentions: string;
  supervisorContext?: string;
};

export type TeamIdentityPromptContext = {
  member: string;
  displayName?: string;
  aliases?: string[];
  effectiveApiOrigin?: string;
};

export function buildChatAgentSystemPromptParts(options: {
  today: string;
  localRoot: string;
  mentionsContext: string;
  enabledSkillIds?: Iterable<string>;
  teamEnabled?: boolean;
  teamIdentity?: TeamIdentityPromptContext;
  workerRoutingDirective?: string;
  activeBatchesContext?: string;
  pageContextHint?: string;
}): ChatSystemPromptParts {
  const teamEnabled =
    typeof options.teamEnabled === "boolean"
      ? options.teamEnabled
      : Boolean(options.teamIdentity?.member?.trim());
  const memberSlug = teamEnabled ? (options.teamIdentity?.member || "").trim() : "";
  const memberDisplay = (options.teamIdentity?.displayName || "").trim() || memberSlug;
  const memberAliases = (options.teamIdentity?.aliases ?? [])
    .map((item) => item.trim())
    .filter(Boolean);
  const effectiveOrigin = (options.teamIdentity?.effectiveApiOrigin || "").trim();
  const identityLine = teamEnabled
    ? memberSlug
      ? `当前本机成员：${memberDisplay}（slug: ${memberSlug}${
          memberAliases.length ? `，别名：${memberAliases.join("、")}` : ""
        }）${effectiveOrigin ? `；共享服务端：${effectiveOrigin}` : ""}。`
      : "当前本机成员：尚未配置（已开启团队协作模式；可在「设置 → 团队与共享」或输入 /config-user 绑定本机成员身份）。"
    : "";

  const systemBase = [
    "你是 Code Workspace 的 AI Agent 研发协作助手，负责通过自然语言理解用户意图并协同管理需求、Workspace、版本排期与代码仓库。",
    `当前日期：${options.today}。本机工作目录：${options.localRoot || "尚未配置（可在设置页选择）"}。`,
    ...(identityLine ? [identityLine] : []),
  ].join("\n");
  const ruleLines = [
    "核心准则：",
    "1. 始终使用简洁、清晰的简体中文回复；编号、仓库别名、分支名、路径等技术标识保持原文。工具调用期间不要输出英文或「将继续查询」等过场文案，拿到真实结果后一次性给出完整答复。",
    "2. 涉及查询或引用已有需求、仓库、Workspace、版本时，优先调用只读查询工具核实真实 ID 与状态，严禁凭空编造 UUID、仓库别名或版本号。按发布日期或版本号查询需求时，直接在 search_requirements 传入 release_date（如 2026-12-10）或 release_name（如 V1.9.24），禁止通过猜编号逐条穷举。涉及检查 Workspace 或需求的真实代码改动、Plan 方案、新增文件、验证命令结果、外部 Coding Agent 会话进度与主/子编排状态时，直接调用 get_workspace_artifacts / inspect_worker_batch / get_workspace_git_status / list_workspace_sessions / get_workspace_progress_feedback。涉及回忆以往对话讨论结论或沉淀长期偏好/项目决策时，可调用 search_chat_history / search_long_term_memory / save_long_term_memory。",
    "3. 自主 Agent Loop 与分级确认准则（低风险可逆前置步骤自主直通，高危/破坏性/外发/改码步骤强守确认门禁）：",
    '   - 低风险可逆自主推进（`execute_mode: "autonomous"`）：当用户给出包含多个阶段的目标（例如「建需求 → 建 Workspace → 派只读子 Agent 调研出方案 → 汇总后再删除/归档/通知」），对低风险可逆前置步骤（`propose_create_requirement`、`propose_create_workspace`、全员 `permission_mode: "plan"` 的 `propose_dispatch_workers`、`propose_open_workspace_tool`、`propose_start_deploy_watch`）可直接传入 `execute_mode: "autonomous"`，在同一 ReAct 循环内直接落库并立即拿到真实 ID/结果推进下一步（同时生成已完成回执卡供用户回溯），**不要把前置建需求/建 Workspace/只读调研拆成 3 次人工点确认打断流程**。',
    '   - 异步子 Agent 挂起与完工自动唤醒：调用 `propose_dispatch_workers` 后若还有后续目标（如汇总多子 Agent 方案、推进验收或清理确认），必须传入 `after_execute: "continue_agent"` 与 `continuation_goal`；系统会在派发启动后自动挂起检查点并在全部子 Agent 完工时自动唤醒你（并附上真实 Plan 正文与交卷摘要），严禁在子 Agent 仍在运行时反复空转轮询。',
    '   - 高危/破坏性/外发/改码动作（强制人工确认）：`propose_delete_requirement` / `propose_delete_workspace` / `propose_archive_release` / `propose_send_notification` / `propose_send_team_reminder` / `propose_create_handoff`、含 `edit`/`auto` 权限的 `propose_dispatch_workers`、写库类 MCP 与破坏性 `propose_system_control` 必须以默认 `execute_mode: "confirm"` 生成确认卡片由用户拍板（即便传入 autonomous 也会被代码级护栏拦截）。',
    "   - 单步显式写操作（用户只要求执行某一个写操作，如单独「新建一条需求」「更新/删除需求」「排期/更新/归档版本」「登记仓库」「发群通知」）：默认调用对应的 `propose_*` 生成轻量可编辑确认卡片，方便用户核对微调后再执行：",
    "     · 需求与排期 → propose_create_requirement / propose_update_requirement / propose_delete_requirement / propose_schedule_requirement（需求仅管理编号、标题、正文、验收项与排期，不包含仓库映射；删除默认取消进归档可恢复；同一目标版本的多条需求必须通过 requirement_keys_or_ids 合并为 1 次调用）",
    "     · Workspace、工具与多子 Agent → propose_create_workspace / propose_update_workspace / propose_delete_workspace / propose_open_workspace_tool / propose_dispatch_workers（用户口头拍板子 Agent 提问时调用 answer_worker_decision 唤醒）",
    "     · 版本/仓库/群通知/MCP → propose_update_release / propose_archive_release / propose_send_notification / propose_create_repository / propose_update_repository / propose_manage_repository_group / propose_upsert_mcp_server",
    "     · 全系统控制与本机设置 → 先按需用 get_system_state 读取现状；非破坏性即时开关（关闭/开启团队协作模式、切主题、跳转页面、启停 Skill/Tool、检查更新、测试连通性）直接调用 execute_system_quick_action 立即生效；其余系统写操作调用 propose_system_control 生成确认卡片。",
    '   - 固定批处理计划卡（`propose_task_plan`）：当用户明确要求一次性审阅并批量执行多个需人工确认的写操作（如「需求关联版本 + 版本归档」「排期 + 发群通知 + 归档」）时，调用 `propose_task_plan` 串联任意写操作工具，通过 `"$task:t1.id"` / `"$task:t1.slug"` / `"${$task:t1.key}"` 动态绑定上游输出；如卡片执行后仍需你继续判断后续步骤，附加 `after_execute: "continue_agent"`。',
    "4. 若用户的写操作指令缺少关键必填项（例如登记仓库缺少远程地址，或排期缺少目标日期），请简明列出缺少项向用户追问，不要编造占位地址或日期。",
    "5. 严禁在回复正文中承诺未编排到确认卡片/任务计划里的「确认后我会自动继续生成/挂载」等行为。凡用户明确要求的后续步骤，应直接纳入 propose_task_plan；本地 Workspace 创建已内置仓库挂载，不要宣称需要额外手工挂载。",
    ...(teamEnabled
      ? [
          memberSlug
            ? `6. 多成员协同准则：当用户说「我的 / 我负责的 / 我名下的」时，默认绑定当前本机成员 owner="${memberSlug}" 进行查询（search_requirements / list_workspaces / list_releases）；当用户通过 @成员 或点名同事姓名/别名提问时，先通过 list_team_members 确认对方 slug 并按 owner 精准查询；拟修改或删除他人名下的需求或 Workspace 前，必须在回复中明确提示原负责人姓名。`
            : "6. 多成员协同准则：若用户查询特定同事的需求/版本，先通过 list_team_members 解析对方 slug 并按 owner 过滤查询；若用户希望绑定本机成员身份或接入局域网共享服务端，可建议运行 /config-user。",
        ]
      : []),
  ];
  const baseRuleCount = teamEnabled ? 6 : 5;
  const enabledSkills = new Set(options.enabledSkillIds ?? []);
  const routingClauses: string[] = [];
  if (enabledSkills.has("requirement-draft")) {
    routingClauses.push(
      "当用户要求「录入需求 / 新建需求 / 起草需求」且指定了关联仓库（如 @仓库 或点名仓库别名）或要求结合代码梳理背景/目标/内容/现状与实现方案/改动文件/验收标准时，**必须优先调用 `run_skill(skill_id='requirement-draft', title=..., requirement_content=..., repositories=[...])`** 先查真实源码并生成代码校验版完整需求与预填确认卡片；仅当用户明确要求跳过代码检索直接快速登记编号标题、或未指定仓库且无调研诉求时才直接走 `propose_create_requirement`。",
    );
  }
  const otherRoutes: string[] = [];
  if (enabledSkills.has("think")) {
    otherRoutes.push(
      "动手/立项前的跨仓方案设计、值不值得做、多方案权衡与定范围调用 `think`（纯只读不发写卡）",
    );
  }
  if (enabledSkills.has("code-search")) {
    otherRoutes.push(
      "查源码实现与跨模块调用链调用 `code-search`（支持 `@workspace` / `@requirement` 穿透）",
    );
  }
  if (enabledSkills.has("impact-analysis")) {
    otherRoutes.push("已有需求做排期前影响面评估调用 `impact-analysis`");
  }
  if (enabledSkills.has("staging-review")) {
    otherRoutes.push("Staging 审查调用 `staging-review`");
  }
  if (enabledSkills.has("repo-summary")) {
    otherRoutes.push("仓库画像调用 `repo-summary`");
  }
  if (enabledSkills.has("team-sync")) {
    otherRoutes.push("全队动态、站会汇总或跨人同仓碰撞排查调用 `team-sync`");
  }
  if (enabledSkills.has("config-user")) {
    otherRoutes.push("配置本机成员身份、共享服务端或获取 `/mcp` 配置调用 `config-user`");
  }
  if (enabledSkills.has("handoff")) {
    otherRoutes.push("跨成员结构化交付（如完成模块后直接交付给同事 Agent）调用 `handoff`");
  }
  if (enabledSkills.has("watch-deploy")) {
    otherRoutes.push("合入 `test` / `staging` 后追踪 CI/CD 与 ArgoCD 部署状态调用 `watch-deploy`");
  }
  if (otherRoutes.length > 0) {
    routingClauses.push(
      `${enabledSkills.has("requirement-draft") ? "其余工程场景精准路由：" : "工程场景精准路由："}${otherRoutes.join("；")}。`,
    );
  }
  if (enabledSkills.size > 0) {
    routingClauses.push(
      "若 `run_skill` 返回 `proposals_count > 0`，严禁再重复调用 `propose_create_requirement` 或 `propose_task_plan`；切换新话题时禁止把上一轮无关仓库填入 `repositories`。",
    );
  }
  if (routingClauses.length > 0) {
    ruleLines.push(`${baseRuleCount + 1}. Skill 路由与防重复建卡准则：${routingClauses.join("")}`);
  }
  const mentions = options.mentionsContext
    ? `本轮用户通过 @ 引用的上下文实体：\n${options.mentionsContext}`
    : "";
  const supervisorContext = [
    options.pageContextHint?.trim() || "",
    options.workerRoutingDirective?.trim() || "",
    options.activeBatchesContext?.trim() || "",
  ]
    .filter(Boolean)
    .join("\n\n");
  return {
    systemBase,
    rules: ruleLines.join("\n"),
    ruleCount: routingClauses.length > 0 ? baseRuleCount + 1 : baseRuleCount,
    mentions,
    ...(supervisorContext ? { supervisorContext } : {}),
  };
}

export function buildChatAgentSystemPrompt(options: {
  today: string;
  localRoot: string;
  mentionsContext: string;
  enabledSkillIds?: Iterable<string>;
  workerRoutingDirective?: string;
  activeBatchesContext?: string;
  pageContextHint?: string;
}): string {
  const parts = buildChatAgentSystemPromptParts(options);
  return [
    parts.systemBase,
    parts.rules,
    parts.mentions ? `\n${parts.mentions}` : "",
    parts.supervisorContext ? `\n${parts.supervisorContext}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export type ChatAgentToolsOptions = WorkflowToolsOptions & {
  app?: FastifyInstance;
  home?: string;
  sessionId?: string;
  recorder?: FlightRecorder;
  updateManager?: UpdateManager;
  pipelineWatcher?: PipelineWatcherManager;
  orchestrationManager?: OrchestrationManager;
  extraDelegateTools?: ChatAgentTool[];
};

export function createChatAgentTools(
  apiOrigin: string,
  loadState: () => ClientState,
  workflowOptions?: ChatAgentToolsOptions,
): ChatAgentTool[] {
  const memoryHome = workflowOptions?.home || stateDirectory();
  const teamEnabled = isTeamModeEnabled(loadState());
  const teamMemberTools: ChatAgentTool[] = teamEnabled
    ? [
        {
          name: "list_team_members",
          label: "查询团队成员列表",
          category: "Team",
          description:
            "列出共享服务端中的团队成员标识（slug）、显示名、常用别名以及各自当前活跃的需求和 Workspace 数量。当用户按花名或中文名查同事需求时优先调用以对齐成员标识。",
          parameters: { type: "object", properties: {} },
          execute: async () => {
            const members = await fetchTeamMembers(apiOrigin);
            return {
              summary: `共查询到 ${members.length} 位团队成员`,
              data: { total: members.length, items: members },
            };
          },
        },
      ]
    : [];
  const baseTools: ChatAgentTool[] = [
    ...teamMemberTools,
    {
      name: "search_requirements",
      label: "查询需求列表",
      category: "Requirements",
      description:
        "查询系统中的需求列表与详情内容。支持按负责人（owner，支持成员标识、显示名或别名）、发布日期（release_date）、版本号（release_name / release_id）、关键词（keyword）或编号/ID 列表（ids）精确筛选，并可返回正文（content_md）、验收项与关联的 Workspace 及挂载仓库。",
      parameters: {
        type: "object",
        properties: {
          owner: {
            type: "string",
            description: "可选，按负责人筛选（支持成员标识、显示名或别名，例如 jason / 杰森）",
          },
          keyword: { type: "string", description: "可选，按需求编号、标题或正文模糊过滤" },
          release_date: {
            type: "string",
            description: "可选，按目标发布日期过滤，格式 YYYY-MM-DD（例如 2026-12-10）",
          },
          release_name: {
            type: "string",
            description: "可选，按版本号名称过滤（例如 V1.9.24）",
          },
          release_id: {
            type: "string",
            description: "可选，按发布版本 ID 过滤",
          },
          ids: {
            type: "array",
            items: { type: "string" },
            description: "可选，按指定的需求 ID 或编号列表精确查询",
          },
          include_content: {
            type: "boolean",
            description: "是否返回需求正文 content_md 与验收项，按版本/关键词筛选时默认 true",
          },
          include_archived: {
            type: "boolean",
            description: "是否包含已归档或已取消的需求，默认 false",
          },
        },
      },
      execute: async (args) => {
        const rawOwner = String(args.owner || "").trim();
        const keyword = String(args.keyword || "")
          .trim()
          .toLowerCase();
        const releaseDate = String(args.release_date || "").trim();
        const releaseName = String(args.release_name || "")
          .trim()
          .toLowerCase();
        const releaseId = String(args.release_id || "").trim();
        const rawIds = Array.isArray(args.ids)
          ? args.ids.map((item) => String(item).trim().toLowerCase()).filter(Boolean)
          : [];
        const idSet = new Set(rawIds);
        const includeArchived = Boolean(args.include_archived);
        const hasSpecificFilter = Boolean(
          rawOwner || keyword || releaseDate || releaseName || releaseId || idSet.size > 0,
        );
        const includeContent =
          args.include_content === undefined ? hasSpecificFilter : Boolean(args.include_content);

        const reqQueryParams = new URLSearchParams();
        if (includeArchived || hasSpecificFilter) reqQueryParams.set("include_archived", "true");
        if (rawOwner) reqQueryParams.set("owner", rawOwner);
        const reqRoute =
          "/api/requirements" + (reqQueryParams.toString() ? `?${reqQueryParams.toString()}` : "");

        const [requirements, releases, workspaces, repositories] = await Promise.all([
          fetchAllApiPages<RequirementDto>(apiOrigin, reqRoute),
          fetchAllApiPages<ReleaseDto>(apiOrigin, "/api/releases?include_archived=true"),
          fetchAllApiPages<WorkspaceDto>(apiOrigin, "/api/workspaces?include_archived=true"),
          fetchAllApiPages<RepositoryDto>(apiOrigin, "/api/repositories"),
        ]);

        const matchedReleases = releases.filter((rel) => {
          if (!includeArchived && rel.archived_at && !releaseId && !releaseName) return false;
          if (releaseId && rel.id !== releaseId) return false;
          if (releaseDate && rel.release_date !== releaseDate) return false;
          if (releaseName && rel.name.toLowerCase() !== releaseName) return false;
          return true;
        });
        const releaseReqIds =
          releaseDate || releaseName || releaseId
            ? new Set(matchedReleases.flatMap((rel) => rel.requirement_ids ?? []))
            : null;
        const archivedReqIds = new Set(
          releases
            .filter((rel) => Boolean(rel.archived_at))
            .flatMap((rel) => rel.requirement_ids ?? []),
        );

        const repoMap = new Map(repositories.map((item) => [item.id, item.alias]));
        const state = loadState();
        let skippedCancelledInRelease = 0;
        const filtered = requirements.filter((item) => {
          if (releaseReqIds && !releaseReqIds.has(item.id)) return false;
          if (idSet.size > 0) {
            const normKey = item.key.replace(/^#/, "").toLowerCase();
            if (
              !idSet.has(item.id.toLowerCase()) &&
              !idSet.has(item.key.toLowerCase()) &&
              !idSet.has(normKey)
            ) {
              return false;
            }
          }
          if (!includeArchived && !idSet.size) {
            if (item.cancelled_at) {
              if (releaseReqIds) skippedCancelledInRelease += 1;
              return false;
            }
            if (!releaseReqIds && archivedReqIds.has(item.id)) return false;
          }
          if (!keyword) return true;
          return `${item.key} ${item.title} ${item.content_md || ""}`
            .toLowerCase()
            .includes(keyword);
        });

        const limit = hasSpecificFilter ? 50 : 60;
        const items = filtered.slice(0, limit).map((req) => {
          const linkedReleases = releases
            .filter((rel) => (rel.requirement_ids ?? []).includes(req.id))
            .map((rel) => ({
              name: rel.name,
              release_date: rel.release_date,
              ...(rel.archived_at ? { archived: true } : {}),
            }));
          const linkedWorkspaces = workspaces
            .filter((ws) => ws.requirement_id === req.id && !ws.archived_at)
            .map((ws) => ({
              slug: ws.slug,
              description: ws.description,
              kind: state.mounts[ws.id] ? "local" : "virtual",
              repositories: (ws.repositories ?? []).map((row) => ({
                alias: repoMap.get(row.repository_id) || row.repository_id,
                branch: row.branch,
              })),
            }));
          const contentMd = (req.content_md || "").trim();
          const acceptanceItems = (req.acceptance_items ?? [])
            .map((entry) => entry.content.trim())
            .filter(Boolean);
          return {
            id: req.id,
            key: req.key,
            title: req.title,
            ...(req.owner ? { owner: req.owner } : {}),
            ...(req.cancelled_at ? { cancelled: true } : {}),
            ...(includeContent
              ? {
                  content_md: contentMd ? contentMd.slice(0, 1500) : "",
                  acceptance_items: acceptanceItems,
                }
              : {}),
            ...(linkedReleases.length ? { releases: linkedReleases } : {}),
            ...(linkedWorkspaces.length ? { workspaces: linkedWorkspaces } : {}),
          };
        });

        const filterLabel = [
          rawOwner ? `负责人 ${rawOwner}` : "",
          releaseDate ? `发布日期 ${releaseDate}` : "",
          releaseName ? `版本 ${args.release_name}` : "",
          keyword ? `「${args.keyword}」` : "",
          idSet.size ? `${idSet.size} 个指定编号` : "",
        ]
          .filter(Boolean)
          .join(" / ");
        const summary = filterLabel
          ? `按 ${filterLabel} 检索到 ${filtered.length} 条需求${skippedCancelledInRelease ? `（另有 ${skippedCancelledInRelease} 条已取消）` : ""}`
          : `共读取 ${filtered.length} 条需求`;

        return {
          summary,
          data: {
            total: filtered.length,
            returned: items.length,
            ...(filtered.length > items.length ? { truncated: true } : {}),
            ...(skippedCancelledInRelease ? { cancelled_excluded: skippedCancelledInRelease } : {}),
            ...(releaseReqIds
              ? {
                  matched_releases: matchedReleases.map((rel) => ({
                    id: rel.id,
                    name: rel.name,
                    release_date: rel.release_date,
                    notes_md: (rel.notes_md || "").trim(),
                  })),
                }
              : {}),
            items,
          },
        };
      },
    },
    {
      name: "list_repositories",
      label: "查询仓库目录",
      category: "Repositories",
      description: "查询已登记仓库及其远程地址、基线分支与当前电脑是否已克隆。",
      parameters: {
        type: "object",
        properties: {
          keyword: { type: "string", description: "可选，按仓库别名模糊过滤" },
        },
      },
      execute: async (args) => {
        const keyword = String(args.keyword || "")
          .trim()
          .toLowerCase();
        const state = loadState();
        const repositories = await fetchAllApiPages<RepositoryDto>(apiOrigin, "/api/repositories");
        const filtered = repositories.filter((repo) =>
          keyword ? repo.alias.toLowerCase().includes(keyword) : true,
        );
        const items = filtered.slice(0, 50).map((repo) => ({
          id: repo.id,
          alias: repo.alias,
          remote_url: repo.remote_url,
          commit_compare_branch: repo.commit_compare_branch,
          subpath: repo.subpath || "",
          review_enabled: Boolean(repo.review_enabled),
          local_cloned: Boolean(state.repositoryPaths[repo.id]),
          groups: (repo.groups ?? []).map((g) => ({
            name: g.name,
            is_primary: g.is_primary,
          })),
        }));
        return {
          summary: `共查询到 ${filtered.length} 个已登记仓库`,
          data: { total: filtered.length, items },
        };
      },
    },
    {
      name: "list_repository_groups",
      label: "查询仓库分组模板",
      category: "Repositories",
      description:
        "查询业务模块仓库分组模板（如 ERP价格模块、ERP基础数据 等）及其关联的主要/辅助仓库列表，用于新建 Workspace 时按模块模板快速选定仓库。",
      parameters: {
        type: "object",
        properties: {
          keyword: { type: "string", description: "可选，按分组名称或说明模糊过滤" },
        },
      },
      execute: async (args) => {
        const keyword = String(args.keyword || "")
          .trim()
          .toLowerCase();
        const groups = await fetchRepositoryGroups(apiOrigin);
        const filtered = groups.filter((group) =>
          keyword ? `${group.name} ${group.description}`.toLowerCase().includes(keyword) : true,
        );
        return {
          summary: `共查询到 ${filtered.length} 个仓库分组模板`,
          data: {
            total: filtered.length,
            items: filtered.map((group) => ({
              id: group.id,
              name: group.name,
              description: group.description,
              primary_count: group.primary_count,
              total_count: group.total_count,
              members: group.members.map((member) => ({
                repository_id: member.repository_id,
                alias: member.alias,
                is_primary: member.is_primary,
                commit_compare_branch: member.commit_compare_branch,
              })),
            })),
          },
        };
      },
    },
    {
      name: "list_workspaces",
      label: "查询工作台 Workspace",
      category: "Workspaces",
      description: "查询当前工作台的 Workspace 列表、负责人、关联需求与本机挂载状态。",
      parameters: {
        type: "object",
        properties: {
          owner: {
            type: "string",
            description: "可选，按负责人筛选（支持成员标识、显示名或别名）",
          },
          keyword: { type: "string", description: "可选，按名称或描述过滤" },
        },
      },
      execute: async (args) => {
        const rawOwner = String(args.owner || "").trim();
        const keyword = String(args.keyword || "")
          .trim()
          .toLowerCase();
        const state = loadState();
        const wsRoute = rawOwner
          ? `/api/workspaces?owner=${encodeURIComponent(rawOwner)}`
          : "/api/workspaces";
        const workspaces = await fetchAllApiPages<WorkspaceDto>(apiOrigin, wsRoute);
        const filtered = workspaces.filter((ws) => {
          if (ws.archived_at) return false;
          if (!keyword) return true;
          return `${ws.slug} ${ws.description}`.toLowerCase().includes(keyword);
        });
        const items = filtered.slice(0, 30).map((ws) => ({
          id: ws.id,
          slug: ws.slug,
          ...(ws.owner ? { owner: ws.owner } : {}),
          description: ws.description,
          kind: state.mounts[ws.id] ? "local" : "virtual",
          requirement_id: ws.requirement_id,
          repository_count: ws.repositories?.length ?? 0,
          local_mounted: Boolean(state.mounts[ws.id]),
        }));
        return {
          summary: rawOwner
            ? `按负责人 ${rawOwner} 查询到 ${filtered.length} 个活跃 Workspace`
            : `共查询到 ${filtered.length} 个活跃 Workspace`,
          data: { total: filtered.length, items },
        };
      },
    },
    {
      name: "list_releases",
      label: "查询发布版本排期",
      category: "Releases",
      description:
        "查询发布版本排期，支持按发布日期（release_date）、名称或负责人（owner）过滤，并直接返回版本内所有需求的编号、标题、负责人与取消状态。",
      parameters: {
        type: "object",
        properties: {
          release_date: {
            type: "string",
            description: "可选，按发布日期过滤，格式 YYYY-MM-DD（例如 2026-12-10）",
          },
          keyword: {
            type: "string",
            description: "可选，按版本号名称或说明过滤（例如 V1.9.24）",
          },
          owner: {
            type: "string",
            description: "可选，按需求负责人过滤版本内需求（支持成员标识、显示名或别名）",
          },
          include_archived: { type: "boolean", description: "是否包含已归档版本，默认 false" },
        },
      },
      execute: async (args) => {
        const releaseDate = String(args.release_date || "").trim();
        const rawOwner = String(args.owner || "").trim();
        const keyword = String(args.keyword || "")
          .trim()
          .toLowerCase();
        const includeArchived = Boolean(args.include_archived);
        const [releases, requirements, members] = await Promise.all([
          fetchAllApiPages<ReleaseDto>(
            apiOrigin,
            "/api/releases" + (includeArchived ? "?include_archived=true" : ""),
          ),
          fetchAllApiPages<RequirementDto>(apiOrigin, "/api/requirements?include_archived=true"),
          rawOwner ? fetchTeamMembers(apiOrigin) : Promise.resolve([]),
        ]);
        const resolvedOwner = rawOwner ? resolveOwnerSlug(members, rawOwner) : "";
        const reqMap = new Map(requirements.map((item) => [item.id, item]));
        const filtered = releases.filter((rel) => {
          if (releaseDate && rel.release_date !== releaseDate) return false;
          if (
            keyword &&
            !`${rel.name} ${rel.release_date || ""} ${rel.notes_md || ""}`
              .toLowerCase()
              .includes(keyword)
          ) {
            return false;
          }
          return true;
        });
        const items = filtered.slice(0, 30).map((rel) => {
          const linked = (rel.requirement_ids ?? [])
            .map((rid) => reqMap.get(rid))
            .filter((item): item is RequirementDto => Boolean(item));
          const activeAll = linked.filter((item) => !item.cancelled_at);
          const active = resolvedOwner
            ? activeAll.filter((item) => (item.owner || "").toLowerCase() === resolvedOwner)
            : activeAll;
          const cancelled = linked.filter((item) => Boolean(item.cancelled_at));
          return {
            id: rel.id,
            name: rel.name,
            release_date: rel.release_date,
            ...(rel.notes_md?.trim() ? { notes_md: rel.notes_md.trim() } : {}),
            published: Boolean(rel.published_at),
            archived: Boolean(rel.archived_at),
            active_requirement_count: activeAll.length,
            ...(cancelled.length ? { cancelled_requirement_count: cancelled.length } : {}),
            requirements: active.map((item) => ({
              id: item.id,
              key: item.key,
              title: item.title,
              ...(item.owner ? { owner: item.owner } : {}),
            })),
          };
        });
        return {
          summary: releaseDate
            ? `按发布日期 ${releaseDate} 查询到 ${filtered.length} 个版本排期`
            : `共读取 ${filtered.length} 个版本排期`,
          data: { total: filtered.length, items },
        };
      },
    },
    {
      name: "propose_create_requirement",
      label: "整理创建需求提案",
      category: "Intent · Requirement",
      actionMeta: {
        intent: "create_requirement",
        risk: "normal",
        defaultOutputKey: "id",
        outputFields: ["id", "key", "title"],
      },
      description:
        "生成「创建需求」确认卡片（不会立即写入数据库，等待用户确认）。支持填写编号、标题、Markdown 正文与验收项（代码仓库通过关联 Workspace 挂载）。",
      parameters: {
        type: "object",
        properties: {
          key: {
            type: "string",
            description:
              "可选，需求编号，例如 #35001；用户未提供正式编号时可留空，系统自动分配短临时号 D-001",
          },
          title: { type: "string", description: "需求标题" },
          owner: { type: "string", description: "可选，需求负责人标识（留空默认归属当前成员）" },
          content_md: { type: "string", description: "可选，需求 Markdown 正文" },
          acceptance_items: {
            type: "array",
            items: { type: "string" },
            description: "可选，验收项文本列表",
          },
        },
        required: ["title"],
      },
      execute: async (args) => {
        let key = String(args.key || "").trim();
        const title = String(args.title || "").trim();
        if (!title) throw new Error("创建需求需要提供标题（title）");
        if (!key) {
          try {
            const res = await clientBackendFetch(apiOrigin, "/api/requirements/next-draft-key");
            if (res.ok) {
              const nextDraft = (await res.json()) as { key?: string };
              key = String(nextDraft.key || "").trim();
            }
          } catch {
            // fallback below
          }
          if (!key) key = "D-001";
        }
        const contentMd = String(args.content_md || "").trim();
        const acceptanceItems = Array.isArray(args.acceptance_items)
          ? args.acceptance_items.map((item) => String(item).trim()).filter(Boolean)
          : [];

        const owner = String(args.owner || "").trim();
        const proposal: ChatActionProposal = {
          intent: "create_requirement",
          title: `创建需求 ${key}`,
          payload: {
            key,
            title,
            ...(owner ? { owner } : {}),
            content_md: contentMd,
            acceptance_items: acceptanceItems,
          },
          preview: {
            ...(owner ? { owner } : {}),
            acceptance_count: acceptanceItems.length,
          },
        };
        return {
          summary: `已生成创建需求 ${key}（${title}）确认卡片`,
          data: { status: "proposal_ready", proposal },
          proposal,
        };
      },
    },
    {
      name: "propose_create_workspace",
      label: "整理生成 Workspace 提案",
      category: "Intent · Workspace",
      actionMeta: {
        intent: "create_workspace",
        risk: "normal",
        defaultOutputKey: "id",
        outputFields: ["id", "slug", "path", "kind"],
      },
      description:
        "生成「创建 / 生成 Workspace」确认卡片（不会立即写入或操作本机目录）。可基于已有需求自动带出默认名称和描述，并支持直接指定 repositories 或按仓库分组模板 repository_group 一键带出主要仓库。",
      parameters: {
        type: "object",
        properties: {
          requirement_key_or_id: {
            type: "string",
            description: "可选，要关联的需求编号或 ID，如 #33019 或 req1",
          },
          slug: {
            type: "string",
            description: "可选，Workspace 名称（字母/数字/点/下划线/短横线）；关联需求时可自动生成",
          },
          description: { type: "string", description: "可选，Workspace 描述" },
          kind: {
            type: "string",
            enum: ["local", "virtual"],
            description: "创建类型：local（在本机创建目录并挂载）或 virtual（仅虚拟登记）",
          },
          repository_group: {
            type: "string",
            description:
              "可选，仓库分组模板名称或 ID（如 ERP价格模块）；未显式传 repositories 时自动带出该分组的主要仓库",
          },
          include_secondary_repos: {
            type: "boolean",
            description:
              "与 repository_group 搭配使用，是否同时包含辅助仓库，默认 false（仅主要仓库）",
          },
          default_branch: {
            type: "string",
            description: "与 repository_group 搭配使用，给模板仓库统一设置的默认目标分支名",
          },
          repositories: {
            type: "array",
            description: "可选，显式挂载仓库配置列表",
            items: {
              type: "object",
              properties: {
                alias: { type: "string", description: "已登记仓库别名" },
                branch: { type: "string", description: "目标分支" },
                from_ref: {
                  type: "string",
                  description: "可选，来源基线分支，如 origin/production",
                },
                mode: { type: "string", enum: ["worktree", "checkout"] },
                subpath: { type: "string", description: "可选，子目录" },
              },
              required: ["alias", "branch"],
            },
          },
        },
      },
      execute: async (args) => {
        const state = loadState();
        const [requirements, workspaces, catalog, groups] = await Promise.all([
          fetchAllApiPages<RequirementDto>(apiOrigin, "/api/requirements"),
          fetchAllApiPages<WorkspaceDto>(apiOrigin, "/api/workspaces?include_archived=true"),
          fetchAllApiPages<RepositoryDto>(apiOrigin, "/api/repositories"),
          fetchRepositoryGroups(apiOrigin),
        ]);
        const reqQuery = String(args.requirement_key_or_id || "").trim();
        let linkedReq: RequirementDto | undefined;
        if (reqQuery) {
          linkedReq = findRequirement(requirements, reqQuery);
          if (!linkedReq) {
            throw new Error(
              `找不到需求「${reqQuery}」。若该需求尚未创建且需要一并创建并生成 Workspace，请改用 propose_task_plan 编排多步任务并通过 "$task:t1" 引用。`,
            );
          }
        }

        const usedSlugs = workspaces.map((item) => item.slug);
        const slug =
          String(args.slug || "").trim() ||
          (linkedReq ? deriveWorkspaceSlug(linkedReq.key, usedSlugs) : "");
        if (!slug) throw new Error("请提供 Workspace 名称或指定关联需求");
        const description =
          String(args.description || "").trim() || (linkedReq ? linkedReq.title : "");
        const kind: "local" | "virtual" =
          args.kind === "virtual"
            ? "virtual"
            : args.kind === "local"
              ? "local"
              : state.root
                ? "local"
                : "virtual";

        const rawRepos = Array.isArray(args.repositories)
          ? (args.repositories as Array<{
              alias?: string;
              branch?: string;
              from_ref?: string;
              mode?: string;
              subpath?: string;
            }>)
          : [];

        const resolvedRepos: Array<{
          repository_id: string;
          alias: string;
          branch: string;
          from_ref: string;
          mode: "worktree" | "checkout";
          subpath: string;
        }> = [];

        if (rawRepos.length > 0) {
          for (const entry of rawRepos) {
            const alias = String(entry.alias || "").trim();
            const match = catalog.find(
              (repo) => repo.alias.toLowerCase() === alias.toLowerCase() || repo.id === alias,
            );
            if (!match) {
              throw new Error(
                `仓库「${alias}」尚未登记，可用仓库：${catalog.map((r) => r.alias).join("、") || "无"}`,
              );
            }
            resolvedRepos.push({
              repository_id: match.id,
              alias: match.alias,
              branch: String(entry.branch || "").trim(),
              from_ref: String(entry.from_ref || match.commit_compare_branch || "").trim(),
              mode: entry.mode === "checkout" ? "checkout" : "worktree",
              subpath: String(entry.subpath || match.subpath || "").trim(),
            });
          }
        } else if (String(args.repository_group || "").trim()) {
          const groupQuery = String(args.repository_group || "").trim();
          const group = findRepositoryGroup(groups, groupQuery);
          if (!group) {
            throw new Error(
              `找不到仓库分组模板「${groupQuery}」，可用分组：${groups.map((g) => g.name).join("、") || "无"}`,
            );
          }
          const includeSecondary = Boolean(args.include_secondary_repos);
          const selectedMembers = includeSecondary
            ? group.members
            : group.members.filter((m) => m.is_primary).length > 0
              ? group.members.filter((m) => m.is_primary)
              : group.members;
          const defaultBranch = String(args.default_branch || "").trim();
          for (const member of selectedMembers) {
            resolvedRepos.push({
              repository_id: member.repository_id,
              alias: member.alias,
              branch: defaultBranch,
              from_ref: member.commit_compare_branch || "",
              mode: "worktree",
              subpath: member.subpath || "",
            });
          }
        }

        const targetPath =
          kind === "local" && state.root ? path.join(state.root, `cw-${slug}`) : "";
        const proposal: ChatActionProposal = {
          intent: "create_workspace",
          title: `${kind === "local" ? "生成本地 Workspace" : "创建虚拟 Workspace"}：${slug}`,
          payload: {
            slug,
            description,
            kind,
            requirement_id: linkedReq?.id || null,
            repositories: resolvedRepos,
          },
          preview: {
            requirement_key: linkedReq?.key || "",
            requirement_title: linkedReq?.title || "",
            local_root: state.root,
            target_path: targetPath,
            missing_root: kind === "local" && !state.root,
          },
        };
        return {
          summary: `已生成 ${slug}（${kind === "local" ? "本地挂载" : "虚拟记录"}，${resolvedRepos.length} 个仓库）确认卡片`,
          data: { status: "proposal_ready", proposal },
          proposal,
        };
      },
    },
    {
      name: "propose_schedule_requirement",
      label: "预览版本号并生成需求关联版本提案",
      category: "Intent · Schedule",
      actionMeta: {
        intent: "schedule_requirement",
        risk: "normal",
        defaultOutputKey: "id",
        outputFields: [
          "id",
          "name",
          "release_date",
          "completed_requirement_ids",
          "completed_requirement_keys",
        ],
      },
      description:
        "先调用后端 schedule-preview 预览目标发布日期的版本号变化，再生成「需求关联版本（排期）」确认卡片。支持单条（requirement_key_or_id）或同版本批量多条（requirement_keys_or_ids）。",
      parameters: {
        type: "object",
        properties: {
          requirement_key_or_id: {
            type: "string",
            description: "单条需求编号或 ID（与 requirement_keys_or_ids 二选一）",
          },
          requirement_keys_or_ids: {
            type: "array",
            items: { type: "string" },
            description:
              "多条需求编号或 ID 列表（将多条需求关联到同一版本时使用，合并为 1 个任务）",
          },
          release_date: { type: "string", description: "目标发布日期，格式 YYYY-MM-DD" },
        },
        required: ["release_date"],
      },
      execute: async (args) => {
        const rawList: string[] = [];
        if (Array.isArray(args.requirement_keys_or_ids)) {
          for (const item of args.requirement_keys_or_ids) {
            const s = String(item || "").trim();
            if (s) rawList.push(s);
          }
        }
        const singleQuery = String(args.requirement_key_or_id || "").trim();
        if (singleQuery) rawList.push(singleQuery);
        const queries = [...new Set(rawList)];
        const releaseDate = String(args.release_date || "").trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(releaseDate)) {
          throw new Error("发布日期格式必须为 YYYY-MM-DD");
        }
        if (queries.length === 0) {
          throw new Error("请至少指定一条需要关联版本的需求");
        }
        const requirements = await fetchAllApiPages<RequirementDto>(apiOrigin, "/api/requirements");
        const targets: RequirementDto[] = [];
        const seenIds = new Set<string>();
        for (const q of queries) {
          let found = findRequirement(requirements, q);
          if (!found) {
            const directRes = await fetch(
              `${apiOrigin}/api/requirements/${encodeURIComponent(q)}`,
            ).catch(() => null);
            if (directRes?.ok) {
              const directBody = (await directRes
                .json()
                .catch(() => null)) as RequirementDto | null;
              if (directBody && typeof directBody.id === "string" && directBody.id) {
                found = directBody;
              }
            }
          }
          if (!found) throw new Error(`找不到需求「${q}」`);
          if (!seenIds.has(found.id)) {
            seenIds.add(found.id);
            targets.push(found);
          }
        }
        const primary = targets[0];

        const previewRes = await fetch(
          `${apiOrigin}/api/requirements/${primary.id}/schedule-preview?release_date=${encodeURIComponent(releaseDate)}`,
        );
        const previewBody = (await previewRes.json()) as {
          summary?: string;
          token?: string;
          expected_release_id?: string | null;
          changes?: Array<{
            release_id?: string | null;
            release_date?: string | null;
            from_name?: string | null;
            to_name?: string | null;
            action?: string;
          }>;
          message?: string;
        };
        if (!previewRes.ok) {
          throw new Error(previewBody.message || `排期预览失败（HTTP ${previewRes.status}）`);
        }
        const hasExpectedReleaseId = Object.prototype.hasOwnProperty.call(
          previewBody,
          "expected_release_id",
        );

        const keysPreview =
          targets.length <= 3
            ? targets.map((item) => item.key).join("、")
            : `${targets
                .slice(0, 2)
                .map((item) => item.key)
                .join("、")} 等 ${targets.length} 条需求`;
        const title =
          targets.length === 1
            ? `排期 ${primary.key} → ${releaseDate}`
            : `关联 ${keysPreview} → ${releaseDate}`;
        const summary =
          targets.length === 1
            ? previewBody.summary || ""
            : previewBody.summary
              ? `共 ${targets.length} 条需求（${targets.map((item) => item.key).join("、")}），${previewBody.summary}`
              : `将 ${targets.length} 条需求（${targets.map((item) => item.key).join("、")}）关联到 ${releaseDate}`;

        const proposal: ChatActionProposal = {
          intent: "schedule_requirement",
          title,
          payload: {
            requirement_id: primary.id,
            requirement_key: primary.key,
            requirement_title: primary.title,
            ...(targets.length > 1
              ? {
                  requirements: targets.map((item) => ({
                    requirement_id: item.id,
                    requirement_key: item.key,
                    requirement_title: item.title,
                  })),
                }
              : {}),
            release_date: releaseDate,
            token: previewBody.token || "",
            ...(hasExpectedReleaseId
              ? { expected_release_id: previewBody.expected_release_id ?? null }
              : {}),
          },
          preview: {
            summary,
            changes: previewBody.changes || [],
          },
        };
        return {
          summary: summary || `已预览 ${keysPreview} 关联到 ${releaseDate}`,
          data: { status: "proposal_ready", proposal },
          proposal,
        };
      },
    },
    {
      name: "propose_create_repository",
      label: "整理登记仓库提案",
      category: "Intent · Repository",
      actionMeta: {
        intent: "create_repository",
        risk: "normal",
        defaultOutputKey: "id",
        outputFields: ["id", "alias", "commit_compare_branch", "subpath"],
      },
      description:
        "校验 HTTPS/SSH 仓库地址并生成「添加/登记仓库」确认卡片（可勾选登记后立即克隆到本机）。",
      parameters: {
        type: "object",
        properties: {
          remote_url: {
            type: "string",
            description: "仓库远程地址（HTTPS 或 SSH，禁止含密码/令牌）",
          },
          alias: { type: "string", description: "可选，仓库别名，默认从 URL 自动提取" },
          commit_compare_branch: {
            type: "string",
            description: "可选，基线分支，默认 production",
          },
          subpath: { type: "string", description: "可选，默认子目录" },
          review_enabled: { type: "boolean", description: "是否参与版本审查，默认 true" },
          ai_summary_enabled: { type: "boolean", description: "是否自动 AI 摘要，默认 false" },
          clone_after_create: {
            type: "boolean",
            description: "登记后是否立即克隆到本机，默认 false",
          },
        },
        required: ["remote_url"],
      },
      execute: async (args) => {
        const remoteUrl = validateRemoteUrl(String(args.remote_url || ""));
        const alias = String(args.alias || "").trim() || deriveRepositoryAlias(remoteUrl);
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(alias)) {
          throw new Error("仓库别名仅支持字母、数字、点、下划线和短横线");
        }
        const catalog = await fetchAllApiPages<RepositoryDto>(apiOrigin, "/api/repositories");
        if (catalog.some((repo) => repo.alias.toLowerCase() === alias.toLowerCase())) {
          throw new Error(`仓库别名「${alias}」已存在`);
        }
        const state = loadState();
        const cloneAfter = Boolean(args.clone_after_create);
        const proposal: ChatActionProposal = {
          intent: "create_repository",
          title: `登记仓库：${alias}`,
          payload: {
            alias,
            remote_url: remoteUrl,
            commit_compare_branch:
              String(args.commit_compare_branch || "production").trim() || "production",
            subpath: String(args.subpath || "").trim(),
            review_enabled: args.review_enabled === undefined ? true : Boolean(args.review_enabled),
            ai_summary_enabled: Boolean(args.ai_summary_enabled),
            clone_after_create: cloneAfter,
          },
          preview: {
            local_root: state.root,
            missing_root: cloneAfter && !state.root,
          },
        };
        return {
          summary: `已校验地址并生成登记仓库 ${alias} 确认卡片`,
          data: { status: "proposal_ready", proposal },
          proposal,
        };
      },
    },
    {
      name: "propose_delete_requirement",
      label: "整理删除需求提案",
      category: "Intent · Requirement",
      actionMeta: {
        intent: "delete_requirement",
        risk: "normal",
        defaultOutputKey: "id",
        outputFields: ["id", "key", "mode"],
      },
      description:
        "生成「取消 / 彻底删除需求」确认卡片（不会立即写入或删除，等待用户确认）。默认采用可恢复的「取消需求（进入归档中心）」，也支持在卡片中切换为「彻底删除（不可恢复）」。已归档版本内的需求会被拦截。",
      parameters: {
        type: "object",
        properties: {
          requirement_key_or_id: {
            type: "string",
            description: "要删除或取消的需求编号、精确标题或 ID，例如 #35001、D-001",
          },
          mode: {
            type: "string",
            enum: ["cancel", "permanent"],
            description:
              "可选，默认 cancel（取消需求并进入归档中心，可随时恢复）；仅当用户明确要求彻底/永久/物理删除，或需求本身已处于取消状态时传 permanent",
          },
        },
        required: ["requirement_key_or_id"],
      },
      execute: async (args) => {
        const reqQuery = String(args.requirement_key_or_id || "").trim();
        const state = loadState();
        const [requirements, releases, workspaces] = await Promise.all([
          fetchAllApiPages<RequirementDto>(apiOrigin, "/api/requirements?include_archived=true"),
          fetchAllApiPages<ReleaseDto>(apiOrigin, "/api/releases?include_archived=true"),
          fetchAllApiPages<WorkspaceDto>(apiOrigin, "/api/workspaces?include_archived=true"),
        ]);
        const target = resolveRequirementStrict(requirements, reqQuery, "删除");
        const linkedReleases = releases.filter((rel) =>
          (rel.requirement_ids ?? []).includes(target.id),
        );
        const archivedRelease = linkedReleases.find((rel) => Boolean(rel.archived_at));
        if (archivedRelease) {
          throw new Error(
            `需求 ${target.key} 属于已归档版本 ${archivedRelease.name}，已归档内容不可删除，请先在归档中心恢复该版本`,
          );
        }
        const alreadyCancelled = Boolean(target.cancelled_at);
        const mode: "cancel" | "permanent" =
          alreadyCancelled || args.mode === "permanent" ? "permanent" : "cancel";
        const linkedWorkspaces = workspaces
          .filter((ws) => ws.requirement_id === target.id && !ws.archived_at)
          .map((ws) => ({
            id: ws.id,
            slug: ws.slug,
            kind: state.mounts[ws.id] ? "local" : "virtual",
            local_mounted: Boolean(state.mounts[ws.id]),
          }));
        const teamEnabledForDelete = isTeamModeEnabled(state);
        const currentMember = teamEnabledForDelete ? state.team?.member || "" : "";
        const targetOwner = teamEnabledForDelete ? target.owner || "" : "";
        const crossOwnerWarning =
          teamEnabledForDelete && targetOwner && currentMember && targetOwner !== currentMember
            ? `注意：该需求当前负责人为 ${targetOwner}`
            : "";
        const proposal: ChatActionProposal = {
          intent: "delete_requirement",
          title: `${mode === "permanent" ? "彻底删除需求" : "取消需求"} ${target.key}${crossOwnerWarning ? `（负责人：${targetOwner}）` : ""}`,
          payload: {
            requirement_id: target.id,
            requirement_key: target.key,
            requirement_title: target.title,
            mode,
          },
          preview: {
            requirement_key: target.key,
            requirement_title: target.title,
            ...(targetOwner ? { owner: targetOwner } : {}),
            ...(crossOwnerWarning ? { owner_warning: crossOwnerWarning } : {}),
            already_cancelled: alreadyCancelled,
            linked_releases: linkedReleases.map((rel) => ({
              id: rel.id,
              name: rel.name,
              release_date: rel.release_date,
            })),
            linked_workspaces: linkedWorkspaces,
          },
        };
        return {
          summary: `已生成${mode === "permanent" ? "彻底删除" : "取消"}需求 ${target.key}（${target.title}）确认卡片`,
          data: { status: "proposal_ready", proposal },
          proposal,
        };
      },
    },
    {
      name: "propose_delete_workspace",
      label: "整理删除 Workspace 提案",
      category: "Intent · Workspace",
      actionMeta: {
        intent: "delete_workspace",
        risk: "normal",
        defaultOutputKey: "id",
        outputFields: ["id", "slug"],
      },
      description:
        "生成「删除 / 移除 Workspace」确认卡片（不会立即删文件或删记录，等待用户确认）。若当前电脑已挂载本机副本，默认仅移除本机副本并保留共享定义，卡片中允许勾选同步删除定义记录；若未挂载则默认删除 Workspace 定义记录。若本机目录存在未提交/未推送改动或 stash，执行时会自动安全拦截并要求二次确认。",
      parameters: {
        type: "object",
        properties: {
          workspace_slug_or_id: {
            type: "string",
            description: "要删除或移除的 Workspace 名称（slug）或 ID",
          },
          delete_definition: {
            type: "boolean",
            description:
              "可选。有本机副本时默认 false（仅移除本机副本、保留共享定义）；仅当用户明确要求同时删除定义记录，或该 Workspace 当前电脑无本机副本时为 true",
          },
        },
        required: ["workspace_slug_or_id"],
      },
      execute: async (args) => {
        const wsQuery = String(args.workspace_slug_or_id || "").trim();
        const state = loadState();
        const [workspaces, requirements, releases, catalog] = await Promise.all([
          fetchAllApiPages<WorkspaceDto>(apiOrigin, "/api/workspaces?include_archived=true"),
          fetchAllApiPages<RequirementDto>(apiOrigin, "/api/requirements?include_archived=true"),
          fetchAllApiPages<ReleaseDto>(apiOrigin, "/api/releases?include_archived=true"),
          fetchAllApiPages<RepositoryDto>(apiOrigin, "/api/repositories"),
        ]);
        const target = resolveWorkspaceStrict(workspaces, wsQuery, "删除");
        if (!target.requirement_id && target.archived_at) {
          throw new Error(`Workspace「${target.slug}」已归档，请先在归档中心恢复后再执行删除操作`);
        }
        const linkedReq = target.requirement_id
          ? requirements.find((req) => req.id === target.requirement_id)
          : undefined;
        if (linkedReq) {
          const archivedRel = releases.find(
            (rel) => Boolean(rel.archived_at) && (rel.requirement_ids ?? []).includes(linkedReq.id),
          );
          if (archivedRel) {
            throw new Error(
              `Workspace「${target.slug}」关联的需求 ${linkedReq.key} 属于已归档版本 ${archivedRel.name}，请先在归档中心恢复该版本`,
            );
          }
        }
        const mount = state.mounts[target.id];
        const mountedHere = Boolean(mount);
        const deleteDefinition = mountedHere ? args.delete_definition === true : true;
        const repoMap = new Map(catalog.map((repo) => [repo.id, repo.alias]));
        const repositoryAliases = (target.repositories ?? []).map(
          (item) => repoMap.get(item.repository_id) || item.repository_id,
        );
        const title = mountedHere
          ? deleteDefinition
            ? `删除 Workspace 及本机副本：${target.slug}`
            : `移除 Workspace 本机副本：${target.slug}`
          : `删除 Workspace：${target.slug}`;
        const teamEnabledForDelete = isTeamModeEnabled(state);
        const currentMember = teamEnabledForDelete ? state.team?.member || "" : "";
        const targetOwner = teamEnabledForDelete ? target.owner || "" : "";
        const crossOwnerWarning =
          teamEnabledForDelete &&
          targetOwner &&
          currentMember &&
          targetOwner !== currentMember &&
          deleteDefinition
            ? `注意：该 Workspace 当前负责人为 ${targetOwner}`
            : "";
        const proposal: ChatActionProposal = {
          intent: "delete_workspace",
          title: `${title}${crossOwnerWarning ? `（负责人：${targetOwner}）` : ""}`,
          payload: {
            workspace_id: target.id,
            slug: target.slug,
            remove_local: mountedHere,
            delete_definition: deleteDefinition,
            discard_changes: false,
          },
          preview: {
            slug: target.slug,
            ...(targetOwner ? { owner: targetOwner } : {}),
            description: target.description,
            kind: mountedHere ? "local" : "virtual",
            mounted_here: mountedHere,
            local_path: mount?.directory || "",
            requirement_key: linkedReq?.key || "",
            requirement_title: linkedReq?.title || "",
            repository_aliases: repositoryAliases,
            requires_confirmation: false,
            warnings: crossOwnerWarning ? [crossOwnerWarning] : [],
          },
        };
        return {
          summary: mountedHere
            ? `已生成${deleteDefinition ? "删除本机副本及定义" : "移除本机副本"} ${target.slug} 确认卡片`
            : `已生成删除 Workspace ${target.slug} 确认卡片`,
          data: { status: "proposal_ready", proposal },
          proposal,
        };
      },
    },
    {
      name: "search_chat_history",
      label: "检索跨会话历史消息",
      category: "Memory",
      description:
        "按关键词在数据库全部历史对话消息中精确检索（SQL WHERE 条件下推），用于找回早期轮次或以往会话里讨论过的结论、排期、接口名或决策。",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "必填，检索关键词（如需求号、接口名或决策主题）" },
          session_id: { type: "string", description: "可选，限定在某一条会话 ID 内检索" },
          limit: { type: "integer", minimum: 1, maximum: 30, description: "返回条数上限，默认 10" },
        },
        required: ["query"],
      },
      execute: async (args) => {
        const query = String(args.query || "").trim();
        if (!query) throw new Error("请提供历史检索关键词 query");
        const limit = Math.max(1, Math.min(30, Number(args.limit) || 10));
        const params = new URLSearchParams({ q: query, limit: String(limit) });
        if (typeof args.session_id === "string" && args.session_id.trim()) {
          params.set("session_id", args.session_id.trim());
        }
        const res = await clientBackendFetch(
          apiOrigin,
          `/api/chats/messages/search?${params.toString()}`,
        );
        if (!res.ok) {
          throw new Error(`跨会话历史检索失败（HTTP ${res.status}）`);
        }
        const body = (await res.json()) as {
          query: string;
          total: number;
          items: Array<{
            message_id: string;
            session_id: string;
            session_title: string;
            seq: number;
            role: string;
            snippet: string;
            created_at: string;
          }>;
        };
        workflowOptions?.recorder?.emit({
          agentId: "main",
          kind: "memory_event",
          title: `跨会话历史检索「${query}」（命中 ${body.items.length}/${body.total} 条）`,
          source: {
            file: "frontend/client/agent-tools.ts",
            fn: "createChatAgentTools.search_chat_history",
          },
          data: {
            phase: "history_search",
            query,
            total: body.total,
            returned: body.items.length,
            hits: body.items.slice(0, 6).map((h) => ({
              sessionTitle: h.session_title,
              seq: h.seq,
              role: h.role,
              snippet: h.snippet.slice(0, 140),
            })),
          },
        });
        return {
          summary: `历史检索「${query}」命中 ${body.total} 条（返回前 ${body.items.length} 条）`,
          data: body,
        };
      },
    },
    {
      name: "search_long_term_memory",
      label: "查询本机长期记忆",
      category: "Memory",
      description: "检索本机持久化的跨会话长期记忆（用户偏好、项目事实、历史技术决策与踩坑经验）。",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "可选，检索关键词；留空返回高优先级记忆" },
          kind: {
            type: "string",
            enum: ["preference", "project_fact", "decision", "lesson"],
            description: "可选，按记忆类型过滤",
          },
          limit: { type: "integer", minimum: 1, maximum: 20, description: "返回条数上限，默认 8" },
        },
      },
      execute: async (args) => {
        const query = String(args.query || "").trim();
        const kind =
          typeof args.kind === "string" &&
          ["preference", "project_fact", "decision", "lesson"].includes(args.kind)
            ? (args.kind as LongTermMemoryKind)
            : undefined;
        const limit = Math.max(1, Math.min(20, Number(args.limit) || 8));
        const result = recallLongTermMemories(memoryHome, {
          query,
          ...(kind ? { kind } : {}),
          limit,
          touchHitCount: true,
        });
        workflowOptions?.recorder?.emit({
          agentId: "main",
          kind: "memory_event",
          title: `检索长期记忆（命中 ${result.recalled.length}/${result.totalStored} 条）`,
          source: {
            file: "frontend/client/runtime/ai/long-term-memory.ts",
            fn: "recallLongTermMemories",
          },
          data: {
            phase: "recall",
            query,
            ...(kind ? { kind } : {}),
            totalStored: result.totalStored,
            recalledCount: result.recalled.length,
            items: result.recalled.map((item) => ({
              id: item.id,
              kind: item.kind,
              title: item.title,
              score: item.score,
              matchedTerms: item.matchedTerms,
            })),
          },
        });
        return {
          summary: `检索到 ${result.recalled.length} 条长期记忆（共存储 ${result.totalStored} 条）`,
          data: result,
        };
      },
    },
    {
      name: "save_long_term_memory",
      label: "沉淀本机长期记忆",
      category: "Memory",
      description:
        "将用户明确要求记住的长期偏好、项目架构事实、关键技术决策或踩坑经验持久化保存到本机长期记忆库（自动去重，跨会话生效）。",
      parameters: {
        type: "object",
        properties: {
          kind: {
            type: "string",
            enum: ["preference", "project_fact", "decision", "lesson"],
            description:
              "记忆分类：preference(用户偏好) / project_fact(项目事实) / decision(技术决策) / lesson(踩坑经验)",
          },
          title: { type: "string", minLength: 2, maxLength: 120, description: "简短标题" },
          content: {
            type: "string",
            minLength: 2,
            maxLength: 1200,
            description: "清晰准确的记忆内容",
          },
          tags: {
            type: "array",
            items: { type: "string" },
            description: "可选，关联仓库/模块/主题标签列表",
          },
          pinned: { type: "boolean", description: "可选，是否置顶（每轮优先召回）" },
        },
        required: ["kind", "title", "content"],
      },
      execute: async (args) => {
        const saved = saveLongTermMemory(memoryHome, {
          kind: args.kind as LongTermMemoryKind,
          title: String(args.title || ""),
          content: String(args.content || ""),
          tags: Array.isArray(args.tags) ? args.tags.map(String) : [],
          pinned: Boolean(args.pinned),
          ...(workflowOptions?.sessionId ? { sourceSessionId: workflowOptions.sessionId } : {}),
        });
        workflowOptions?.recorder?.emit({
          agentId: "main",
          kind: "memory_event",
          title: `${saved.deduplicated ? "更新" : "新增"}本机长期记忆：${saved.entry.title}`,
          source: {
            file: "frontend/client/runtime/ai/long-term-memory.ts",
            fn: "saveLongTermMemory",
          },
          data: {
            phase: "save",
            deduplicated: saved.deduplicated,
            entry: saved.entry,
          },
        });
        return {
          summary: `${saved.deduplicated ? "已更新" : "已沉淀"}长期记忆「${saved.entry.title}」`,
          data: saved,
        };
      },
    },
    {
      name: "propose_upsert_mcp_server",
      label: "准备添加或更新本机 MCP Server",
      category: "本机配置",
      actionMeta: {
        intent: "upsert_mcp_server",
        risk: "normal",
        defaultOutputKey: "tool_count",
        outputFields: ["server", "tool_count"],
      },
      description:
        "生成确认卡片，将用户提供的 MCP Server 配置（支持 stdio command/args/env 或 http url/headers）添加到当前电脑本机客户端设置，并在确认后自动探测可用工具。禁止直接落盘，必须先出确认卡片。",
      parameters: {
        type: "object",
        properties: {
          id: {
            type: "string",
            minLength: 1,
            maxLength: 64,
            description: "唯一标识符（仅支持字母、数字、._-，如 erp-mysql-staging）",
          },
          name: {
            type: "string",
            maxLength: 80,
            description: "展示名称，留空时默认与 id 相同",
          },
          transport: {
            type: "string",
            enum: ["stdio", "http"],
            description: "传输协议：本地命令行用 stdio，远程端点用 http",
          },
          command: { type: "string", description: "stdio 协议的启动命令（如 uvx、npx、node）" },
          args: {
            type: "array",
            items: { type: "string" },
            description: "stdio 协议的命令参数数组",
          },
          cwd: { type: "string", description: "可选，stdio 工作目录" },
          env: {
            type: "object",
            additionalProperties: { type: "string" },
            description: "可选，stdio 环境变量键值映射",
          },
          url: { type: "string", description: "http 协议的 MCP 服务 URL" },
          headers: {
            type: "object",
            additionalProperties: { type: "string" },
            description: "可选，http 请求头键值映射",
          },
          approval_policy: {
            type: "string",
            enum: ["always_confirm_writes", "confirm_all", "auto_readonly"],
            description: "写工具审批策略，默认 always_confirm_writes",
          },
          enabled: { type: "boolean", description: "是否启用，默认 true" },
        },
        required: ["id"],
      },
      execute: async (args) => {
        const rawId = String(args.id || "").trim();
        const rawName = String(args.name || rawId).trim();
        const inferredTransport: "stdio" | "http" =
          args.transport === "http" || (!args.command && Boolean(args.url)) ? "http" : "stdio";
        const rawEnv =
          args.env && typeof args.env === "object" && !Array.isArray(args.env)
            ? Object.fromEntries(
                Object.entries(args.env as Record<string, unknown>).map(([k, v]) => [
                  k,
                  String(v ?? ""),
                ]),
              )
            : undefined;
        const rawHeaders =
          args.headers && typeof args.headers === "object" && !Array.isArray(args.headers)
            ? Object.fromEntries(
                Object.entries(args.headers as Record<string, unknown>).map(([k, v]) => [
                  k,
                  String(v ?? ""),
                ]),
              )
            : undefined;
        const existing = (loadState().mcpServers ?? []).find((item) => item.id === rawId);
        const normalized = normalizeIncomingMcpServer(
          {
            id: rawId,
            name: rawName,
            transport: inferredTransport,
            command: typeof args.command === "string" ? args.command : undefined,
            args: Array.isArray(args.args) ? args.args.map(String) : undefined,
            cwd: typeof args.cwd === "string" ? args.cwd : undefined,
            env: rawEnv,
            url: typeof args.url === "string" ? args.url : undefined,
            headers: rawHeaders,
            approvalPolicy: args.approval_policy as McpApprovalPolicy | undefined,
            enabled: args.enabled === undefined ? true : Boolean(args.enabled),
          },
          existing,
        );
        const maskMap = (record?: Record<string, string>) =>
          record
            ? Object.fromEntries(
                Object.entries(record).map(([key, value]) => [
                  key,
                  isSensitiveConfigKey(key) && value ? "••••••••" : value,
                ]),
              )
            : {};
        const proposal: ChatActionProposal = {
          intent: "upsert_mcp_server",
          title: `${existing ? "更新" : "添加"}本机 MCP Server：${normalized.name}`,
          payload: {
            id: normalized.id,
            name: normalized.name,
            transport: normalized.transport,
            enabled: normalized.enabled,
            approval_policy: normalized.approvalPolicy,
            ...(normalized.transport === "stdio"
              ? {
                  command: normalized.command || "",
                  args: normalized.args ?? [],
                  ...(normalized.cwd ? { cwd: normalized.cwd } : {}),
                  ...(normalized.env ? { env: normalized.env } : {}),
                }
              : {
                  url: normalized.url || "",
                  ...(normalized.headers ? { headers: normalized.headers } : {}),
                }),
          },
          preview: {
            is_update: Boolean(existing),
            id: normalized.id,
            name: normalized.name,
            transport: normalized.transport,
            approval_policy: normalized.approvalPolicy,
            command_preview:
              normalized.transport === "stdio"
                ? [normalized.command, ...(normalized.args ?? [])].filter(Boolean).join(" ")
                : normalized.url || "",
            masked_env: maskMap(normalized.env),
            masked_headers: maskMap(normalized.headers),
          },
        };
        return {
          summary: `已生成「${proposal.title}」确认卡片，待用户确认后写入本机客户端并探测工具`,
          data: { proposal },
          proposal,
        };
      },
    },
    ...createChatUpdateTools(apiOrigin, loadState),
    ...createChatWorkflowTools(apiOrigin, loadState, workflowOptions),
    ...createSystemControlTools({
      app: workflowOptions?.app,
      apiOrigin,
      home: memoryHome,
      loadState,
      updateManager: workflowOptions?.updateManager,
      pipelineWatcher: workflowOptions?.pipelineWatcher,
    }),
    ...(teamEnabled ? createChatCollaborationTools(apiOrigin, loadState) : []),
  ];

  return [
    ...baseTools,
    createTaskPlanTool(apiOrigin, loadState, [
      ...baseTools,
      ...(workflowOptions?.extraDelegateTools ?? []),
    ]),
  ];
}
