import path from "node:path";
import {
  extractTaskDependencies,
  hasTaskExpression,
  validateTaskDependencyGraph,
  type ChatActionProposal,
  type ChatAgentTool,
} from "./runtime/index.ts";
import type { ClientState } from "./state.ts";
import type { SingleActionIntent, TaskPlanItem } from "./agent-action-executor.ts";
import { clientBackendFetch } from "./api-client.ts";
import {
  deriveWorkspaceSlug,
  fetchAllApiPages,
  fetchRepositoryGroups,
  findRepositoryGroup,
  findRequirement,
  parseTaskRef,
  type RepositoryDto,
  type RequirementDto,
  type WorkspaceDto,
} from "./agent-tool-helpers.ts";

type PlannedRequirement = {
  taskId: string;
  key: string;
  title: string;
};

type PlannedRepository = {
  taskId: string;
  alias: string;
  commit_compare_branch: string;
  subpath: string;
};

type PlannedWorkspace = {
  taskId: string;
  slug: string;
  description: string;
  kind: "local" | "virtual";
};

type RawTaskInput = {
  id?: string;
  tool?: string;
  intent?: string;
  title?: string;
  depends_on?: string[];
  params?: Record<string, unknown>;
};

function incrementDraftKey(key: string, offset: number): string {
  if (offset <= 0) return key;
  const match = key.match(/^D-(\d+)$/);
  if (!match) return `${key}-${offset + 1}`;
  const width = match[1].length;
  const num = Number.parseInt(match[1], 10) + offset;
  return `D-${String(num).padStart(width, "0")}`;
}

function matchPlannedRequirement(
  plannedReqs: PlannedRequirement[],
  query: string,
): PlannedRequirement | undefined {
  const refId = parseTaskRef(query);
  if (refId) {
    return plannedReqs.find((item) => item.taskId === refId);
  }
  const needle = query.trim().toLowerCase();
  if (!needle) return undefined;
  return (
    plannedReqs.find((item) => item.key.toLowerCase() === needle) ||
    plannedReqs.find(
      (item) => item.key.replace(/^#/, "").toLowerCase() === needle.replace(/^#/, ""),
    ) ||
    plannedReqs.find((item) => item.title.trim().toLowerCase() === needle) ||
    plannedReqs.find((item) => item.title.toLowerCase().includes(needle))
  );
}

function matchPlannedRepository(
  plannedRepos: PlannedRepository[],
  query: string,
): PlannedRepository | undefined {
  const refId = parseTaskRef(query);
  if (refId) {
    return plannedRepos.find((item) => item.taskId === refId);
  }
  const needle = query.trim().toLowerCase();
  if (!needle) return undefined;
  return plannedRepos.find((item) => item.alias.toLowerCase() === needle);
}

function uniqueDeps(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

function isProposalDestructive(
  intent: SingleActionIntent,
  metaRisk: "normal" | "destructive" | "external",
  payload: Record<string, unknown>,
  preview: Record<string, unknown>,
): boolean {
  if (metaRisk !== "normal") return true;
  if (intent === "delete_requirement" && payload.mode === "permanent") return true;
  if (intent === "delete_workspace" && payload.delete_definition === true) return true;
  if (intent === "update_release" && preview.merged === true) return true;
  if (intent === "manage_repository_group" && payload.action === "delete") return true;
  return false;
}

function derivePlanTitle(tasks: TaskPlanItem[]): string {
  if (tasks.length === 0) return "任务执行计划";
  if (tasks.length === 2) {
    const [first, second] = tasks;
    if (first.intent === "create_requirement" && second.intent === "create_workspace") {
      const key = String(first.payload.key || "").trim();
      const kindLabel = second.payload.kind === "virtual" ? "虚拟 Workspace" : "本地 Workspace";
      return key ? `创建需求 ${key} 并生成${kindLabel}` : `创建需求并生成${kindLabel}`;
    }
    if (first.intent === "create_requirement" && second.intent === "schedule_requirement") {
      const key = String(first.payload.key || "").trim();
      const date = String(second.payload.release_date || "").trim();
      return key && date ? `创建需求 ${key} 并排期至 ${date}` : "创建需求并安排排期";
    }
    if (first.intent === "schedule_requirement" && second.intent === "archive_release") {
      const reqItems = Array.isArray(first.payload.requirements)
        ? (first.payload.requirements as Array<{ requirement_key?: string }>)
        : [];
      const keys =
        reqItems.length > 0
          ? reqItems.map((item) => String(item.requirement_key || "").trim()).filter(Boolean)
          : [String(first.payload.requirement_key || "").trim()].filter(Boolean);
      const keyLabel =
        keys.length <= 3
          ? keys.join("、")
          : `${keys.slice(0, 2).join("、")} 等 ${keys.length} 条需求`;
      const date = String(
        first.payload.release_date ||
          second.payload.release_date ||
          second.payload.release_name ||
          "",
      ).trim();
      if (keyLabel && date) return `${keyLabel} 关联 ${date} 并归档`;
      if (date) return `关联需求至 ${date} 并归档`;
      return "需求关联版本并归档";
    }
  }
  return `任务计划（共 ${tasks.length} 步）：${tasks[0].title}`;
}

/**
 * 通用多步任务编排工具（Tool-Driven）：
 * - 从 `delegateTools` 动态发现所有声明了 `actionMeta` 的内置写工具与外部 MCP 工具，彻底消除手工白名单；
 * - 支持任意节点通过 `"$task:<id>.<field>"`、`"$task:<id>"` 或 `"${$task:<id>.<field>}"` 引用前置节点输出；
 * - 含 `$task:*` 表达式的步骤自动走延迟编译（执行到该步时先求值再调用目标工具生成实时 payload 与 preview）。
 */
export function createTaskPlanTool(
  apiOrigin: string,
  loadState: () => ClientState,
  delegateTools: ChatAgentTool[],
): ChatAgentTool {
  const actionTools = delegateTools.filter((tool) => Boolean(tool.actionMeta));
  const toolByName = new Map(actionTools.map((tool) => [tool.name, tool]));
  const toolByIntent = new Map<SingleActionIntent, ChatAgentTool>();
  for (const tool of actionTools) {
    const intent = tool.actionMeta!.intent;
    if (!toolByIntent.has(intent) || tool.kind !== "mcp") {
      if (!toolByIntent.has(intent)) {
        toolByIntent.set(intent, tool);
      }
    }
  }

  const availableIntents = [...toolByIntent.keys()];
  const availableToolNames = actionTools.map((tool) => tool.name);
  const catalogBrief = actionTools
    .slice(0, 30)
    .map((tool) => {
      const meta = tool.actionMeta!;
      return `${tool.name}[${meta.intent} -> ${meta.outputFields.join(",")}]`;
    })
    .join("；");

  return {
    name: "propose_task_plan",
    label: "编排多步任务计划",
    category: "Intent · Task Plan",
    description:
      `通用多步任务编排工具：可将当前会话中任意写操作工具（内置 20+ propose_* 与 MCP 工具）自由串联为有序可编辑的「任务执行计划」卡片，由用户核对后顺序执行。` +
      `规则：1）每个步骤优先用 tool（或 intent）指定目标工具，params 与该工具入参完全一致；` +
      `2）后续步骤引用前置步骤产出时，可在 params 任意字段使用 "$task:t1.id"、"$task:t1.slug"、"$task:t1.name"、"$task:t1" 或插值 "\${$task:t1.key}"，系统会在前置完成后自动代入并延迟编译最新预览；` +
      `3）多条需求关联同一版本时合并为 1 个 schedule_requirement（传 requirement_keys_or_ids）；create_workspace(kind='local') 已内置仓库挂载无需拆分；` +
      `4）若需在计划执行完毕后回流真实结果继续动态决策，传 after_execute="continue_agent"。` +
      `当前可编排工具及输出字段：${catalogBrief}`,
    parameters: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description: "可选，整组任务计划的简洁标题",
        },
        summary: {
          type: "string",
          description: "可选，一句话概括整体执行顺序与产出",
        },
        tasks: {
          type: "array",
          minItems: 1,
          maxItems: 8,
          description: "按执行顺序排列的步骤数组",
          items: {
            type: "object",
            properties: {
              id: {
                type: "string",
                description: "可选步骤 ID（默认 t1、t2…），供后续步骤通过 $task:<id>.<field> 引用",
              },
              tool: {
                type: "string",
                enum: availableToolNames,
                description:
                  "推荐，目标写操作工具名（如 propose_schedule_requirement、propose_archive_release、propose_send_notification、propose_open_workspace_tool、propose_dispatch_workers 或 MCP 工具名）",
              },
              intent: {
                type: "string",
                enum: availableIntents,
                description: "可选，与 tool 二选一；目标动作意图标识（自动映射到对应工具）",
              },
              title: {
                type: "string",
                description: "可选，步骤标题；省略时由系统根据真实参数自动生成",
              },
              depends_on: {
                type: "array",
                items: { type: "string" },
                description: "可选，前置依赖步骤 ID 列表（引用的 $task:<id> 会自动加入依赖）",
              },
              params: {
                type: "object",
                description:
                  '该步骤传给目标工具的业务参数；任意字段支持 "$task:t1.id" / "$task:t1" / "${$task:t1.key}" 引用前置节点输出。',
              },
            },
            required: ["params"],
          },
        },
      },
      required: ["tasks"],
    },
    execute: async (args) => {
      const rawTasks = Array.isArray(args.tasks) ? (args.tasks as RawTaskInput[]) : [];
      if (rawTasks.length === 0) {
        throw new Error("任务计划至少需要包含 1 个步骤");
      }
      if (rawTasks.length > 8) {
        throw new Error("单个任务计划最多支持 8 个步骤");
      }

      const state = loadState();
      let cachedWorkspaceContext: {
        requirements: RequirementDto[];
        workspaces: WorkspaceDto[];
        catalog: RepositoryDto[];
        groups: Awaited<ReturnType<typeof fetchRepositoryGroups>>;
        usedSlugs: string[];
      } | null = null;
      const loadWorkspaceContext = async () => {
        if (!cachedWorkspaceContext) {
          const [requirements, workspaces, catalog, groups] = await Promise.all([
            fetchAllApiPages<RequirementDto>(apiOrigin, "/api/requirements"),
            fetchAllApiPages<WorkspaceDto>(apiOrigin, "/api/workspaces?include_archived=true"),
            fetchAllApiPages<RepositoryDto>(apiOrigin, "/api/repositories"),
            fetchRepositoryGroups(apiOrigin),
          ]);
          cachedWorkspaceContext = {
            requirements,
            workspaces,
            catalog,
            groups,
            usedSlugs: workspaces.map((item) => item.slug),
          };
        }
        return cachedWorkspaceContext;
      };

      let baseDraftKey = "";
      let draftOffset = 0;
      const allocateDraftKey = async () => {
        if (!baseDraftKey) {
          try {
            const res = await clientBackendFetch(apiOrigin, "/api/requirements/next-draft-key");
            if (res.ok) {
              const body = (await res.json()) as { key?: string };
              baseDraftKey = String(body.key || "").trim();
            }
          } catch {
            // fallback below
          }
          if (!baseDraftKey) baseDraftKey = "D-001";
        }
        const key = incrementDraftKey(baseDraftKey, draftOffset);
        draftOffset += 1;
        return key;
      };

      const plannedReqs: PlannedRequirement[] = [];
      const plannedRepos: PlannedRepository[] = [];
      const plannedWorkspaces: PlannedWorkspace[] = [];
      const seenTaskIds = new Set<string>();
      const builtTasks: TaskPlanItem[] = [];

      for (let idx = 0; idx < rawTasks.length; idx += 1) {
        const raw = rawTasks[idx];
        const taskId = String(raw.id || `t${idx + 1}`).trim() || `t${idx + 1}`;
        if (seenTaskIds.has(taskId)) {
          throw new Error(`任务步骤 ID 重复：${taskId}`);
        }
        seenTaskIds.add(taskId);

        const toolQuery = String(raw.tool || "").trim();
        const intentQuery = String(raw.intent || "").trim() as SingleActionIntent;
        const delegateTool = toolQuery
          ? toolByName.get(toolQuery)
          : intentQuery
            ? toolByIntent.get(intentQuery)
            : undefined;
        if (!delegateTool || !delegateTool.actionMeta) {
          const label = toolQuery || intentQuery || "(空)";
          throw new Error(`任务计划不支持该步骤工具/动作：${label}`);
        }

        const meta = delegateTool.actionMeta;
        const intent = meta.intent;
        const params =
          raw.params && typeof raw.params === "object"
            ? ({ ...(raw.params as Record<string, unknown>) } as Record<string, unknown>)
            : {};

        const explicitDeps = Array.isArray(raw.depends_on)
          ? raw.depends_on.map((item) => String(item).trim()).filter(Boolean)
          : [];
        const inferredDeps = extractTaskDependencies(params);
        const deps = uniqueDeps([...explicitDeps, ...inferredDeps]);
        for (const depId of deps) {
          if (!builtTasks.some((t) => t.id === depId)) {
            throw new Error(`步骤 ${taskId} 依赖的前置步骤「${depId}」不存在或排在当前步骤之后`);
          }
        }

        // 特化前端前置可编辑体验：当 create_workspace 引用上游尚未落库的 create_requirement / create_repository 时，
        // 预先构建可编辑的仓库/分支表单（保留 requirement_ref / repository_ref 供执行器与前端联动编辑）。
        const isPreEditableWorkspace =
          intent === "create_workspace" &&
          (plannedReqs.length > 0 || plannedRepos.length > 0) &&
          (hasTaskExpression(params) ||
            (!String(params.requirement_key_or_id || "").trim() &&
              (plannedReqs.some((r) => deps.includes(r.taskId)) ||
                (plannedReqs.length === 1 &&
                  (!Array.isArray(params.repositories) || params.repositories.length === 0)))));

        if (isPreEditableWorkspace) {
          const wsCtx = await loadWorkspaceContext();
          const reqQuery = String(params.requirement_key_or_id || "").trim();
          let linkedExistingReq: RequirementDto | undefined;
          let linkedPlannedReq: PlannedRequirement | undefined;

          if (reqQuery) {
            linkedPlannedReq = matchPlannedRequirement(plannedReqs, reqQuery);
            if (!linkedPlannedReq) {
              if (parseTaskRef(reqQuery)) {
                throw new Error(`步骤 ${taskId} 引用的需求步骤「${reqQuery}」不存在`);
              }
              linkedExistingReq = findRequirement(wsCtx.requirements, reqQuery);
              if (!linkedExistingReq) {
                throw new Error(`找不到需求「${reqQuery}」`);
              }
            }
          } else {
            const depReq = plannedReqs.find((item) => deps.includes(item.taskId));
            if (depReq) {
              linkedPlannedReq = depReq;
            } else if (
              plannedReqs.length === 1 &&
              (!Array.isArray(params.repositories) || params.repositories.length === 0)
            ) {
              linkedPlannedReq = plannedReqs[0];
            }
          }
          if (linkedPlannedReq) deps.push(linkedPlannedReq.taskId);

          const linkedKey = linkedPlannedReq?.key || linkedExistingReq?.key || "";
          const linkedTitle = linkedPlannedReq?.title || linkedExistingReq?.title || "";
          const autoSlug = linkedKey ? deriveWorkspaceSlug(linkedKey, wsCtx.usedSlugs) : "";
          const slug = String(params.slug || "").trim() || autoSlug;
          if (!slug) {
            throw new Error(`步骤 ${taskId}（创建 Workspace）缺少名称或关联需求`);
          }
          wsCtx.usedSlugs.push(slug);

          const description = String(params.description || "").trim() || linkedTitle;
          const kind: "local" | "virtual" =
            params.kind === "virtual"
              ? "virtual"
              : params.kind === "local"
                ? "local"
                : state.root
                  ? "local"
                  : "virtual";

          const rawRepos = Array.isArray(params.repositories)
            ? (params.repositories as Array<{
                alias?: string;
                branch?: string;
                from_ref?: string;
                mode?: string;
                subpath?: string;
              }>)
            : [];
          const resolvedRepos: Array<{
            repository_id: string;
            repository_ref?: string;
            alias: string;
            branch: string;
            from_ref: string;
            mode: "worktree" | "checkout";
            subpath: string;
          }> = [];

          if (rawRepos.length > 0) {
            for (const entry of rawRepos) {
              const aliasQuery = String(entry.alias || "").trim();
              const plannedRepo = matchPlannedRepository(plannedRepos, aliasQuery);
              if (plannedRepo) {
                deps.push(plannedRepo.taskId);
                resolvedRepos.push({
                  repository_id: "",
                  repository_ref: `$task:${plannedRepo.taskId}`,
                  alias: plannedRepo.alias,
                  branch: String(entry.branch || "").trim(),
                  from_ref: String(
                    entry.from_ref || plannedRepo.commit_compare_branch || "",
                  ).trim(),
                  mode: entry.mode === "checkout" ? "checkout" : "worktree",
                  subpath: String(entry.subpath || plannedRepo.subpath || "").trim(),
                });
                continue;
              }
              const match = wsCtx.catalog.find(
                (repo) =>
                  repo.alias.toLowerCase() === aliasQuery.toLowerCase() || repo.id === aliasQuery,
              );
              if (!match) {
                throw new Error(
                  `仓库「${aliasQuery}」尚未登记，可用仓库：${wsCtx.catalog.map((r) => r.alias).join("、") || "无"}`,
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
          } else if (String(params.repository_group || "").trim()) {
            const groupQuery = String(params.repository_group || "").trim();
            const group = findRepositoryGroup(wsCtx.groups, groupQuery);
            if (!group) {
              throw new Error(
                `找不到仓库分组模板「${groupQuery}」，可用分组：${wsCtx.groups.map((g) => g.name).join("、") || "无"}`,
              );
            }
            const includeSecondary = Boolean(params.include_secondary_repos);
            const selectedMembers = includeSecondary
              ? group.members
              : group.members.filter((m) => m.is_primary).length > 0
                ? group.members.filter((m) => m.is_primary)
                : group.members;
            const defaultBranch = String(params.default_branch || "").trim();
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

          plannedWorkspaces.push({ taskId, slug, description, kind });
          builtTasks.push({
            id: taskId,
            intent,
            title:
              String(raw.title || "").trim() ||
              `${kind === "local" ? "生成本地 Workspace 并挂载" : "创建虚拟 Workspace"}：${slug}`,
            depends_on: uniqueDeps(deps),
            enabled: true,
            requires_confirm: false,
            default_output_key: meta.defaultOutputKey,
            payload: {
              slug,
              description,
              kind,
              requirement_id: linkedExistingReq?.id || null,
              ...(linkedPlannedReq ? { requirement_ref: `$task:${linkedPlannedReq.taskId}` } : {}),
              repositories: resolvedRepos,
            },
            preview: {
              requirement_key: linkedKey,
              requirement_title: linkedTitle,
              ...(linkedPlannedReq
                ? {
                    initial_requirement_key: linkedPlannedReq.key,
                    initial_requirement_title: linkedPlannedReq.title,
                    auto_slug: autoSlug,
                  }
                : {}),
              local_root: state.root,
              target_path: targetPath,
              missing_root: kind === "local" && !state.root,
            },
            status: "pending",
            result: {},
            error_message: "",
          });
          continue;
        }

        // 通用路径 1：参数含 "$task:*" 动态表达式 -> 延迟编译（执行到本步前统一求值并调用目标工具编译最新预览）
        if (hasTaskExpression(params)) {
          const depList = uniqueDeps(deps);
          const depLabel = depList.join("、") || "前置步骤";
          const deferredPayload: Record<string, unknown> = {};
          if (typeof params.release === "string" && hasTaskExpression(params.release)) {
            deferredPayload.release_ref = params.release;
          }
          if (
            typeof params.requirement_key_or_id === "string" &&
            hasTaskExpression(params.requirement_key_or_id)
          ) {
            deferredPayload.requirement_ref = params.requirement_key_or_id;
          }
          if (typeof params.release_date === "string" && params.release_date.trim()) {
            deferredPayload.release_date = params.release_date.trim();
          }
          const plannedRelDate = (() => {
            if (typeof params.release_date === "string" && params.release_date.trim()) {
              return params.release_date.trim();
            }
            const refTask = builtTasks.find((t) => depList.includes(t.id));
            return typeof refTask?.payload?.release_date === "string"
              ? refTask.payload.release_date
              : "";
          })();
          if (intent === "archive_release" && plannedRelDate) {
            deferredPayload.release_name = plannedRelDate;
            deferredPayload.release_date = plannedRelDate;
          }

          const fallbackTitle = (() => {
            if (intent === "archive_release" && plannedRelDate) {
              return `归档版本 ${plannedRelDate}`;
            }
            if (intent === "schedule_requirement" && plannedRelDate) {
              return `需求关联版本 → ${plannedRelDate}`;
            }
            return `${delegateTool.label}`;
          })();

          builtTasks.push({
            id: taskId,
            intent,
            title: String(raw.title || "").trim() || fallbackTitle,
            depends_on: depList,
            enabled: true,
            requires_confirm: meta.risk !== "normal",
            default_output_key: meta.defaultOutputKey,
            compile: {
              tool_name: delegateTool.name,
              raw_params: params,
              deferred: true,
              ...(meta.defaultOutputKey ? { default_output_key: meta.defaultOutputKey } : {}),
              ...(meta.refreshPreviewBeforeConfirm ? { refresh_before_confirm: true } : {}),
            },
            payload: deferredPayload,
            preview: {
              deferred_preview: true,
              summary: `待前置步骤（${depLabel}）完成后，系统将自动代入真实结果并编译实时预览。`,
              ...(intent === "archive_release"
                ? {
                    release_name: plannedRelDate || "目标版本",
                    release_date: plannedRelDate,
                    plan_summary: `待前置步骤（${depLabel}）完成后，系统将自动拉取最新归档影响预览（含受影响的需求、Workspace 与版本号变更）并暂停确认。`,
                    requirement_count: 0,
                    workspace_count: 0,
                    requirements: [],
                  }
                : {}),
            },
            status: "pending",
            result: {},
            error_message: "",
          });
          continue;
        }

        // 通用路径 2：无上游表达式 -> 立即委托目标工具编译（多条新建需求自动顺序分配临时编号防冲突）
        const compileArgs: Record<string, unknown> = { ...params };
        if (intent === "create_requirement" && !String(compileArgs.key || "").trim()) {
          compileArgs.key = await allocateDraftKey();
        }
        const delegated = await delegateTool.execute(compileArgs);
        if (!delegated.proposal) {
          throw new Error(`步骤 ${taskId}（${delegateTool.name}）未生成有效确认卡片提案`);
        }
        const prop = delegated.proposal;
        const propPayload = prop.payload || {};
        const propPreview = prop.preview || {};

        // 记录已规划实体供后续前置可编辑步骤（如 create_workspace）参考
        if (intent === "create_requirement") {
          plannedReqs.push({
            taskId,
            key: String(propPayload.key || ""),
            title: String(propPayload.title || ""),
          });
        } else if (intent === "create_repository") {
          plannedRepos.push({
            taskId,
            alias: String(propPayload.alias || ""),
            commit_compare_branch: String(propPayload.commit_compare_branch || "production"),
            subpath: String(propPayload.subpath || ""),
          });
        } else if (intent === "create_workspace") {
          plannedWorkspaces.push({
            taskId,
            slug: String(propPayload.slug || ""),
            description: String(propPayload.description || ""),
            kind: propPayload.kind === "virtual" ? "virtual" : "local",
          });
        }

        const needsConfirm = isProposalDestructive(intent, meta.risk, propPayload, propPreview);
        builtTasks.push({
          id: taskId,
          intent,
          title: String(raw.title || "").trim() || prop.title,
          depends_on: uniqueDeps(deps),
          enabled: true,
          requires_confirm: needsConfirm,
          default_output_key: meta.defaultOutputKey,
          compile: {
            tool_name: delegateTool.name,
            raw_params: compileArgs,
            deferred: false,
            ...(meta.defaultOutputKey ? { default_output_key: meta.defaultOutputKey } : {}),
            ...(meta.refreshPreviewBeforeConfirm ? { refresh_before_confirm: true } : {}),
          },
          payload: propPayload,
          preview: propPreview,
          status: "pending",
          result: {},
          error_message: "",
        });
      }

      validateTaskDependencyGraph(builtTasks);

      // A1 约定：仅 1 个即时步骤时直接降级为单步轻量确认卡片
      if (builtTasks.length === 1 && !builtTasks[0].compile?.deferred) {
        const single = builtTasks[0];
        const proposal: ChatActionProposal = {
          intent: single.intent,
          title: single.title,
          payload: single.payload,
          preview: single.preview,
        };
        return {
          summary: `已生成操作确认卡片：${single.title}`,
          data: { status: "proposal_ready", proposal },
          proposal,
        };
      }

      const planTitle = String(args.title || "").trim() || derivePlanTitle(builtTasks);
      const summary =
        String(args.summary || "").trim() ||
        builtTasks.map((item, i) => `${i + 1}. ${item.title}`).join(" → ");
      const hasLocalStep = builtTasks.some(
        (item) =>
          (item.intent === "create_workspace" && item.payload.kind !== "virtual") ||
          (item.intent === "create_repository" && Boolean(item.payload.clone_after_create)) ||
          (item.intent === "update_workspace" &&
            Boolean(item.preview.mounted_here) &&
            item.payload.sync_local !== false) ||
          (item.intent === "delete_workspace" && Boolean(item.preview.mounted_here)) ||
          item.intent === "open_workspace_tool" ||
          item.intent === "dispatch_workers",
      );
      const hasConfirmGate = builtTasks.some(
        (item) =>
          item.requires_confirm ||
          Boolean(item.compile?.deferred) ||
          (item.intent === "schedule_requirement" && !String(item.payload.token || "").trim()),
      );

      const proposal: ChatActionProposal = {
        intent: "task_plan",
        title: planTitle,
        payload: {
          summary,
          tasks: builtTasks,
        },
        preview: {
          task_count: builtTasks.length,
          has_local_step: hasLocalStep,
          has_confirm_gate: hasConfirmGate,
          local_root: state.root,
          planned_workspaces: plannedWorkspaces.map((item) => item.slug),
        },
      };

      return {
        summary: `已编排 ${builtTasks.length} 步任务计划：${planTitle}`,
        data: {
          status: "proposal_ready",
          task_count: builtTasks.length,
          tasks: builtTasks.map((t) => ({
            id: t.id,
            intent: t.intent,
            title: t.title,
            depends_on: t.depends_on,
          })),
          proposal,
        },
        proposal,
      };
    },
  };
}
