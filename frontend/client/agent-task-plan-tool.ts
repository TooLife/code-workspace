import path from "node:path";
import type { ChatActionProposal, ChatAgentTool } from "./runtime/index.ts";
import type { ClientState } from "./state.ts";
import type { SingleActionIntent, TaskPlanItem } from "./agent-action-executor.ts";
import {
  deriveRepositoryAlias,
  deriveWorkspaceSlug,
  fetchAllApiPages,
  fetchRepositoryGroups,
  findRepositoryGroup,
  findRequirement,
  validateRemoteUrl,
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
  intent?: string;
  title?: string;
  depends_on?: string[];
  params?: Record<string, unknown>;
};

const PLAN_INTENT_TO_TOOL: Partial<Record<SingleActionIntent, string>> = {
  delete_requirement: "propose_delete_requirement",
  delete_workspace: "propose_delete_workspace",
  update_requirement: "propose_update_requirement",
  update_workspace: "propose_update_workspace",
  update_release: "propose_update_release",
  update_repository: "propose_update_repository",
};

const ALLOWED_PLAN_INTENTS = new Set<SingleActionIntent>([
  "create_requirement",
  "create_workspace",
  "schedule_requirement",
  "create_repository",
  "delete_requirement",
  "delete_workspace",
  "update_requirement",
  "update_workspace",
  "update_release",
  "update_repository",
]);

function parseTaskRef(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith("$task:")) return null;
  const id = trimmed.slice(6).trim();
  return id || null;
}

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
  }
  return `任务计划（共 ${tasks.length} 步）：${tasks[0].title}`;
}

export function createTaskPlanTool(
  apiOrigin: string,
  loadState: () => ClientState,
  delegateTools: ChatAgentTool[],
): ChatAgentTool {
  const delegateByName = new Map(delegateTools.map((tool) => [tool.name, tool]));

  return {
    name: "propose_task_plan",
    label: "编排多步任务计划",
    category: "Intent · Task Plan",
    description:
      "当用户的一条指令包含多个连续写操作时（例如「创建需求 + 生成并挂载本地 Workspace」「创建需求 + 安排排期」「登记仓库 + 创建需求 + 生成 Workspace」等），将全部步骤编排为一个有序可编辑的 Task 列表确认卡片，由用户核对后一键按顺序执行。注意：create_workspace（kind='local'）本身已包含本机目录创建与仓库挂载（worktree/checkout），无需额外拆分挂载步骤；后续步骤引用前置步骤新建实体时，可在 requirement_key_or_id 或 repositories[].alias 中传入 \"$task:t1\"。",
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
                description: "可选步骤 ID（默认 t1、t2…），供后续步骤通过 $task:<id> 引用",
              },
              intent: {
                type: "string",
                enum: [
                  "create_requirement",
                  "create_workspace",
                  "schedule_requirement",
                  "create_repository",
                  "delete_requirement",
                  "delete_workspace",
                  "update_requirement",
                  "update_workspace",
                  "update_release",
                  "update_repository",
                ],
                description: "该步骤的动作类型",
              },
              title: {
                type: "string",
                description: "可选，步骤标题；省略时由系统根据真实参数自动生成",
              },
              depends_on: {
                type: "array",
                items: { type: "string" },
                description: '可选，前置依赖步骤 ID 列表，例如 ["t1"]',
              },
              params: {
                type: "object",
                description:
                  '该步骤的业务参数（字段与对应 propose_* 工具一致）；引用前置步骤新建需求或仓库时可传 "$task:t1"。',
              },
            },
            required: ["intent", "params"],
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
      const [requirements, workspaces, catalog, groups] = await Promise.all([
        fetchAllApiPages<RequirementDto>(apiOrigin, "/api/requirements"),
        fetchAllApiPages<WorkspaceDto>(apiOrigin, "/api/workspaces?include_archived=true"),
        fetchAllApiPages<RepositoryDto>(apiOrigin, "/api/repositories"),
        fetchRepositoryGroups(apiOrigin),
      ]);

      let baseDraftKey = "";
      let draftOffset = 0;
      const allocateDraftKey = async () => {
        if (!baseDraftKey) {
          try {
            const res = await fetch(`${apiOrigin}/api/requirements/next-draft-key`);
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

      const usedSlugs = workspaces.map((item) => item.slug);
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

        const intent = String(raw.intent || "").trim() as SingleActionIntent;
        if (!ALLOWED_PLAN_INTENTS.has(intent)) {
          throw new Error(`任务计划不支持该步骤动作：${String(raw.intent || "")}`);
        }
        const params =
          raw.params && typeof raw.params === "object"
            ? (raw.params as Record<string, unknown>)
            : {};
        const explicitDeps = Array.isArray(raw.depends_on)
          ? raw.depends_on.map((item) => String(item).trim()).filter(Boolean)
          : [];
        for (const depId of explicitDeps) {
          if (!builtTasks.some((t) => t.id === depId)) {
            throw new Error(`步骤 ${taskId} 依赖的前置步骤「${depId}」不存在或排在当前步骤之后`);
          }
        }
        const deps = [...explicitDeps];

        if (intent === "create_repository") {
          const remoteUrl = validateRemoteUrl(String(params.remote_url || ""));
          const alias = String(params.alias || "").trim() || deriveRepositoryAlias(remoteUrl);
          if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(alias)) {
            throw new Error("仓库别名仅支持字母、数字、点、下划线和短横线");
          }
          if (
            catalog.some((repo) => repo.alias.toLowerCase() === alias.toLowerCase()) ||
            plannedRepos.some((repo) => repo.alias.toLowerCase() === alias.toLowerCase())
          ) {
            throw new Error(`仓库别名「${alias}」已存在`);
          }
          const compareBranch =
            String(params.commit_compare_branch || "production").trim() || "production";
          const subpath = String(params.subpath || "").trim();
          const cloneAfter = Boolean(params.clone_after_create);

          plannedRepos.push({
            taskId,
            alias,
            commit_compare_branch: compareBranch,
            subpath,
          });
          builtTasks.push({
            id: taskId,
            intent,
            title: String(raw.title || "").trim() || `登记仓库：${alias}`,
            depends_on: uniqueDeps(deps),
            enabled: true,
            requires_confirm: false,
            payload: {
              alias,
              remote_url: remoteUrl,
              commit_compare_branch: compareBranch,
              subpath,
              review_enabled:
                params.review_enabled === undefined ? true : Boolean(params.review_enabled),
              ai_summary_enabled: Boolean(params.ai_summary_enabled),
              clone_after_create: cloneAfter,
            },
            preview: {
              local_root: state.root,
              missing_root: cloneAfter && !state.root,
            },
            status: "pending",
            result: {},
            error_message: "",
          });
          continue;
        }

        if (intent === "create_requirement") {
          const reqTitle = String(params.title || "").trim();
          if (!reqTitle) throw new Error(`步骤 ${taskId}（创建需求）缺少标题（title）`);
          const key = String(params.key || "").trim() || (await allocateDraftKey());
          const contentMd = String(params.content_md || "").trim();
          const acceptanceItems = Array.isArray(params.acceptance_items)
            ? params.acceptance_items.map((item) => String(item).trim()).filter(Boolean)
            : [];

          plannedReqs.push({ taskId, key, title: reqTitle });
          builtTasks.push({
            id: taskId,
            intent,
            title: String(raw.title || "").trim() || `创建需求 ${key}`,
            depends_on: uniqueDeps(deps),
            enabled: true,
            requires_confirm: false,
            payload: {
              key,
              title: reqTitle,
              content_md: contentMd,
              acceptance_items: acceptanceItems,
            },
            preview: {
              acceptance_count: acceptanceItems.length,
            },
            status: "pending",
            result: {},
            error_message: "",
          });
          continue;
        }

        if (intent === "create_workspace") {
          const reqQuery = String(params.requirement_key_or_id || "").trim();
          let linkedExistingReq: RequirementDto | undefined;
          let linkedPlannedReq: PlannedRequirement | undefined;

          if (reqQuery) {
            linkedPlannedReq = matchPlannedRequirement(plannedReqs, reqQuery);
            if (!linkedPlannedReq) {
              if (parseTaskRef(reqQuery)) {
                throw new Error(`步骤 ${taskId} 引用的需求步骤「${reqQuery}」不存在`);
              }
              linkedExistingReq = findRequirement(requirements, reqQuery);
              if (!linkedExistingReq) {
                throw new Error(`找不到需求「${reqQuery}」`);
              }
            }
          } else {
            // Auto-link to explicit dependency or sole upstream create_requirement when user omitted requirement_key_or_id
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

          if (linkedPlannedReq) {
            deps.push(linkedPlannedReq.taskId);
          }

          const linkedKey = linkedPlannedReq?.key || linkedExistingReq?.key || "";
          const linkedTitle = linkedPlannedReq?.title || linkedExistingReq?.title || "";
          const autoSlug = linkedKey ? deriveWorkspaceSlug(linkedKey, usedSlugs) : "";
          const slug = String(params.slug || "").trim() || autoSlug;
          if (!slug) {
            throw new Error(`步骤 ${taskId}（创建 Workspace）缺少名称或关联需求`);
          }
          usedSlugs.push(slug);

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
              const match = catalog.find(
                (repo) =>
                  repo.alias.toLowerCase() === aliasQuery.toLowerCase() || repo.id === aliasQuery,
              );
              if (!match) {
                throw new Error(
                  `仓库「${aliasQuery}」尚未登记，可用仓库：${catalog.map((r) => r.alias).join("、") || "无"}`,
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
            const group = findRepositoryGroup(groups, groupQuery);
            if (!group) {
              throw new Error(
                `找不到仓库分组模板「${groupQuery}」，可用分组：${groups.map((g) => g.name).join("、") || "无"}`,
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

        if (intent === "schedule_requirement") {
          const reqQuery = String(params.requirement_key_or_id || "").trim();
          const releaseDate = String(params.release_date || "").trim();
          if (!/^\d{4}-\d{2}-\d{2}$/.test(releaseDate)) {
            throw new Error(`步骤 ${taskId}（需求排期）的发布日期格式必须为 YYYY-MM-DD`);
          }
          const plannedReq =
            matchPlannedRequirement(plannedReqs, reqQuery) ||
            (!reqQuery && plannedReqs.length === 1 ? plannedReqs[0] : undefined);

          if (plannedReq) {
            deps.push(plannedReq.taskId);
            builtTasks.push({
              id: taskId,
              intent,
              title: String(raw.title || "").trim() || `排期 ${plannedReq.key} → ${releaseDate}`,
              depends_on: uniqueDeps(deps),
              enabled: true,
              requires_confirm: false,
              payload: {
                requirement_id: "",
                requirement_ref: `$task:${plannedReq.taskId}`,
                requirement_key: plannedReq.key,
                requirement_title: plannedReq.title,
                release_date: releaseDate,
                token: "",
              },
              preview: {
                deferred_preview: true,
                summary:
                  "待前置「创建需求」完成后，系统将自动拉取真实版本号顺延预览并暂停，等待你确认后再写入排期。",
                changes: [],
              },
              status: "pending",
              result: {},
              error_message: "",
            });
            continue;
          }

          if (parseTaskRef(reqQuery)) {
            throw new Error(`步骤 ${taskId} 引用的需求步骤「${reqQuery}」不存在`);
          }
          const schedTool = delegateByName.get("propose_schedule_requirement");
          if (!schedTool) throw new Error("缺少排期提案工具");
          const delegated = await schedTool.execute({
            requirement_key_or_id: reqQuery,
            release_date: releaseDate,
          });
          if (!delegated.proposal) throw new Error("生成排期步骤失败");
          builtTasks.push({
            id: taskId,
            intent,
            title: String(raw.title || "").trim() || delegated.proposal.title,
            depends_on: uniqueDeps(deps),
            enabled: true,
            requires_confirm: false,
            payload: delegated.proposal.payload,
            preview: delegated.proposal.preview,
            status: "pending",
            result: {},
            error_message: "",
          });
          continue;
        }

        // Delegate remaining existing-entity intents (update_* / delete_*) to their canonical propose_* tools
        const toolName = PLAN_INTENT_TO_TOOL[intent];
        const delegateTool = toolName ? delegateByName.get(toolName) : undefined;
        if (!delegateTool) {
          throw new Error(`步骤 ${taskId} 无法解析工具：${intent}`);
        }
        const delegated = await delegateTool.execute(params);
        if (!delegated.proposal) {
          throw new Error(`步骤 ${taskId} 未生成有效提案`);
        }
        const needsConfirm =
          (intent === "delete_requirement" && delegated.proposal.payload.mode === "permanent") ||
          (intent === "delete_workspace" &&
            delegated.proposal.payload.delete_definition === true) ||
          (intent === "update_release" && delegated.proposal.preview.merged === true);

        builtTasks.push({
          id: taskId,
          intent,
          title: String(raw.title || "").trim() || delegated.proposal.title,
          depends_on: uniqueDeps(deps),
          enabled: true,
          requires_confirm: needsConfirm,
          payload: delegated.proposal.payload,
          preview: delegated.proposal.preview,
          status: "pending",
          result: {},
          error_message: "",
        });
      }

      // A1 enforcement: if only 1 task in plan (and no $task references), return a standard lightweight single card
      if (builtTasks.length === 1) {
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
          (item.intent === "delete_workspace" && Boolean(item.preview.mounted_here)),
      );
      const hasConfirmGate = builtTasks.some(
        (item) =>
          item.requires_confirm ||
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
