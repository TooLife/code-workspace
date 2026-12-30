import path from "node:path";
import type { FastifyInstance } from "fastify";
import {
  defaultMcpManager,
  resolveTaskExpressions,
  sanitizeMcpServerForPublic,
  UpdateConflictError,
  type ChatActionIntent,
  type ChatAgentTool,
  type ClientUiEffect,
  type FlightRecorder,
  type McpApprovalPolicy,
  type TaskOutputBindingSource,
  type UpdateManager,
} from "./runtime/index.ts";
import { clientBackendFetch } from "./api-client.ts";
import {
  executeSystemControlAction,
  sanitizeSystemControlPayloadForPersist,
} from "./agent-system-control.ts";
import { normalizeIncomingMcpServer } from "./mcp-routes.ts";
import type { PipelineWatcherManager } from "./pipeline-watcher.ts";
import { stateDirectory, writeState, type ClientState } from "./state.ts";
import { probeLocalTeamConnection, saveLocalTeamConfig } from "./team-service.ts";
import {
  deriveWorkspaceSlug,
  fetchAllApiPages,
  fetchTeamMembers,
  normalizeSubpathInput,
  parseTaskRef,
  resolveOwnerSlug,
  validateRemoteUrl,
  type ReleaseDto,
  type WorkspaceDto,
} from "./agent-tool-helpers.ts";

export type SingleActionIntent = Exclude<ChatActionIntent, "task_plan">;

export type TaskPlanItemStatus =
  "pending" | "waiting_confirm" | "running" | "succeeded" | "partial_failed" | "failed" | "skipped";

export type TaskPlanCompileSpec = {
  /** 要延迟或刷新调用的目标写工具名 */
  tool_name: string;
  /** 原始未求值的工具入参（支持 "$task:<id>.<path>" 与 "${$task:<id>.<path>}" 表达式） */
  raw_params: Record<string, unknown>;
  /** 为 true 时，执行到此步前先求值并调用目标工具编译实时 payload 与 preview */
  deferred: boolean;
  /** 本节点被下游 "$task:<id>" 简写引用时的默认输出字段 */
  default_output_key?: string;
  /** 暂停确认前是否重新编译以刷新实时预览 */
  refresh_before_confirm?: boolean;
};

export type TaskPlanItem = {
  id: string;
  intent: SingleActionIntent;
  title: string;
  depends_on: string[];
  enabled?: boolean;
  requires_confirm?: boolean;
  default_output_key?: string;
  compile?: TaskPlanCompileSpec;
  payload: Record<string, unknown>;
  preview: Record<string, unknown>;
  status: TaskPlanItemStatus;
  result: Record<string, unknown>;
  error_message: string;
};

export type ActionCardDto = {
  id: string;
  session_id: string;
  message_id: string;
  intent: string;
  title: string;
  status: string;
  payload: Record<string, unknown>;
  preview: Record<string, unknown>;
  result: Record<string, unknown>;
  error_message: string;
};

export type ActionExecutionContext = {
  app: FastifyInstance;
  apiOrigin: string;
  home?: string;
  load: () => ClientState;
  recorder?: FlightRecorder;
  updateManager?: UpdateManager;
  pipelineWatcher?: PipelineWatcherManager;
  /** 按工具名查找对应写操作工具，供通用任务计划执行期延迟编译与暂停前刷新预览使用。 */
  resolveDelegateTool?: (toolName: string) => ChatAgentTool | undefined;
};

export type ActionExecuteRequestBody = {
  payload?: Record<string, unknown>;
  retryMaterialize?: boolean;
  retryClone?: boolean;
  retryDeleteDefinition?: boolean;
  retryApply?: boolean;
  confirmedTaskId?: string;
  retryTaskId?: string;
};

export type SingleActionExecutionInput = {
  cardId?: string;
  intent: SingleActionIntent;
  title: string;
  payload: Record<string, unknown>;
  preview: Record<string, unknown>;
  previousResult?: Record<string, unknown>;
  retryMaterialize?: boolean;
  retryClone?: boolean;
  retryDeleteDefinition?: boolean;
  retryApply?: boolean;
};

export type SingleActionOutcome = {
  status: "pending" | "executing" | "succeeded" | "partial_failed" | "failed";
  title?: string;
  payload?: Record<string, unknown>;
  preview?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error_message: string;
};

type SingleActionHandler = (
  ctx: ActionExecutionContext,
  input: SingleActionExecutionInput,
) => Promise<SingleActionOutcome>;

export function sanitizeActionCardPayloadForPersist(
  intent: string,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  if (intent === "system_control") {
    return sanitizeSystemControlPayloadForPersist(payload);
  }
  if (intent !== "configure_user") return payload;
  const copy = { ...payload };
  delete copy.teamToken;
  delete copy.team_token;
  return copy;
}

export async function apiJson<T>(
  apiOrigin: string,
  route: string,
  init?: RequestInit,
  stateOverride?: ClientState,
): Promise<{ status: number; ok: boolean; body: T }> {
  const response = await clientBackendFetch(
    apiOrigin,
    route,
    {
      ...init,
      headers: {
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
        ...(init?.headers ?? {}),
      },
    },
    stateOverride,
  );
  const text = await response.text();
  let body: unknown = {};
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = { message: text };
    }
  }
  return { status: response.status, ok: response.ok, body: body as T };
}

async function apiJsonOrThrow<T extends { message?: string }>(
  apiOrigin: string,
  route: string,
  init: RequestInit | undefined,
  actionLabel: string,
): Promise<T> {
  const res = await apiJson<T>(apiOrigin, route, init);
  if (!res.ok) {
    throw new Error(res.body.message || `${actionLabel}（HTTP ${res.status}）`);
  }
  return res.body;
}

function parseJsonBody<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function extractErrorMessage(body: string, fallback: string): string {
  const parsed = parseJsonBody<{ message?: string }>(body, {});
  return parsed.message || fallback;
}

function isScheduleConflictError(code?: string): boolean {
  return code === "PLAN_TOKEN_MISMATCH" || code === "REQUIREMENT_SCHEDULE_CHANGED";
}

function normalizeExpectedReleaseId(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

async function injectLocalOrThrow<T extends Record<string, unknown>>(
  app: FastifyInstance,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  url: string,
  payload: Record<string, unknown> | undefined,
  actionLabel: string,
): Promise<T> {
  const res = await app.inject({
    method,
    url,
    ...(payload ? { payload } : {}),
  });
  if (res.statusCode >= 400) {
    throw new Error(extractErrorMessage(res.body, `${actionLabel}（HTTP ${res.statusCode}）`));
  }
  return parseJsonBody<T>(res.body, {} as T);
}

const SINGLE_ACTION_HANDLERS: Record<SingleActionIntent, SingleActionHandler> = {
  async create_requirement({ apiOrigin }, { payload }) {
    const key = String(payload.key || "").trim();
    const reqTitle = String(payload.title || "").trim();
    if (!reqTitle) throw new Error("需求标题不能为空");
    const contentMd = String(payload.content_md || "");
    const acceptanceItems = Array.isArray(payload.acceptance_items)
      ? payload.acceptance_items.map((item) => String(item).trim()).filter(Boolean)
      : [];

    const owner = typeof payload.owner === "string" ? payload.owner.trim() : undefined;
    const created = await apiJsonOrThrow<{
      id: string;
      key: string;
      title: string;
      message?: string;
    }>(
      apiOrigin,
      "/api/requirements",
      {
        method: "POST",
        body: JSON.stringify({
          key,
          title: reqTitle,
          content_md: contentMd,
          ...(owner !== undefined ? { owner } : {}),
        }),
      },
      "创建需求失败",
    );
    for (const item of acceptanceItems) {
      await apiJsonOrThrow<{ message?: string }>(
        apiOrigin,
        `/api/requirements/${encodeURIComponent(created.id)}/acceptance-items`,
        {
          method: "POST",
          body: JSON.stringify({ content: item }),
        },
        "添加需求验收项失败",
      );
    }

    const predevMd =
      typeof payload.predev_analysis_md === "string" ? payload.predev_analysis_md.trim() : "";
    const predevJson =
      typeof payload.predev_analysis_json === "string" ? payload.predev_analysis_json.trim() : "";
    let predevPersisted = false;
    if (predevMd || predevJson) {
      try {
        const predevRes = await clientBackendFetch(
          apiOrigin,
          `/api/requirements/${encodeURIComponent(created.id)}/predev-analysis`,
          {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              markdown: predevMd || contentMd,
              analysis_json: predevJson,
            }),
          },
        );
        predevPersisted = predevRes.ok;
      } catch {
        predevPersisted = false;
      }
    }

    return {
      status: "succeeded",
      title: `创建需求 ${created.key}`,
      result: {
        id: created.id,
        key: created.key,
        title: created.title,
        href: `/requirements/${created.id}`,
        label: `查看需求 ${created.key}`,
        ...(predevMd || predevJson ? { predev_persisted: predevPersisted } : {}),
      },
      error_message: "",
    };
  },

  async create_workspace({ app, apiOrigin }, { payload, previousResult, retryMaterialize }) {
    const kind = payload.kind === "virtual" ? "virtual" : "local";
    let workspaceId =
      retryMaterialize && typeof previousResult?.id === "string" ? previousResult.id : "";
    let slug = String(payload.slug || previousResult?.slug || "").trim();

    if (!workspaceId) {
      if (!slug) throw new Error("Workspace 名称不能为空");
      const repositories = Array.isArray(payload.repositories)
        ? (
            payload.repositories as Array<{
              repository_id: string;
              branch?: string;
              from_ref?: string;
              mode?: string;
              subpath?: string;
            }>
          ).map((repo) => ({
            repository_id: repo.repository_id,
            branch: String(repo.branch || repo.from_ref || "").trim(),
            from_ref: String(repo.from_ref || "").trim(),
            mode: repo.mode === "checkout" ? "checkout" : "worktree",
            subpath: normalizeSubpathInput(String(repo.subpath || ""), "子目录无效"),
          }))
        : [];
      const created = await apiJsonOrThrow<{ id: string; slug: string; message?: string }>(
        apiOrigin,
        "/api/workspaces",
        {
          method: "POST",
          body: JSON.stringify({
            slug,
            ...(typeof payload.owner === "string" ? { owner: payload.owner.trim() } : {}),
            description: String(payload.description || ""),
            kind,
            ...(payload.requirement_id ? { requirement_id: payload.requirement_id } : {}),
            repositories,
          }),
        },
        "创建 Workspace 失败",
      );
      workspaceId = created.id;
      slug = created.slug || slug;
    }

    if (kind === "local") {
      const mat = await app.inject({
        method: "POST",
        url: `/local/workspaces/${encodeURIComponent(workspaceId)}/materialize`,
      });
      if (mat.statusCode >= 400) {
        return {
          status: "partial_failed",
          title: `生成本地 Workspace：${slug}`,
          result: {
            id: workspaceId,
            slug,
            kind,
            materialized: false,
            href: `/workspaces/${workspaceId}`,
            label: `查看 Workspace ${slug}`,
          },
          error_message: extractErrorMessage(mat.body, `本机挂载失败（HTTP ${mat.statusCode}）`),
        };
      }
      const parsed = parseJsonBody<{ path?: string }>(mat.body, {});
      return {
        status: "succeeded",
        title: `生成本地 Workspace：${slug}`,
        result: {
          id: workspaceId,
          slug,
          kind,
          materialized: true,
          path: parsed.path || "",
          href: `/workspaces/${workspaceId}`,
          label: `查看 Workspace ${slug}`,
        },
        error_message: "",
      };
    }

    return {
      status: "succeeded",
      title: `创建虚拟 Workspace：${slug}`,
      result: {
        id: workspaceId,
        slug,
        kind,
        href: `/workspaces/${workspaceId}`,
        label: `查看 Workspace ${slug}`,
      },
      error_message: "",
    };
  },

  async schedule_requirement({ apiOrigin }, { payload, preview, previousResult }) {
    const releaseDate = String(payload.release_date || "").trim();
    const rawItems = Array.isArray(payload.requirements)
      ? (payload.requirements as Array<{
          requirement_id?: unknown;
          requirement_key?: unknown;
          requirement_title?: unknown;
        }>)
      : [];
    const items =
      rawItems.length > 0
        ? rawItems
            .map((item) => ({
              requirement_id: String(item.requirement_id || "").trim(),
              requirement_key: String(item.requirement_key || "").trim(),
              requirement_title: String(item.requirement_title || "").trim(),
            }))
            .filter((item) => Boolean(item.requirement_id))
        : [
            {
              requirement_id: String(payload.requirement_id || "").trim(),
              requirement_key: String(
                payload.requirement_key || preview.requirement_key || "",
              ).trim(),
              requirement_title: String(
                payload.requirement_title || preview.requirement_title || "",
              ).trim(),
            },
          ].filter((item) => Boolean(item.requirement_id));

    if (items.length === 0) throw new Error("缺少待排期的需求 ID");

    const completedIds: string[] = Array.isArray(previousResult?.completed_requirement_ids)
      ? (previousResult.completed_requirement_ids as unknown[])
          .map((id) => String(id || "").trim())
          .filter(Boolean)
      : [];
    const completedKeys: string[] = Array.isArray(previousResult?.completed_requirement_keys)
      ? (previousResult.completed_requirement_keys as unknown[])
          .map((k) => String(k || "").trim())
          .filter(Boolean)
      : [];
    const completedSet = new Set(completedIds);
    let lastReleaseId = typeof previousResult?.id === "string" ? previousResult.id.trim() : "";
    let lastReleaseName =
      typeof previousResult?.name === "string" ? previousResult.name.trim() : "";
    let executedInThisCall = 0;

    const buildPartialOutcome = (
      failedItem: { requirement_id: string; requirement_key: string },
      reason: string,
    ): SingleActionOutcome => {
      const remaining = items.filter((entry) => !completedSet.has(entry.requirement_id));
      const doneText = completedKeys.length
        ? completedKeys.join("、")
        : `${completedIds.length} 条需求`;
      const failedLabel = failedItem.requirement_key || failedItem.requirement_id;
      return {
        status: "partial_failed",
        result: {
          ...(lastReleaseId ? { id: lastReleaseId } : {}),
          ...(lastReleaseName ? { name: lastReleaseName } : {}),
          release_date: releaseDate,
          completed_requirement_ids: completedIds,
          completed_requirement_keys: completedKeys,
          remaining_requirement_ids: remaining.map((r) => r.requirement_id),
          remaining_requirement_keys: remaining
            .map((r) => r.requirement_key || r.requirement_id)
            .filter(Boolean),
          failed_requirement_id: failedItem.requirement_id,
          ...(failedItem.requirement_key
            ? { failed_requirement_key: failedItem.requirement_key }
            : {}),
          ...(lastReleaseId
            ? {
                href: `/versions/${lastReleaseId}`,
                label: `查看版本 ${lastReleaseName || releaseDate}`,
              }
            : {}),
        },
        error_message: `已关联 ${doneText}；关联 ${failedLabel} 失败：${reason}（可发送 resume 或点击重试从断点继续）`,
      };
    };

    for (const item of items) {
      if (completedSet.has(item.requirement_id)) continue;

      const isFirstOverall = completedIds.length === 0 && executedInThisCall === 0;
      let tokenToUse = isFirstOverall ? String(payload.token || "").trim() : "";
      let hasExpectedReleaseId =
        isFirstOverall && Object.prototype.hasOwnProperty.call(payload, "expected_release_id");
      let expectedReleaseIdToUse: string | null = hasExpectedReleaseId
        ? normalizeExpectedReleaseId(payload.expected_release_id)
        : null;

      if (!tokenToUse) {
        const freshPreview = await apiJson<{
          token?: string;
          expected_release_id?: string | null;
          message?: string;
        }>(
          apiOrigin,
          `/api/requirements/${encodeURIComponent(item.requirement_id)}/schedule-preview?release_date=${encodeURIComponent(releaseDate)}`,
        );
        if (!freshPreview.ok) {
          const msg =
            freshPreview.body.message || `刷新版本号排期预览失败（HTTP ${freshPreview.status}）`;
          if (completedIds.length > 0) return buildPartialOutcome(item, msg);
          throw new Error(msg);
        }
        tokenToUse = String(freshPreview.body.token || "").trim();
        hasExpectedReleaseId = Object.prototype.hasOwnProperty.call(
          freshPreview.body,
          "expected_release_id",
        );
        expectedReleaseIdToUse = hasExpectedReleaseId
          ? normalizeExpectedReleaseId(freshPreview.body.expected_release_id)
          : null;
      }

      const scheduleBody = (token: string, includeExpected: boolean, expectedId: string | null) =>
        JSON.stringify({
          release_date: releaseDate,
          token,
          ...(includeExpected ? { expected_release_id: expectedId } : {}),
        });

      let scheduledRes = await apiJson<{
        id: string;
        name: string;
        code?: string;
        message?: string;
      }>(apiOrigin, `/api/requirements/${encodeURIComponent(item.requirement_id)}/schedule`, {
        method: "POST",
        body: scheduleBody(tokenToUse, hasExpectedReleaseId, expectedReleaseIdToUse),
      });

      if (scheduledRes.status === 409 && isScheduleConflictError(scheduledRes.body.code)) {
        const fresh = await apiJson<{
          summary?: string;
          token?: string;
          expected_release_id?: string | null;
          changes?: unknown[];
          message?: string;
        }>(
          apiOrigin,
          `/api/requirements/${encodeURIComponent(item.requirement_id)}/schedule-preview?release_date=${encodeURIComponent(releaseDate)}`,
        );
        if (fresh.ok) {
          const freshToken = String(fresh.body.token || "").trim();
          const hasFreshExpected = Object.prototype.hasOwnProperty.call(
            fresh.body,
            "expected_release_id",
          );
          const freshExpected = hasFreshExpected
            ? normalizeExpectedReleaseId(fresh.body.expected_release_id)
            : null;
          const snapshotChanged =
            freshToken !== tokenToUse ||
            (hasFreshExpected &&
              (!hasExpectedReleaseId || freshExpected !== expectedReleaseIdToUse));
          if (isFirstOverall) {
            if (snapshotChanged) {
              return {
                status: "pending",
                payload: {
                  ...payload,
                  token: freshToken,
                  ...(hasFreshExpected ? { expected_release_id: freshExpected } : {}),
                },
                preview: {
                  ...preview,
                  summary: fresh.body.summary || "",
                  changes: fresh.body.changes || [],
                },
                error_message: "版本排期刚刚发生变化，已刷新最新版本号预览，请再次确认执行。",
              };
            }
          } else if (freshToken && snapshotChanged) {
            scheduledRes = await apiJson<{
              id: string;
              name: string;
              code?: string;
              message?: string;
            }>(apiOrigin, `/api/requirements/${encodeURIComponent(item.requirement_id)}/schedule`, {
              method: "POST",
              body: scheduleBody(freshToken, hasFreshExpected, freshExpected),
            });
          }
        }
      }

      if (!scheduledRes.ok) {
        const msg = scheduledRes.body.message || `安排排期失败（HTTP ${scheduledRes.status}）`;
        if (completedIds.length > 0) return buildPartialOutcome(item, msg);
        throw new Error(msg);
      }

      executedInThisCall += 1;
      completedSet.add(item.requirement_id);
      completedIds.push(item.requirement_id);
      if (item.requirement_key && !completedKeys.includes(item.requirement_key)) {
        completedKeys.push(item.requirement_key);
      }
      lastReleaseId = scheduledRes.body.id;
      lastReleaseName = scheduledRes.body.name;
    }

    return {
      status: "succeeded",
      result: {
        id: lastReleaseId,
        name: lastReleaseName,
        release_date: releaseDate,
        ...(items.length > 1
          ? {
              completed_requirement_ids: completedIds,
              completed_requirement_keys: completedKeys,
            }
          : {}),
        href: `/versions/${lastReleaseId}`,
        label: `查看版本 ${lastReleaseName}`,
      },
      error_message: "",
    };
  },

  async create_repository({ app, apiOrigin }, { payload, previousResult, retryClone }) {
    const cloneAfter = Boolean(payload.clone_after_create);
    let repositoryId =
      retryClone && typeof previousResult?.id === "string" ? previousResult.id : "";
    let alias = String(payload.alias || previousResult?.alias || "").trim();
    const compareBranch =
      String(payload.commit_compare_branch || "production").trim() || "production";
    const subpath = normalizeSubpathInput(String(payload.subpath || ""));

    if (!repositoryId) {
      const remoteUrl = validateRemoteUrl(String(payload.remote_url || ""));
      const created = await apiJsonOrThrow<{ id: string; alias: string; message?: string }>(
        apiOrigin,
        "/api/repositories",
        {
          method: "POST",
          body: JSON.stringify({
            alias,
            remote_url: remoteUrl,
            commit_compare_branch: compareBranch,
            subpath,
            review_enabled:
              payload.review_enabled === undefined ? true : Boolean(payload.review_enabled),
            ai_summary_enabled: Boolean(payload.ai_summary_enabled),
          }),
        },
        "登记仓库失败",
      );
      repositoryId = created.id;
      alias = created.alias || alias;
    }

    if (cloneAfter) {
      const cloned = await app.inject({
        method: "POST",
        url: `/local/repositories/${encodeURIComponent(repositoryId)}/clone`,
      });
      if (cloned.statusCode >= 400) {
        return {
          status: "partial_failed",
          result: {
            id: repositoryId,
            alias,
            commit_compare_branch: compareBranch,
            subpath,
            cloned: false,
            href: `/repositories/${repositoryId}`,
            label: `查看仓库 ${alias}`,
          },
          error_message: extractErrorMessage(
            cloned.body,
            `本机克隆失败（HTTP ${cloned.statusCode}）`,
          ),
        };
      }
      const parsed = parseJsonBody<{ path?: string }>(cloned.body, {});
      return {
        status: "succeeded",
        result: {
          id: repositoryId,
          alias,
          commit_compare_branch: compareBranch,
          subpath,
          cloned: true,
          path: parsed.path || "",
          href: `/repositories/${repositoryId}`,
          label: `查看仓库 ${alias}`,
        },
        error_message: "",
      };
    }

    return {
      status: "succeeded",
      result: {
        id: repositoryId,
        alias,
        commit_compare_branch: compareBranch,
        subpath,
        href: `/repositories/${repositoryId}`,
        label: `查看仓库 ${alias}`,
      },
      error_message: "",
    };
  },

  async delete_requirement({ apiOrigin }, { title, payload, preview }) {
    const requirementId = String(payload.requirement_id || "").trim();
    const key = String(payload.requirement_key || preview.requirement_key || "").trim();
    const reqTitle = String(payload.requirement_title || preview.requirement_title || "").trim();
    const mode = payload.mode === "permanent" ? "permanent" : "cancel";
    if (!requirementId) throw new Error("缺少待操作的需求 ID");

    if (mode === "permanent") {
      await apiJsonOrThrow<{ message?: string }>(
        apiOrigin,
        `/api/requirements/${encodeURIComponent(requirementId)}`,
        { method: "DELETE" },
        "彻底删除需求失败",
      );
      return {
        status: "succeeded",
        title: key ? `彻底删除需求 ${key}` : title,
        result: {
          id: requirementId,
          key,
          title: reqTitle,
          mode: "permanent",
          href: "/requirements",
          label: "返回需求列表",
        },
        error_message: "",
      };
    }

    const cancelled = await apiJsonOrThrow<{
      id: string;
      key: string;
      title: string;
      message?: string;
    }>(
      apiOrigin,
      `/api/requirements/${encodeURIComponent(requirementId)}/cancel`,
      { method: "POST" },
      "取消需求失败",
    );
    const resolvedKey = cancelled.key || key;
    return {
      status: "succeeded",
      title: resolvedKey ? `取消需求 ${resolvedKey}` : title,
      result: {
        id: requirementId,
        key: resolvedKey,
        title: cancelled.title || reqTitle,
        mode: "cancel",
        href: "/versions/archives",
        label: "前往归档中心",
      },
      error_message: "",
    };
  },

  async delete_workspace(
    { app, apiOrigin, load },
    { title, payload, preview, previousResult, retryDeleteDefinition },
  ) {
    const workspaceId = String(payload.workspace_id || "").trim();
    const slug = String(payload.slug || preview.slug || "").trim();
    if (!workspaceId) throw new Error("缺少待操作的 Workspace ID");

    const mount = load().mounts[workspaceId];
    const mountedHere = Boolean(mount);
    const alreadyRemovedLocal =
      Boolean(retryDeleteDefinition) && previousResult?.local_removed === true;
    const deleteDefinition = mountedHere
      ? Boolean(payload.delete_definition)
      : alreadyRemovedLocal
        ? true
        : payload.delete_definition !== false;
    const discardChanges = Boolean(payload.discard_changes);

    if (!mountedHere && !alreadyRemovedLocal && !deleteDefinition) {
      return {
        status: "pending",
        payload: { ...payload, remove_local: false, delete_definition: true },
        preview: {
          ...preview,
          mounted_here: false,
          local_path: "",
          requires_confirmation: false,
          warnings: [],
        },
        error_message:
          "当前电脑已无该 Workspace 的本机副本；如需删除共享定义记录，请确认后再次执行。",
      };
    }

    let localRemoved = alreadyRemovedLocal;
    const removedPath = String(previousResult?.path || mount?.directory || "");

    if (mountedHere && !alreadyRemovedLocal) {
      const parsed = await injectLocalOrThrow<{
        removed?: boolean;
        requiresConfirmation?: boolean;
        warnings?: string[];
      }>(
        app,
        "POST",
        `/local/workspaces/${encodeURIComponent(workspaceId)}/remove`,
        { discardChanges },
        "移除本机副本失败",
      );
      if (parsed.requiresConfirmation) {
        return {
          status: "pending",
          payload: { ...payload, discard_changes: false },
          preview: {
            ...preview,
            mounted_here: true,
            local_path: mount?.directory || "",
            requires_confirmation: true,
            warnings: Array.isArray(parsed.warnings) ? parsed.warnings : [],
          },
          error_message:
            "检测到本地仓库存在未提交修改、未推送提交或 stash，请核对下方风险并勾选确认后再继续删除。",
        };
      }
      localRemoved = true;
    }

    if (deleteDefinition) {
      const delRes = await apiJson<{ message?: string }>(
        apiOrigin,
        `/api/workspaces/${encodeURIComponent(workspaceId)}`,
        { method: "DELETE" },
      );
      if (!delRes.ok) {
        const reason = delRes.body.message || `删除 Workspace 定义失败（HTTP ${delRes.status}）`;
        if (localRemoved) {
          return {
            status: "partial_failed",
            title: slug ? `删除 Workspace 及本机副本：${slug}` : title,
            result: {
              id: workspaceId,
              slug,
              local_removed: true,
              definition_deleted: false,
              path: removedPath,
              href: `/workspaces/${workspaceId}`,
              label: `查看 Workspace ${slug || ""}`.trim(),
            },
            error_message: `本机副本已移除，但删除定义失败：${reason}`,
          };
        }
        throw new Error(reason);
      }
      return {
        status: "succeeded",
        title: slug
          ? localRemoved
            ? `删除 Workspace 及本机副本：${slug}`
            : `删除 Workspace：${slug}`
          : title,
        preview: { ...preview, requires_confirmation: false, warnings: [] },
        result: {
          id: workspaceId,
          slug,
          local_removed: localRemoved,
          definition_deleted: true,
          path: removedPath,
          href: "/workspaces",
          label: "返回工作台",
        },
        error_message: "",
      };
    }

    return {
      status: "succeeded",
      title: slug ? `移除 Workspace 本机副本：${slug}` : title,
      preview: { ...preview, requires_confirmation: false, warnings: [] },
      result: {
        id: workspaceId,
        slug,
        local_removed: true,
        definition_deleted: false,
        path: removedPath,
        href: `/workspaces/${workspaceId}`,
        label: `查看 Workspace ${slug || ""}`.trim(),
      },
      error_message: "",
    };
  },

  async update_requirement({ apiOrigin }, { payload, preview }) {
    const requirementId = String(payload.requirement_id || "").trim();
    if (!requirementId) throw new Error("缺少待更新的需求 ID");
    const originalKey = String(payload.original_key || preview.requirement_key || "").trim();
    const nextKey = String(payload.key || originalKey).trim();
    const reqTitle = String(payload.title || "").trim();
    if (!reqTitle) throw new Error("需求标题不能为空");
    const contentMd = String(payload.content_md ?? "");
    const addAcceptanceItems = Array.isArray(payload.add_acceptance_items)
      ? payload.add_acceptance_items.map((item) => String(item).trim()).filter(Boolean)
      : [];

    const patchBody: Record<string, unknown> = { title: reqTitle, content_md: contentMd };
    if (typeof payload.owner === "string") {
      patchBody.owner = payload.owner.trim();
    }
    if (nextKey && nextKey !== originalKey && preview.key_editable !== false) {
      patchBody.key = nextKey;
    }
    const updated = await apiJsonOrThrow<{
      id: string;
      key: string;
      title: string;
      message?: string;
    }>(
      apiOrigin,
      `/api/requirements/${encodeURIComponent(requirementId)}`,
      { method: "PATCH", body: JSON.stringify(patchBody) },
      "更新需求失败",
    );
    for (const item of addAcceptanceItems) {
      await apiJsonOrThrow<{ message?: string }>(
        apiOrigin,
        `/api/requirements/${encodeURIComponent(requirementId)}/acceptance-items`,
        { method: "POST", body: JSON.stringify({ content: item }) },
        "追加验收项失败",
      );
    }
    const resolvedKey = updated.key || nextKey || originalKey;
    return {
      status: "succeeded",
      result: {
        id: requirementId,
        key: resolvedKey,
        title: updated.title || reqTitle,
        href: `/requirements/${requirementId}`,
        label: `查看需求 ${resolvedKey}`.trim(),
      },
      error_message: "",
    };
  },

  async update_workspace(
    { app, apiOrigin, load },
    { payload, preview, previousResult, retryApply },
  ) {
    const workspaceId = String(payload.workspace_id || "").trim();
    if (!workspaceId) throw new Error("缺少待更新的 Workspace ID");
    const slug = String(payload.slug || preview.slug || "").trim();
    if (!slug) throw new Error("Workspace 名称不能为空");
    const description = String(payload.description ?? "");
    const repositories = Array.isArray(payload.repositories)
      ? (
          payload.repositories as Array<{
            repository_id: string;
            branch?: string;
            from_ref?: string;
            mode?: string;
            subpath?: string;
            branch_action?: string;
          }>
        ).map((repo) => ({
          repository_id: repo.repository_id,
          branch: String(repo.branch || repo.from_ref || "").trim(),
          from_ref: String(repo.from_ref || "").trim(),
          mode: repo.mode === "checkout" ? "checkout" : "worktree",
          subpath: normalizeSubpathInput(String(repo.subpath || ""), "子目录无效"),
          branch_action: repo.branch_action === "create" ? "create" : "existing",
        }))
      : [];

    const alreadyUpdatedDef = Boolean(retryApply) && previousResult?.definition_updated === true;
    if (!alreadyUpdatedDef) {
      await apiJsonOrThrow<{ id: string; slug: string; message?: string }>(
        apiOrigin,
        `/api/workspaces/${encodeURIComponent(workspaceId)}`,
        {
          method: "PATCH",
          body: JSON.stringify({
            slug,
            ...(typeof payload.owner === "string" ? { owner: payload.owner.trim() } : {}),
            description,
            ...(payload.requirement_id ? { requirement_id: payload.requirement_id } : {}),
            repositories: repositories.map(({ branch_action: _ignore, ...rest }) => rest),
          }),
        },
        "更新 Workspace 定义失败",
      );
    }

    const mountedHere = Boolean(load().mounts[workspaceId]);
    const shouldSyncLocal = mountedHere && payload.sync_local !== false;
    if (shouldSyncLocal) {
      const applyRes = await app.inject({
        method: "POST",
        url: `/local/workspaces/${encodeURIComponent(workspaceId)}/apply`,
        payload: {
          repositories: repositories.map((repo) => ({
            repository_id: repo.repository_id,
            branch_action: repo.branch_action,
          })),
        },
      });
      if (applyRes.statusCode >= 400) {
        return {
          status: "partial_failed",
          result: {
            id: workspaceId,
            slug,
            definition_updated: true,
            local_applied: false,
            href: `/workspaces/${workspaceId}`,
            label: `查看 Workspace ${slug}`,
          },
          error_message: extractErrorMessage(
            applyRes.body,
            `本机同步 Workspace 失败（HTTP ${applyRes.statusCode}）`,
          ),
        };
      }
    }

    return {
      status: "succeeded",
      result: {
        id: workspaceId,
        slug,
        definition_updated: true,
        local_applied: shouldSyncLocal,
        href: `/workspaces/${workspaceId}`,
        label: `查看 Workspace ${slug}`,
      },
      error_message: "",
    };
  },

  async update_release({ apiOrigin }, { payload, preview, previousResult }) {
    const releaseId = String(payload.release_id || "").trim();
    if (!releaseId) throw new Error("缺少待更新的版本 ID");
    const nextDate = String(payload.release_date || "").trim() || null;
    const originalDate = String(payload.original_release_date || "").trim() || null;
    const notesMd = String(payload.notes_md ?? "");
    const token = String(payload.token || "").trim();
    const requirementIds = Array.isArray(payload.requirement_ids)
      ? payload.requirement_ids.map((id) => String(id).trim()).filter(Boolean)
      : null;
    const alreadyReplacedReqs = previousResult?.requirements_updated === true;
    let requirementsUpdated = alreadyReplacedReqs;

    if (requirementIds !== null && payload.requirements_changed === true && !alreadyReplacedReqs) {
      await apiJsonOrThrow<{ message?: string }>(
        apiOrigin,
        `/api/releases/${encodeURIComponent(releaseId)}/requirements`,
        { method: "PUT", body: JSON.stringify({ requirement_ids: requirementIds }) },
        "更新版本关联需求失败",
      );
      requirementsUpdated = true;
    }

    if (payload.published_requirements_only === true) {
      const finalName = String(payload.release_name || preview.release_name || "");
      return {
        status: "succeeded",
        result: {
          id: releaseId,
          name: finalName,
          release_date: originalDate,
          merged: false,
          requirements_updated: requirementsUpdated,
          href: `/versions/${releaseId}`,
          label: `查看版本 ${finalName}`.trim(),
        },
        error_message: "",
      };
    }

    const patchBody: Record<string, unknown> = { notes_md: notesMd };
    if (nextDate !== originalDate) {
      patchBody.release_date = nextDate;
      if (token) patchBody.token = token;
    }
    const patchRes = await apiJson<{
      id: string;
      name: string;
      release_date?: string | null;
      code?: string;
      message?: string;
    }>(apiOrigin, `/api/releases/${encodeURIComponent(releaseId)}`, {
      method: "PATCH",
      body: JSON.stringify(patchBody),
    });
    if (patchRes.status === 409 && isScheduleConflictError(patchRes.body.code)) {
      const previewUrl =
        `/api/releases/${encodeURIComponent(releaseId)}/plan-preview?operation=edit` +
        (nextDate ? `&release_date=${encodeURIComponent(nextDate)}` : "");
      const fresh = await apiJson<{
        summary?: string;
        token?: string;
        merged?: boolean;
        name?: string;
        changes?: unknown[];
      }>(apiOrigin, previewUrl);
      if (fresh.ok && String(fresh.body.token || "").trim() !== token) {
        return {
          status: "pending",
          payload: { ...payload, token: fresh.body.token || "" },
          preview: {
            ...preview,
            summary: fresh.body.summary || "",
            merged: Boolean(fresh.body.merged),
            target_name: fresh.body.name || "",
            rename_changes: fresh.body.changes || [],
          },
          ...(requirementsUpdated
            ? { result: { ...(previousResult || {}), requirements_updated: true } }
            : {}),
          error_message: "版本排期刚刚发生变化，已刷新最新版本号预览，请再次确认执行。",
        };
      }
    }
    if (!patchRes.ok) {
      throw new Error(patchRes.body.message || `更新版本失败（HTTP ${patchRes.status}）`);
    }
    const finalId = patchRes.body.id || releaseId;
    const finalName =
      patchRes.body.name || String(payload.release_name || preview.release_name || "");
    return {
      status: "succeeded",
      result: {
        id: finalId,
        name: finalName,
        release_date: patchRes.body.release_date ?? nextDate,
        merged: Boolean(preview.merged),
        requirements_updated: requirementsUpdated,
        href: `/versions/${finalId}`,
        label: `查看版本 ${finalName}`.trim(),
      },
      error_message: "",
    };
  },

  async update_repository({ apiOrigin }, { payload, preview }) {
    const repositoryId = String(payload.repository_id || "").trim();
    const alias = String(payload.alias || preview.alias || "").trim();
    if (!repositoryId) throw new Error("缺少待更新的仓库 ID");
    if (alias && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(alias)) {
      throw new Error("仓库别名仅支持字母、数字、点、下划线和短横线（1~120 字）");
    }
    const rawRemote = String(payload.remote_url ?? "").trim();
    const remoteUrl = rawRemote ? validateRemoteUrl(rawRemote) : "";
    const compareBranch = String(payload.commit_compare_branch || "").trim();
    if (!compareBranch) throw new Error("基线分支不能为空");
    const subpath = normalizeSubpathInput(String(payload.subpath ?? ""));
    const updated = await apiJsonOrThrow<{ id: string; alias: string; message?: string }>(
      apiOrigin,
      `/api/repositories/${encodeURIComponent(repositoryId)}`,
      {
        method: "PATCH",
        body: JSON.stringify({
          ...(alias ? { alias } : {}),
          remote_url: remoteUrl,
          commit_compare_branch: compareBranch,
          subpath,
          review_enabled: payload.review_enabled !== false,
          ai_summary_enabled: Boolean(payload.ai_summary_enabled),
        }),
      },
      "更新仓库失败",
    );
    const resolvedAlias = updated.alias || alias;
    return {
      status: "succeeded",
      result: {
        id: repositoryId,
        alias: resolvedAlias,
        href: `/repositories/${repositoryId}`,
        label: `查看仓库 ${resolvedAlias}`.trim(),
      },
      error_message: "",
    };
  },

  async save_repo_summary({ apiOrigin }, { payload, preview }) {
    const repositoryId = String(payload.repository_id || "").trim();
    const alias = String(payload.alias || preview.alias || "").trim();
    if (!repositoryId) throw new Error("缺少目标仓库 ID");
    const basePayload =
      payload.full_payload && typeof payload.full_payload === "object"
        ? (payload.full_payload as Record<string, unknown>)
        : {};
    const merged = {
      ...basePayload,
      domain: String(payload.domain ?? basePayload.domain ?? "").trim(),
      role: String(payload.role ?? basePayload.role ?? "unknown").trim() || "unknown",
      summary: String(payload.summary ?? basePayload.summary ?? "").trim(),
      matchTerms: Array.isArray(payload.match_terms)
        ? payload.match_terms.map(String).filter(Boolean)
        : Array.isArray(basePayload.matchTerms)
          ? basePayload.matchTerms
          : [],
      matchHints:
        payload.match_hints && typeof payload.match_hints === "object"
          ? payload.match_hints
          : basePayload.matchHints || { strong: [], weak: [] },
    };
    await apiJsonOrThrow<{ message?: string }>(
      apiOrigin,
      `/api/repositories/${encodeURIComponent(repositoryId)}`,
      {
        method: "PATCH",
        body: JSON.stringify({
          ai_summary_json: JSON.stringify(merged),
          ai_summary_head: String(payload.head_sha || "").trim(),
          ai_summary_error: "",
        }),
      },
      "保存仓库摘要失败",
    );
    return {
      status: "succeeded",
      result: {
        id: repositoryId,
        alias,
        href: `/repositories/${repositoryId}`,
        label: `查看仓库 ${alias || ""}`.trim(),
      },
      error_message: "",
    };
  },

  async save_push_plan({ apiOrigin }, { payload, preview }) {
    const releaseId = String(payload.release_id || "").trim();
    const versionName = String(payload.version_name || preview.version_name || "").trim();
    if (!releaseId) throw new Error("缺少目标版本 ID");
    await apiJsonOrThrow<{ message?: string }>(
      apiOrigin,
      `/api/releases/${encodeURIComponent(releaseId)}/push-plan`,
      {
        method: "PUT",
        body: JSON.stringify({
          project_name: String(payload.project_name || "").trim(),
          version_type: String(payload.version_type || "小版本").trim(),
          wiki: String(payload.wiki || "").trim(),
          scripts: String(payload.scripts || "").trim(),
          configs: String(payload.configs || "").trim(),
        }),
      },
      "保存推送计划失败",
    );
    return {
      status: "succeeded",
      result: {
        id: releaseId,
        name: versionName,
        href: `/versions/${releaseId}`,
        label: `查看版本 ${versionName || ""}`.trim(),
      },
      error_message: "",
    };
  },

  async open_workspace_tool({ app }, { payload, preview }) {
    const workspaceId = String(payload.workspace_id || "").trim();
    const workspaceSlug = String(payload.workspace_slug || preview.workspace_slug || "").trim();
    const ide = String(payload.ide || "cursor-agent").trim();
    const repositoryId = String(payload.repository_id || "").trim();
    const writeHandoff = Boolean(payload.write_handoff_brief);
    const handoffNote = typeof payload.handoff_note === "string" ? payload.handoff_note.trim() : "";
    const runMode = payload.run_mode === "managed" ? "managed" : "interactive";
    const permissionMode =
      payload.permission_mode === "plan" ||
      payload.permission_mode === "edit" ||
      payload.permission_mode === "auto"
        ? payload.permission_mode
        : "edit";
    const resumeRunId =
      typeof payload.resume_run_id === "string" ? payload.resume_run_id.trim() : "";
    const injectPrompt = Boolean(payload.inject_prompt);
    if (!workspaceId) throw new Error("缺少目标 Workspace ID");

    if (runMode === "managed") {
      const started = await injectLocalOrThrow<{
        run: {
          runId: string;
          threadId: string;
          tier: string;
          permissionMode: string;
          briefPath?: string;
          status: string;
        };
      }>(
        app,
        "POST",
        `/local/workspaces/${encodeURIComponent(workspaceId)}/cli-runs`,
        {
          tool: ide,
          prompt: handoffNote || `按 .cwm-handoff.md 推进 ${workspaceSlug || workspaceId}`,
          writeHandoff,
          permissionMode,
          ...(resumeRunId ? { resumeRunId } : {}),
          ...(handoffNote ? { handoffNote } : {}),
          ...(repositoryId ? { repositoryId } : {}),
        },
        "启动托管 CLI Agent 失败",
      );
      return {
        status: "succeeded",
        result: {
          workspace_id: workspaceId,
          ...(workspaceSlug ? { workspace_slug: workspaceSlug } : {}),
          ide,
          run_mode: "managed",
          permission_mode: started.run.permissionMode,
          tier: started.run.tier,
          run_id: started.run.runId,
          thread_id: started.run.threadId,
          ...(started.run.briefPath ? { brief_path: started.run.briefPath } : {}),
          href: `/workspaces/${workspaceId}`,
          label: `前往 Workspace 查看全部记录`,
        },
        error_message: "",
      };
    }

    const parsed = await injectLocalOrThrow<{
      briefPath?: string;
      injectedPrompt?: boolean;
      copiedPrompt?: boolean;
      guiPrompt?: string;
    }>(
      app,
      "POST",
      "/local/tools/launch",
      {
        workspaceId,
        ide,
        ...(repositoryId ? { repositoryId } : {}),
        ...(writeHandoff ? { writeHandoff: true } : {}),
        ...(handoffNote ? { handoffNote } : {}),
        ...(injectPrompt ? { injectPrompt: true } : {}),
        copyPromptToClipboard: true,
      },
      "打开工具失败",
    );
    return {
      status: "succeeded",
      result: {
        workspace_id: workspaceId,
        ide,
        run_mode: "interactive",
        ...(parsed.injectedPrompt ? { injected_prompt: true } : {}),
        ...(parsed.copiedPrompt ? { copied_prompt: true } : {}),
        ...(parsed.guiPrompt ? { gui_prompt: parsed.guiPrompt } : {}),
        ...(parsed.briefPath ? { brief_path: parsed.briefPath } : {}),
        href: `/workspaces/${workspaceId}`,
        label: `查看 Workspace ${workspaceSlug || ""}`.trim(),
      },
      error_message: "",
    };
  },

  async dispatch_workers({ app }, { cardId, payload, preview }) {
    const workspaceId = String(payload.workspace_id || "").trim();
    const workspaceSlug = String(payload.workspace_slug || preview.workspace_slug || "").trim();
    if (!workspaceId) throw new Error("缺少目标 Workspace ID");
    const rawWorkers = Array.isArray(payload.workers)
      ? (payload.workers as Array<Record<string, unknown>>)
      : [];
    if (rawWorkers.length === 0) throw new Error("请至少保留 1 个子 Agent 任务");

    const started = await injectLocalOrThrow<{
      batch: {
        batchId: string;
        title: string;
        status: string;
        workers: Array<{ dispatchId: string; title: string; status: string }>;
      };
    }>(
      app,
      "POST",
      `/local/workspaces/${encodeURIComponent(workspaceId)}/orchestrations`,
      {
        title: String(payload.title || "").trim() || `编排 ${rawWorkers.length} 个子 Agent`,
        goal: String(payload.goal || "").trim(),
        ...(typeof payload.parent_session_id === "string" && payload.parent_session_id
          ? { parentSessionId: payload.parent_session_id }
          : {}),
        ...(cardId ? { parentCardId: cardId } : {}),
        autoReviewPolicy: {
          enabled: Boolean(payload.auto_review_enabled),
          maxRetriesPerWorker:
            typeof payload.max_retries === "number"
              ? Math.min(3, Math.max(0, Math.round(payload.max_retries)))
              : 1,
        },
        workers: rawWorkers.map((w, idx) => ({
          taskKey: String(w.task_key || `w${idx + 1}`).trim() || `w${idx + 1}`,
          role: String(w.role || "").trim(),
          title: String(w.title || "").trim(),
          prompt: String(w.prompt || "").trim(),
          ...(typeof w.repository_id === "string" && w.repository_id
            ? { repositoryId: w.repository_id }
            : {}),
          ...(typeof w.repository_alias === "string" && w.repository_alias
            ? { repositoryAlias: w.repository_alias }
            : {}),
          tool: String(w.tool || "claudecode-cli"),
          ...(typeof w.agent_id === "string" && w.agent_id ? { agentId: w.agent_id } : {}),
          permissionMode: String(w.permission_mode || "edit"),
          dependsOn: Array.isArray(w.depends_on)
            ? w.depends_on.map((d) => String(d).trim()).filter(Boolean)
            : [],
        })),
      },
      "启动主/子 Agent 编排批次失败",
    );

    return {
      status: "succeeded",
      result: {
        workspace_id: workspaceId,
        ...(workspaceSlug ? { workspace_slug: workspaceSlug } : {}),
        batch_id: started.batch.batchId,
        worker_count: started.batch.workers.length,
        batch_status: started.batch.status,
        href: `/workspaces/${workspaceId}?tab=agents`,
        artifacts_href: `/workspaces/${workspaceId}?tab=artifacts`,
        label: "前往 Workspace 查看编排与产出",
      },
      error_message: "",
    };
  },

  async archive_release({ apiOrigin }, { payload, preview }) {
    const releaseId = String(payload.release_id || "").trim();
    const releaseName = String(payload.release_name || preview.release_name || "").trim();
    if (!releaseId) throw new Error("缺少目标版本 ID");
    const archived = await apiJsonOrThrow<{ id?: string; name?: string; message?: string }>(
      apiOrigin,
      `/api/releases/${encodeURIComponent(releaseId)}/archive`,
      { method: "POST" },
      "归档版本失败",
    );
    return {
      status: "succeeded",
      result: {
        id: releaseId,
        name: archived.name || releaseName,
        href: `/versions/${releaseId}`,
        label: `查看已归档版本 ${archived.name || releaseName}`.trim(),
      },
      error_message: "",
    };
  },

  async send_notification({ app, apiOrigin }, { payload, preview }) {
    const kind = payload.kind === "push_plan" ? "push_plan" : "review";
    const releaseId = String(payload.release_id || "").trim();
    const releaseName = String(payload.release_name || preview.release_name || "").trim();
    const token = String(payload.token || "").trim();
    const confirmRepeat = Boolean(payload.confirm_repeat);
    const confirmStale = Boolean(payload.confirm_stale);
    if (!releaseId) throw new Error("缺少目标版本 ID");

    if (kind === "review") {
      await injectLocalOrThrow<Record<string, unknown>>(
        app,
        "POST",
        `/local/releases/${encodeURIComponent(releaseId)}/review/notify`,
        { token, confirm_repeat: confirmRepeat, confirm_stale: confirmStale },
        "发送审查通知失败",
      );
    } else {
      await apiJsonOrThrow<{ message?: string }>(
        apiOrigin,
        `/api/releases/${encodeURIComponent(releaseId)}/push-plan/notify`,
        {
          method: "POST",
          body: JSON.stringify({
            token,
            content: String(payload.content || ""),
            confirm_repeat: confirmRepeat,
          }),
        },
        "发送推送计划通知失败",
      );
    }
    return {
      status: "succeeded",
      result: {
        kind,
        release_id: releaseId,
        href: `/versions/${releaseId}`,
        label: `查看版本 ${releaseName || ""}`.trim(),
      },
      error_message: "",
    };
  },

  async manage_repository_group({ apiOrigin }, { payload }) {
    const action =
      payload.action === "delete" ? "delete" : payload.action === "update" ? "update" : "create";
    const groupId = String(payload.group_id || "").trim();
    const name = String(payload.name || "").trim();
    const description = String(payload.description || "").trim();
    const members = Array.isArray(payload.members)
      ? (payload.members as Array<{ repository_id?: string; is_primary?: boolean }>)
          .map((item) => ({
            repository_id: String(item.repository_id || "").trim(),
            is_primary: Boolean(item.is_primary),
          }))
          .filter((item) => item.repository_id)
      : [];

    if (action === "create") {
      if (!name) throw new Error("分组名称不能为空");
      const created = await apiJsonOrThrow<{ id?: string; name?: string; message?: string }>(
        apiOrigin,
        "/api/repository-groups",
        { method: "POST", body: JSON.stringify({ name, description, members }) },
        "创建仓库分组失败",
      );
      return {
        status: "succeeded",
        result: {
          id: created.id || "",
          name: created.name || name,
          href: "/repositories",
          label: "前往仓库管理",
        },
        error_message: "",
      };
    }

    if (!groupId) throw new Error("缺少目标仓库分组 ID");
    if (action === "delete") {
      await apiJsonOrThrow<{ message?: string }>(
        apiOrigin,
        `/api/repository-groups/${encodeURIComponent(groupId)}`,
        { method: "DELETE" },
        "删除仓库分组失败",
      );
      return {
        status: "succeeded",
        result: { id: groupId, deleted: true, href: "/repositories", label: "前往仓库管理" },
        error_message: "",
      };
    }

    const updated = await apiJsonOrThrow<{ id?: string; name?: string; message?: string }>(
      apiOrigin,
      `/api/repository-groups/${encodeURIComponent(groupId)}`,
      { method: "PATCH", body: JSON.stringify({ name, description, members }) },
      "更新仓库分组失败",
    );
    return {
      status: "succeeded",
      result: {
        id: updated.id || groupId,
        name: updated.name || name,
        href: "/repositories",
        label: "前往仓库管理",
      },
      error_message: "",
    };
  },

  async call_mcp_tool({ load }, { payload }) {
    const serverId = String(payload.server_id || "").trim();
    const toolName = String(payload.tool_name || "").trim();
    const rawArgs =
      payload.arguments &&
      typeof payload.arguments === "object" &&
      !Array.isArray(payload.arguments)
        ? (payload.arguments as Record<string, unknown>)
        : {};
    if (!serverId || !toolName) {
      throw new Error("缺少 MCP 服务器或工具名称");
    }
    const server = (load().mcpServers ?? []).find((item) => item.id === serverId);
    if (!server) {
      throw new Error(`本机未找到 MCP 服务器「${serverId}」，请在设置页检查配置`);
    }
    if (!server.enabled) {
      throw new Error(`MCP 服务器「${server.name}」当前已禁用`);
    }
    const callResult = await defaultMcpManager.callTool(server, toolName, rawArgs);
    if (callResult.isError) {
      throw new Error(callResult.text || `MCP 工具 ${toolName} 执行失败`);
    }
    return {
      status: "succeeded",
      result: {
        server_id: server.id,
        server_name: server.name,
        tool_name: toolName,
        text: callResult.text.slice(0, 24_000),
        ...(callResult.structuredContent !== undefined
          ? { structured: callResult.structuredContent }
          : {}),
      },
      error_message: "",
    };
  },

  async upsert_mcp_server({ home, load }, { payload }) {
    const state = load();
    const list = Array.isArray(state.mcpServers) ? [...state.mcpServers] : [];
    const targetId = String(payload.id || "").trim();
    const existingIndex = list.findIndex((item) => item.id === targetId);
    const existing = existingIndex >= 0 ? list[existingIndex] : undefined;
    const rawEnv =
      payload.env && typeof payload.env === "object" && !Array.isArray(payload.env)
        ? Object.fromEntries(
            Object.entries(payload.env as Record<string, unknown>).map(([k, v]) => [
              k,
              String(v ?? ""),
            ]),
          )
        : undefined;
    const rawHeaders =
      payload.headers && typeof payload.headers === "object" && !Array.isArray(payload.headers)
        ? Object.fromEntries(
            Object.entries(payload.headers as Record<string, unknown>).map(([k, v]) => [
              k,
              String(v ?? ""),
            ]),
          )
        : undefined;
    const normalized = normalizeIncomingMcpServer(
      {
        id: targetId,
        name: String(payload.name || targetId).trim(),
        transport: payload.transport === "http" ? "http" : "stdio",
        enabled: payload.enabled === undefined ? true : Boolean(payload.enabled),
        approvalPolicy: payload.approval_policy as McpApprovalPolicy | undefined,
        command: typeof payload.command === "string" ? payload.command : undefined,
        args: Array.isArray(payload.args) ? payload.args.map(String) : undefined,
        cwd: typeof payload.cwd === "string" ? payload.cwd : undefined,
        env: rawEnv,
        url: typeof payload.url === "string" ? payload.url : undefined,
        headers: rawHeaders,
      },
      existing,
    );
    if (existingIndex >= 0) {
      list[existingIndex] = normalized;
    } else {
      list.push(normalized);
    }
    const dir = home ?? stateDirectory();
    writeState({ ...state, mcpServers: list }, dir);
    defaultMcpManager.invalidate(normalized.id);
    let toolCount = 0;
    let toolNames: string[] = [];
    let probeError = "";
    if (normalized.enabled) {
      try {
        const probe = await defaultMcpManager.discoverServer(normalized, { forceRefresh: true });
        toolCount = probe.tools.length;
        toolNames = probe.tools.slice(0, 12).map((item) => item.name);
        if (!probe.ok && probe.error) {
          probeError = probe.error;
        }
      } catch (error) {
        probeError = error instanceof Error ? error.message : String(error);
      }
    }
    return {
      status: "succeeded",
      result: {
        server: sanitizeMcpServerForPublic(normalized),
        updated: existingIndex >= 0,
        tool_count: toolCount,
        tool_names: toolNames,
        ...(probeError ? { probe_error: probeError } : {}),
        href: "/settings",
        label: "前往设置查看 MCP",
      },
      error_message: "",
    };
  },

  system_upgrade: async (ctx, input) => {
    const manager = ctx.updateManager;
    if (!manager) {
      throw new Error("当前客户端实例未启用系统更新管理器");
    }
    const targetTag = String(input.payload.target_tag || "").trim();
    const syncBackend =
      typeof input.payload.sync_backend === "boolean" ? input.payload.sync_backend : undefined;
    const forceCancelActiveTasks = Boolean(input.payload.force_cancel_active_tasks);
    if (
      Boolean(input.preview?.requires_remote_schema_ack) &&
      input.payload.confirm_remote_schema !== true
    ) {
      return {
        status: "pending",
        error_message: "目标版本包含数据库表结构迁移且后端不在同机，请先勾选风险确认后再执行升级",
      };
    }
    try {
      const job = await manager.startInstall({
        ...(targetTag ? { targetTag } : {}),
        ...(syncBackend !== undefined ? { syncBackend } : {}),
        forceCancelActiveTasks,
        ...(input.cardId ? { actionCardId: input.cardId } : {}),
      });
      return {
        status: "executing",
        result: {
          job_id: job.jobId,
          target_tag: job.targetTag,
          target_version: job.targetVersion,
          from_version: job.fromVersion,
          previous_boot_id: job.previousBootId,
          needs_offline_handoff: job.needsOfflineHandoff,
        },
        error_message: "",
      };
    } catch (error) {
      if (error instanceof UpdateConflictError && error.code === "ACTIVE_TASKS_RUNNING") {
        return {
          status: "pending",
          preview: {
            ...input.preview,
            ...(error.activeTasks ? { active_tasks: error.activeTasks } : {}),
          },
          error_message: error.message,
        };
      }
      throw error;
    }
  },

  configure_user: async (ctx, input) => {
    const home = ctx.home || stateDirectory();
    const raw = input.payload || {};
    const dismiss = Boolean(raw.onboardingDismissed ?? raw.onboarding_dismissed);
    const sanitizedPayload = sanitizeActionCardPayloadForPersist("configure_user", raw);

    if (dismiss) {
      const saved = await saveLocalTeamConfig(home, ctx.apiOrigin, {
        onboardingDismissed: true,
      });
      if (!saved.enabled) {
        ctx.pipelineWatcher?.dispose();
      }
      return {
        status: "succeeded",
        payload: { ...sanitizedPayload, onboarding_dismissed: true },
        result: {
          dismissed: true,
          enabled: saved.enabled,
          member: saved.member,
          display_name: saved.displayName,
          effective_api_origin: saved.effectiveApiOrigin,
          member_changed: saved.memberChanged,
          origin_changed: saved.originChanged,
          client_effects: [
            {
              type: "team_mode_changed",
              enabled: saved.enabled,
              originChanged: saved.originChanged,
              memberChanged: saved.memberChanged,
              member: saved.member,
              displayName: saved.displayName,
              effectiveApiOrigin: saved.effectiveApiOrigin,
            },
          ] satisfies ClientUiEffect[],
          href: "/settings#settings-team",
          label: "前往团队与共享设置",
        },
        error_message: "",
      };
    }

    const memberRaw = typeof raw.member === "string" ? raw.member.trim() : "";
    if (!memberRaw) {
      return {
        status: "pending",
        payload: sanitizedPayload,
        error_message: "请填写本机成员标识（如 jason、alice），或点击「保持单机模式」",
      };
    }

    const rawAliases = raw.aliases;
    const aliases = Array.isArray(rawAliases)
      ? rawAliases.map((item) => String(item ?? "").trim()).filter(Boolean)
      : typeof rawAliases === "string"
        ? rawAliases
            .split(/[,\uFF0C、/\n]+/)
            .map((item) => item.trim())
            .filter(Boolean)
        : undefined;

    const apiOrigin =
      raw.apiOrigin !== undefined
        ? String(raw.apiOrigin)
        : raw.api_origin !== undefined
          ? String(raw.api_origin)
          : undefined;
    const displayName =
      raw.displayName !== undefined
        ? String(raw.displayName)
        : raw.display_name !== undefined
          ? String(raw.display_name)
          : undefined;
    const teamToken =
      raw.teamToken !== undefined
        ? String(raw.teamToken)
        : raw.team_token !== undefined
          ? String(raw.team_token)
          : undefined;
    const clearTeamToken = Boolean(raw.clearTeamToken ?? raw.clear_team_token);
    const claimUnowned = Boolean(raw.claimUnowned ?? raw.claim_unowned);
    const allowMemberSwitch = Boolean(raw.allowMemberSwitch ?? raw.allow_member_switch);
    const rawIm =
      raw.imHandles && typeof raw.imHandles === "object"
        ? (raw.imHandles as Record<string, unknown>)
        : raw.im_handles && typeof raw.im_handles === "object"
          ? (raw.im_handles as Record<string, unknown>)
          : undefined;
    const imHandles = rawIm
      ? {
          wecomUserId:
            typeof rawIm.wecomUserId === "string"
              ? rawIm.wecomUserId
              : typeof rawIm.wecom_userid === "string"
                ? rawIm.wecom_userid
                : undefined,
          mobile: typeof rawIm.mobile === "string" ? rawIm.mobile : undefined,
          feishuOpenId:
            typeof rawIm.feishuOpenId === "string"
              ? rawIm.feishuOpenId
              : typeof rawIm.feishu_open_id === "string"
                ? rawIm.feishu_open_id
                : undefined,
        }
      : undefined;

    const saved = await saveLocalTeamConfig(home, ctx.apiOrigin, {
      ...(apiOrigin !== undefined ? { apiOrigin } : {}),
      member: memberRaw,
      ...(displayName !== undefined ? { displayName } : {}),
      ...(aliases !== undefined ? { aliases } : {}),
      ...(imHandles ? { imHandles } : {}),
      ...(teamToken !== undefined ? { teamToken } : {}),
      clearTeamToken,
      claimUnowned,
      allowMemberSwitch,
      onboardingDismissed: false,
    });
    if (!saved.enabled) {
      ctx.pipelineWatcher?.dispose();
    }
    const probe = await probeLocalTeamConnection(home, ctx.apiOrigin, {
      apiOrigin: saved.effectiveApiOrigin,
    });

    return {
      status: "succeeded",
      payload: {
        ...sanitizedPayload,
        api_origin: saved.apiOrigin,
        member: saved.member,
        display_name: saved.displayName,
        aliases: saved.aliases,
        claim_unowned: claimUnowned,
        clear_team_token: false,
      },
      result: {
        enabled: saved.enabled,
        member: saved.member,
        display_name: saved.displayName || saved.member,
        aliases: saved.aliases,
        api_origin: saved.apiOrigin,
        effective_api_origin: saved.effectiveApiOrigin,
        team_token_set: saved.teamTokenSet,
        profile_synced: saved.profileSynced,
        claimed: saved.claimed ?? null,
        member_changed: saved.memberChanged,
        origin_changed: saved.originChanged,
        mcp_endpoint: saved.mcpEndpoint,
        mcp_config_snippet: saved.mcpConfigSnippet,
        probe,
        client_effects: [
          {
            type: "team_mode_changed",
            enabled: saved.enabled,
            originChanged: saved.originChanged,
            memberChanged: saved.memberChanged,
            member: saved.member,
            displayName: saved.displayName,
            effectiveApiOrigin: saved.effectiveApiOrigin,
          },
        ] satisfies ClientUiEffect[],
        href: "/settings#settings-team",
        label: "前往团队与共享设置",
      },
      error_message: "",
    };
  },

  create_handoff: async ({ apiOrigin }, { payload }) => {
    const rawToMember = String(payload.to_member || "").trim();
    const title = String(payload.title || "").trim();
    if (!rawToMember) throw new Error("请选择要交付的目标成员");
    if (!title) throw new Error("请填写交付单标题");
    const members = await fetchTeamMembers(apiOrigin);
    const toMember = resolveOwnerSlug(members, rawToMember) || rawToMember;
    const created = await apiJsonOrThrow<{
      id: string;
      title: string;
      to_member: string;
      to_display_name: string;
      status: string;
      notification_state?: string;
      missing_im_handles?: string[];
      message?: string;
    }>(
      apiOrigin,
      "/api/handoffs",
      {
        method: "POST",
        body: JSON.stringify({
          to_member: toMember,
          title,
          summary_md: String(payload.summary_md || ""),
          payload: payload.payload && typeof payload.payload === "object" ? payload.payload : {},
          requirement_id: payload.requirement_id || null,
          source_workspace_id: payload.source_workspace_id || null,
          target_workspace_id: payload.target_workspace_id || null,
          release_id: payload.release_id || null,
          deploy_watch_id: payload.deploy_watch_id || null,
          wait_for_deploy: Boolean(payload.wait_for_deploy),
          notify_group: payload.notify_group !== false,
        }),
      },
      "创建 Agent 交付单失败",
    );
    return {
      status: "succeeded",
      result: {
        id: created.id,
        title: created.title,
        to_member: created.to_member,
        to_display_name: created.to_display_name || created.to_member,
        handoff_status: created.status,
        notification_state: created.notification_state || "",
        missing_im_handles: created.missing_im_handles ?? [],
        href: "/inbox",
        label: "前往协作收件箱查看",
      },
      error_message: "",
    };
  },

  send_team_reminder: async ({ apiOrigin }, { payload }) => {
    const rawTargets = Array.isArray(payload.target_members)
      ? payload.target_members.map((item) => String(item ?? "").trim()).filter(Boolean)
      : [];
    const content = String(payload.content || "").trim();
    if (!rawTargets.length) throw new Error("请选择至少一位需要 @提醒 的成员");
    if (!content) throw new Error("提醒内容不能为空");
    const members = await fetchTeamMembers(apiOrigin);
    const targets = [
      ...new Set(rawTargets.map((item) => resolveOwnerSlug(members, item) || item).filter(Boolean)),
    ];
    const sent = await apiJsonOrThrow<{
      state: string;
      message: string;
      platform: string;
      mentioned_members: string[];
      missing_im_handles: string[];
    }>(
      apiOrigin,
      "/api/notifications/team/remind",
      {
        method: "POST",
        body: JSON.stringify({
          target_members: targets,
          title: String(payload.title || "").trim(),
          content,
          event_type: "agent_manual_remind",
          confirm_repeat: Boolean(payload.confirm_repeat),
        }),
      },
      "发送公共群 @提醒 失败",
    );
    return {
      status: sent.state === "failed" ? "failed" : "succeeded",
      result: {
        state: sent.state,
        message: sent.message,
        platform: sent.platform,
        mentioned_members: sent.mentioned_members ?? [],
        missing_im_handles: sent.missing_im_handles ?? [],
        href: "/settings#settings-notifications",
        label: "查看群机器人配置",
      },
      error_message: sent.state === "failed" ? sent.message || "发送群提醒失败" : "",
    };
  },

  start_deploy_watch: async (ctx, { payload }) => {
    const repoAlias = String(payload.repo_alias || "").trim();
    if (!repoAlias && !payload.repository_id) {
      throw new Error("请指定要追踪构建部署的仓库");
    }
    const rawNotifyMembers = Array.isArray(payload.notify_members)
      ? payload.notify_members.map((item) => String(item ?? "").trim()).filter(Boolean)
      : [];
    const members = rawNotifyMembers.length ? await fetchTeamMembers(ctx.apiOrigin) : [];
    const notifyMembers = [
      ...new Set(
        rawNotifyMembers.map((item) => resolveOwnerSlug(members, item) || item).filter(Boolean),
      ),
    ];
    const input = {
      repository_id:
        typeof payload.repository_id === "string" ? payload.repository_id || null : null,
      repo_alias: repoAlias,
      workspace_id: typeof payload.workspace_id === "string" ? payload.workspace_id || null : null,
      requirement_id:
        typeof payload.requirement_id === "string" ? payload.requirement_id || null : null,
      release_id: typeof payload.release_id === "string" ? payload.release_id || null : null,
      source_branch: String(payload.source_branch || ""),
      target_branch: String(payload.target_branch || payload.environment || "test"),
      environment: String(payload.environment || payload.target_branch || "test"),
      commit_sha: String(payload.commit_sha || ""),
      track_ci: payload.track_ci !== false,
      track_deploy: payload.track_deploy !== false,
      notify_members: notifyMembers,
    };
    const watch = ctx.pipelineWatcher
      ? await ctx.pipelineWatcher.startWatch(input)
      : await apiJsonOrThrow<{
          id: string;
          repo_alias: string;
          environment: string;
          overall_status: string;
          watch_mode: string;
          message?: string;
        }>(
          ctx.apiOrigin,
          "/api/pipelines/watches",
          { method: "POST", body: JSON.stringify(input) },
          "启动部署追踪失败",
        );
    return {
      status: "succeeded",
      result: {
        id: watch.id,
        repo_alias: watch.repo_alias,
        environment: watch.environment,
        overall_status: watch.overall_status,
        watch_mode: watch.watch_mode,
        href: "/inbox?tab=watches",
        label: "前往追踪看板查看",
      },
      error_message: "",
    };
  },

  system_control: async (ctx, input) => {
    return await executeSystemControlAction(ctx, input);
  },
};

const SINGLE_INTENTS = new Set<string>(Object.keys(SINGLE_ACTION_HANDLERS));

export function isSingleActionIntent(value: string): value is SingleActionIntent {
  return SINGLE_INTENTS.has(value);
}

export async function executeSingleAction(
  ctx: ActionExecutionContext,
  input: SingleActionExecutionInput,
): Promise<SingleActionOutcome> {
  const handler = SINGLE_ACTION_HANDLERS[input.intent];
  if (!handler) {
    throw new Error(`不支持的意图动作：${String(input.intent)}`);
  }
  return await handler(ctx, input);
}

function summarizeTaskPlan(tasks: TaskPlanItem[]): Record<string, unknown> {
  const enabledTasks = tasks.filter((item) => item.status !== "skipped");
  const completedCount = enabledTasks.filter((item) => item.status === "succeeded").length;
  const pausedTask = tasks.find((item) => item.status === "waiting_confirm");
  const failedTask = tasks.find(
    (item) => item.status === "partial_failed" || item.status === "failed",
  );
  const links: Array<{ href: string; label: string; task_id: string }> = [];
  const seenHref = new Set<string>();
  for (const task of tasks) {
    const href = typeof task.result?.href === "string" ? task.result.href : "";
    const label = typeof task.result?.label === "string" ? task.result.label : "";
    if (href && !seenHref.has(href)) {
      seenHref.add(href);
      links.push({ href, label: label || "查看详情", task_id: task.id });
    }
  }
  const lastLink = links.at(-1);
  return {
    completed_count: completedCount,
    total_count: enabledTasks.length,
    ...(pausedTask ? { paused_task_id: pausedTask.id } : {}),
    ...(failedTask ? { failed_task_id: failedTask.id } : {}),
    links,
    ...(lastLink ? { href: lastLink.href, label: lastLink.label } : {}),
  };
}

function isDestructiveTaskNeedingConfirm(task: TaskPlanItem): boolean {
  if (task.requires_confirm === true) return true;
  if (task.intent === "delete_requirement" && task.payload.mode === "permanent") return true;
  if (task.intent === "delete_workspace" && task.payload.delete_definition === true) return true;
  if (task.intent === "update_release" && task.preview.merged === true) return true;
  if (task.intent === "archive_release") return true;
  if (task.intent === "send_notification") return true;
  if (task.intent === "manage_repository_group" && task.payload.action === "delete") return true;
  return false;
}

async function resolveUpstreamBindingsForTask(
  ctx: ActionExecutionContext,
  task: TaskPlanItem,
  completedById: Map<string, TaskPlanItem>,
): Promise<TaskPlanItem> {
  const payload: Record<string, unknown> = { ...(task.payload || {}) };
  const preview: Record<string, unknown> = { ...(task.preview || {}) };
  let title = task.title;

  // 1. Resolve repository_ref inside payload.repositories (e.g. from upstream create_repository)
  if (Array.isArray(payload.repositories)) {
    const nextRepos = (payload.repositories as Array<Record<string, unknown>>).map((entry) => {
      const repoRefId = parseTaskRef(entry.repository_ref);
      if (!repoRefId) return entry;
      const dep = completedById.get(repoRefId);
      if (!dep || typeof dep.result?.id !== "string" || !dep.result.id) {
        throw new Error(`前置步骤 ${repoRefId} 尚未产生有效的仓库 ID`);
      }
      return {
        ...entry,
        repository_id: dep.result.id,
        alias: String(dep.result.alias || entry.alias || ""),
        ...(entry.from_ref === undefined && dep.result.commit_compare_branch
          ? { from_ref: String(dep.result.commit_compare_branch) }
          : {}),
        ...(entry.subpath === undefined && dep.result.subpath !== undefined
          ? { subpath: String(dep.result.subpath) }
          : {}),
      };
    });
    payload.repositories = nextRepos;
  }

  // 2. Resolve workspace_ref (from upstream create_workspace)
  const wsRefId = parseTaskRef(payload.workspace_ref);
  if (wsRefId) {
    const dep = completedById.get(wsRefId);
    if (!dep || typeof dep.result?.id !== "string") {
      throw new Error(`前置步骤 ${wsRefId} 尚未产生有效的 Workspace ID`);
    }
    payload.workspace_id = dep.result.id;
    if (typeof dep.result.slug === "string" && dep.result.slug) {
      payload.slug = dep.result.slug;
      preview.slug = dep.result.slug;
    }
  }

  // 3. Resolve requirement_ref (from upstream create_requirement)
  const reqRefId = parseTaskRef(payload.requirement_ref);
  if (reqRefId) {
    const dep = completedById.get(reqRefId);
    if (!dep || typeof dep.result?.id !== "string") {
      throw new Error(`前置步骤 ${reqRefId} 尚未产生有效的需求 ID`);
    }
    const reqId = dep.result.id;
    const reqKey = String(dep.result.key || payload.requirement_key || "").trim();
    const reqTitle = String(dep.result.title || payload.requirement_title || "").trim();
    payload.requirement_id = reqId;
    if (reqKey) {
      payload.requirement_key = reqKey;
      preview.requirement_key = reqKey;
    }
    if (reqTitle) {
      payload.requirement_title = reqTitle;
      preview.requirement_title = reqTitle;
    }

    if (task.intent === "create_workspace") {
      const initialKey = String(preview.initial_requirement_key || "").trim();
      const initialTitle = String(preview.initial_requirement_title || "").trim();
      const autoSlug = String(preview.auto_slug || "").trim();
      const currentDesc = String(payload.description || "").trim();
      if (!currentDesc || (initialTitle && currentDesc === initialTitle)) {
        payload.description = reqTitle;
      }
      const currentSlug = String(payload.slug || "").trim();
      if (
        reqKey &&
        (!currentSlug ||
          (autoSlug && currentSlug === autoSlug && initialKey && reqKey !== initialKey))
      ) {
        const existingWorkspaces = await fetchAllApiPages<WorkspaceDto>(
          ctx.apiOrigin,
          "/api/workspaces?include_archived=true",
        );
        const derived = deriveWorkspaceSlug(
          reqKey,
          existingWorkspaces.map((item) => item.slug),
        );
        payload.slug = derived;
        preview.auto_slug = derived;
        const kind = payload.kind === "virtual" ? "virtual" : "local";
        title = `${kind === "local" ? "生成本地 Workspace" : "创建虚拟 Workspace"}：${derived}`;
        const localRoot = ctx.load().root;
        if (kind === "local" && localRoot) {
          preview.target_path = path.join(localRoot, `cw-${derived}`);
        }
      }
    } else if (task.intent === "schedule_requirement" && reqKey) {
      const releaseDate = String(payload.release_date || "").trim();
      if (releaseDate && !Array.isArray(payload.requirements)) {
        title = `排期 ${reqKey} → ${releaseDate}`;
      }
    }
  }

  // 3b. Resolve requirement_ref entries inside batch payload.requirements[]
  if (Array.isArray(payload.requirements)) {
    const nextReqEntries = (payload.requirements as Array<Record<string, unknown>>).map((entry) => {
      const entryRefId = parseTaskRef(entry.requirement_ref);
      if (!entryRefId) return entry;
      const dep = completedById.get(entryRefId);
      if (!dep || typeof dep.result?.id !== "string" || !dep.result.id) {
        throw new Error(`前置步骤 ${entryRefId} 尚未产生有效的需求 ID`);
      }
      return {
        ...entry,
        requirement_id: dep.result.id,
        requirement_key: String(dep.result.key || entry.requirement_key || ""),
        requirement_title: String(dep.result.title || entry.requirement_title || ""),
      };
    });
    payload.requirements = nextReqEntries;
    if (nextReqEntries[0] && typeof nextReqEntries[0].requirement_id === "string") {
      payload.requirement_id = nextReqEntries[0].requirement_id;
      if (typeof nextReqEntries[0].requirement_key === "string") {
        payload.requirement_key = nextReqEntries[0].requirement_key;
      }
      if (typeof nextReqEntries[0].requirement_title === "string") {
        payload.requirement_title = nextReqEntries[0].requirement_title;
      }
    }
  }

  // 4. Resolve release_ref (from upstream schedule_requirement / update_release)
  const relRefId = parseTaskRef(payload.release_ref);
  if (relRefId) {
    const dep = completedById.get(relRefId);
    if (!dep || typeof dep.result?.id !== "string" || !dep.result.id) {
      throw new Error(`前置步骤 ${relRefId} 尚未产生有效的版本 ID`);
    }
    const relId = dep.result.id;
    const relName = String(dep.result.name || payload.release_name || "").trim();
    const relDate = String(dep.result.release_date || payload.release_date || "").trim();
    payload.release_id = relId;
    if (relName) {
      payload.release_name = relName;
      preview.release_name = relName;
    }
    if (relDate) {
      payload.release_date = relDate;
      preview.release_date = relDate;
    }
    if (task.intent === "archive_release" && relName) {
      title = `归档版本 ${relName}`;
    }
  } else if (
    task.intent === "archive_release" &&
    !String(payload.release_id || "").trim() &&
    String(payload.release_date || "").trim()
  ) {
    const targetDate = String(payload.release_date || "").trim();
    const releases = await fetchAllApiPages<ReleaseDto>(ctx.apiOrigin, "/api/releases");
    const matched = releases.find((item) => !item.archived_at && item.release_date === targetDate);
    if (!matched) {
      throw new Error(`未找到发布日期为 ${targetDate} 的未归档版本`);
    }
    payload.release_id = matched.id;
    payload.release_name = matched.name;
    preview.release_name = matched.name;
    preview.release_date = matched.release_date || targetDate;
    preview.published = Boolean(matched.published_at);
    title = `归档版本 ${matched.name}`;
  }

  return { ...task, title, payload, preview };
}

function mergeIncomingTasks(storedTasks: TaskPlanItem[], incomingRaw: unknown): TaskPlanItem[] {
  const incomingList = Array.isArray(incomingRaw)
    ? (incomingRaw as Array<Partial<TaskPlanItem>>)
    : [];
  const incomingById = new Map(
    incomingList
      .filter((item) => typeof item?.id === "string" && item.id)
      .map((item) => [String(item.id), item]),
  );

  return storedTasks.map((task) => {
    // Already completed tasks are immutable so retries never re-run or lose outputs
    if (task.status === "succeeded") return { ...task };
    const patch = incomingById.get(task.id);
    if (!patch) return { ...task };
    const enabled = patch.enabled !== undefined ? Boolean(patch.enabled) : task.enabled !== false;
    const mergedPayload =
      patch.payload && typeof patch.payload === "object"
        ? { ...(task.payload || {}), ...(patch.payload as Record<string, unknown>) }
        : { ...(task.payload || {}) };
    const mergedPreview =
      patch.preview && typeof patch.preview === "object"
        ? { ...(task.preview || {}), ...(patch.preview as Record<string, unknown>) }
        : { ...(task.preview || {}) };
    return { ...task, enabled, payload: mergedPayload, preview: mergedPreview };
  });
}

export async function executeTaskPlan(
  ctx: ActionExecutionContext,
  card: ActionCardDto,
  body: ActionExecuteRequestBody,
  persistCard: (patch: Record<string, unknown>) => Promise<ActionCardDto>,
): Promise<ActionCardDto> {
  const storedPayload = card.payload || {};
  const storedTasks = Array.isArray(storedPayload.tasks)
    ? (storedPayload.tasks as TaskPlanItem[])
    : [];
  if (storedTasks.length === 0) {
    return await persistCard({ status: "failed", error_message: "任务计划为空，无可执行的步骤" });
  }

  const summaryText =
    typeof body.payload?.summary === "string"
      ? body.payload.summary
      : String(storedPayload.summary || "");
  const tasks = mergeIncomingTasks(storedTasks, body.payload?.tasks);
  const confirmedTaskId = String(body.confirmedTaskId || "").trim();

  // Apply explicit enable/disable status before running
  for (let i = 0; i < tasks.length; i += 1) {
    const task = tasks[i];
    if (task.status === "succeeded") continue;
    if (task.enabled === false) {
      tasks[i] = { ...task, status: "skipped", error_message: "" };
    } else if (task.status === "skipped") {
      tasks[i] = { ...task, status: "pending", error_message: "" };
    }
  }

  const savePlan = async (status: string, errorMessage = "") =>
    await persistCard({
      status,
      payload: { ...storedPayload, summary: summaryText, tasks },
      result: summarizeTaskPlan(tasks),
      error_message: errorMessage,
    });

  const emitPlanCheckpoint = (input: {
    step: number;
    nodeId: string;
    nodeLabel: string;
    nextNode: string;
    edgeKind: "normal" | "conditional" | "interrupt" | "end";
    edgeLabel?: string;
    status: "running" | "interrupted" | "completed" | "failed";
    error?: string;
    durationMs?: number;
  }) => {
    ctx.recorder?.emit({
      agentId: "action:task_plan",
      ...(input.durationMs === undefined ? {} : { durationMs: input.durationMs }),
      source: {
        file: "frontend/client/agent-action-executor.ts",
        fn: "executeTaskPlan",
      },
      kind: "graph_checkpoint",
      title:
        input.status === "interrupted"
          ? `TaskPlan Checkpoint #${input.step} 暂停待确认 · ${input.nodeLabel}`
          : `TaskPlan Checkpoint #${input.step} · ${input.nodeLabel} → ${input.nextNode}`,
      data: {
        graphId: "task-plan-dag",
        threadId: `action-card:${card.id}`,
        checkpointId: `plan-cp-${input.step}-${input.nodeId}`,
        step: input.step,
        nodeId: input.nodeId,
        nodeLabel: input.nodeLabel,
        nodeRole: "executor",
        nextNode: input.nextNode,
        edgeKind: input.edgeKind,
        ...(input.edgeLabel ? { edgeLabel: input.edgeLabel } : {}),
        status: input.status,
        resumed: Boolean(confirmedTaskId || body.retryTaskId),
        stateKeysChanged: ["tasks"],
        ...(input.error ? { error: input.error } : {}),
      },
    });
  };

  await savePlan("executing", "");

  const completedById = new Map<string, TaskPlanItem>();
  for (const task of tasks) {
    if (task.status === "succeeded") completedById.set(task.id, task);
  }

  for (let i = 0; i < tasks.length; i += 1) {
    let task = tasks[i];
    if (task.status === "succeeded" || task.status === "skipped") continue;

    // Check upstream dependencies
    const deps = Array.isArray(task.depends_on) ? task.depends_on : [];
    const skippedDep = deps.find(
      (depId) => tasks.find((t) => t.id === depId)?.status === "skipped",
    );
    if (skippedDep) {
      tasks[i] = { ...task, status: "skipped", error_message: "因前置步骤已跳过，本步骤未执行" };
      continue;
    }
    const missingDep = deps.find((depId) => !completedById.has(depId));
    if (missingDep) {
      tasks[i] = {
        ...task,
        status: "failed",
        error_message: `前置步骤 ${missingDep} 尚未完成，无法继续执行`,
      };
      return await savePlan(
        completedById.size > 0 ? "partial_failed" : "failed",
        tasks[i].error_message,
      );
    }

    // 通用延迟编译 / 暂停前刷新预览：对任意带 compile 声明的工具步骤统一求值 "$task:<id>.<path>" 并调用原工具编译
    const isRetryingPartial = task.status === "partial_failed";
    const compileSpec = task.compile;
    let compiledJustNow = false;
    let compiledFromDeferred = false;

    if (!isRetryingPartial && compileSpec?.tool_name) {
      const needsDeferredCompile = compileSpec.deferred === true;
      const needsConfirmRefresh =
        !needsDeferredCompile &&
        Boolean(compileSpec.refresh_before_confirm) &&
        confirmedTaskId !== task.id;

      if (needsDeferredCompile || needsConfirmRefresh) {
        const delegateTool = ctx.resolveDelegateTool?.(compileSpec.tool_name);
        if (!delegateTool) {
          const msg = `无法解析步骤 ${task.id} 对应的工具「${compileSpec.tool_name}」，请确认该工具已启用`;
          tasks[i] = { ...task, status: "failed", error_message: msg };
          return await savePlan(completedById.size > 0 ? "partial_failed" : "failed", msg);
        }
        try {
          const outputsByTaskId: Record<string, TaskOutputBindingSource> = {};
          for (const [depId, depTask] of completedById.entries()) {
            outputsByTaskId[depId] = {
              result: depTask.result || {},
              defaultOutputKey: depTask.default_output_key || depTask.compile?.default_output_key,
            };
          }
          const resolvedParams = resolveTaskExpressions(
            compileSpec.raw_params,
            outputsByTaskId,
          ) as Record<string, unknown>;
          const delegated = await delegateTool.execute(resolvedParams);
          if (!delegated.proposal) {
            throw new Error(`工具 ${compileSpec.tool_name} 未返回有效的确认提案`);
          }
          const compiledProp = delegated.proposal;
          const metaRisk = delegateTool.actionMeta?.risk ?? "normal";
          const nextRequiresConfirm =
            Boolean(task.requires_confirm) ||
            metaRisk !== "normal" ||
            (task.intent === "delete_requirement" && compiledProp.payload.mode === "permanent") ||
            (task.intent === "delete_workspace" &&
              compiledProp.payload.delete_definition === true) ||
            (task.intent === "update_release" && compiledProp.preview.merged === true) ||
            (task.intent === "manage_repository_group" && compiledProp.payload.action === "delete");

          task = {
            ...task,
            title: compiledProp.title || task.title,
            requires_confirm: nextRequiresConfirm,
            payload: compiledProp.payload,
            preview: { ...compiledProp.preview, deferred_preview: false },
            compile: { ...compileSpec, deferred: false },
            error_message: "",
          };
          tasks[i] = task;
          compiledJustNow = true;
          compiledFromDeferred = needsDeferredCompile;
          ctx.recorder?.emit({
            agentId: `action:${task.id}`,
            parentAgentId: "action:task_plan",
            kind: "action_execution",
            title: `通用延迟编译步骤 ${task.id} (${compileSpec.tool_name})`,
            source: {
              file: "frontend/client/agent-action-executor.ts",
              fn: "executeTaskPlan",
            },
            data: {
              phase: "deferred_compile",
              taskId: task.id,
              toolName: compileSpec.tool_name,
              intent: task.intent,
              rawParams: compileSpec.raw_params,
              resolvedParams,
              compiledPayload: task.payload,
              compiledPreview: task.preview,
            },
          });
        } catch (failure) {
          const message = failure instanceof Error ? failure.message : "延迟编译步骤参数失败";
          tasks[i] = { ...task, status: "failed", error_message: message };
          ctx.recorder?.emit({
            agentId: `action:${task.id}`,
            parentAgentId: "action:task_plan",
            kind: "action_execution",
            title: `延迟编译失败 · ${task.id} (${compileSpec.tool_name})`,
            source: {
              file: "frontend/client/agent-action-executor.ts",
              fn: "executeTaskPlan",
            },
            data: {
              phase: "error",
              taskId: task.id,
              toolName: compileSpec.tool_name,
              intent: task.intent,
              error: message,
            },
          });
          return await savePlan(completedById.size > 0 ? "partial_failed" : "failed", message);
        }
      }
    }

    // 兼容历史已落库卡片及前置可编辑 create_workspace 卡片的旧字段绑定
    if (!isRetryingPartial && !compiledJustNow) {
      const payloadBeforeResolve = task.payload;
      try {
        task = await resolveUpstreamBindingsForTask(ctx, task, completedById);
        tasks[i] = task;
        if (JSON.stringify(payloadBeforeResolve) !== JSON.stringify(task.payload)) {
          ctx.recorder?.emit({
            agentId: `action:${task.id}`,
            parentAgentId: "action:task_plan",
            kind: "action_execution",
            title: `解析前置步骤引用 $task:* · ${task.id} (${task.intent})`,
            source: {
              file: "frontend/client/agent-action-executor.ts",
              fn: "resolveUpstreamBindingsForTask",
            },
            data: {
              phase: "resolve_bindings",
              taskId: task.id,
              intent: task.intent,
              dependsOn: task.depends_on,
              beforePayload: payloadBeforeResolve,
              afterPayload: task.payload,
            },
          });
        }
      } catch (failure) {
        const message = failure instanceof Error ? failure.message : "解析前置步骤参数失败";
        tasks[i] = { ...task, status: "failed", error_message: message };
        ctx.recorder?.emit({
          agentId: `action:${task.id}`,
          parentAgentId: "action:task_plan",
          kind: "action_execution",
          title: `前置参数绑定失败 · ${task.id}`,
          source: {
            file: "frontend/client/agent-action-executor.ts",
            fn: "resolveUpstreamBindingsForTask",
          },
          data: { phase: "error", taskId: task.id, intent: task.intent, error: message },
        });
        return await savePlan(completedById.size > 0 ? "partial_failed" : "failed", message);
      }
    }

    // 延迟编译产出的排期步骤：展示最新版本号预览并暂停确认（对应 P-10）
    if (
      compiledFromDeferred &&
      task.intent === "schedule_requirement" &&
      confirmedTaskId !== task.id
    ) {
      tasks[i] = { ...task, status: "waiting_confirm", error_message: "" };
      ctx.recorder?.emit({
        agentId: `action:${task.id}`,
        parentAgentId: "action:task_plan",
        kind: "guardrail_event",
        title: `排期步骤 ${task.id} 自动拉取实时版本号预览并暂停待确认`,
        source: { file: "frontend/client/agent-action-executor.ts", fn: "executeTaskPlan" },
        data: {
          rule: "P-10_task_plan_schedule_preview_gate",
          taskId: task.id,
          requirementId: String(task.payload.requirement_id || ""),
          releaseDate: String(task.payload.release_date || ""),
          preview: tasks[i].preview,
        },
      });
      return await savePlan("pending", "");
    }

    // Gate A2-1: schedule_requirement with empty token (deferred until upstream requirement was created) -> fetch live preview & pause
    if (
      !isRetryingPartial &&
      task.intent === "schedule_requirement" &&
      !String(task.payload.token || "").trim()
    ) {
      const requirementId = String(task.payload.requirement_id || "").trim();
      const releaseDate = String(task.payload.release_date || "").trim();
      if (!requirementId || !/^\d{4}-\d{2}-\d{2}$/.test(releaseDate)) {
        const msg = !requirementId ? "缺少待排期的需求 ID" : "发布日期格式必须为 YYYY-MM-DD";
        tasks[i] = { ...task, status: "failed", error_message: msg };
        return await savePlan(completedById.size > 0 ? "partial_failed" : "failed", msg);
      }
      const previewRes = await apiJson<{
        summary?: string;
        token?: string;
        expected_release_id?: string | null;
        changes?: unknown[];
        message?: string;
      }>(
        ctx.apiOrigin,
        `/api/requirements/${encodeURIComponent(requirementId)}/schedule-preview?release_date=${encodeURIComponent(releaseDate)}`,
      );
      if (!previewRes.ok) {
        const msg =
          previewRes.body.message || `获取版本号排期预览失败（HTTP ${previewRes.status}）`;
        tasks[i] = { ...task, status: "failed", error_message: msg };
        return await savePlan(completedById.size > 0 ? "partial_failed" : "failed", msg);
      }
      const hasPreviewExpected = Object.prototype.hasOwnProperty.call(
        previewRes.body,
        "expected_release_id",
      );
      tasks[i] = {
        ...task,
        status: "waiting_confirm",
        payload: {
          ...task.payload,
          token: previewRes.body.token || "",
          ...(hasPreviewExpected
            ? {
                expected_release_id: normalizeExpectedReleaseId(
                  previewRes.body.expected_release_id,
                ),
              }
            : {}),
        },
        preview: {
          ...task.preview,
          summary: previewRes.body.summary || "",
          changes: previewRes.body.changes || [],
        },
        error_message: "",
      };
      ctx.recorder?.emit({
        agentId: `action:${task.id}`,
        parentAgentId: "action:task_plan",
        kind: "guardrail_event",
        title: `排期步骤 ${task.id} 自动拉取实时版本号预览并暂停待确认`,
        source: { file: "frontend/client/agent-action-executor.ts", fn: "executeTaskPlan" },
        data: {
          rule: "P-10_task_plan_schedule_preview_gate",
          taskId: task.id,
          requirementId,
          releaseDate,
          preview: tasks[i].preview,
        },
      });
      return await savePlan("pending", "");
    }

    // Gate A2-2: high-risk destructive step pauses before executing until user confirms that step explicitly
    if (
      !isRetryingPartial &&
      isDestructiveTaskNeedingConfirm(task) &&
      confirmedTaskId !== task.id
    ) {
      // 仅对无 compile 元信息的旧版归档卡片做兜底实时刷新（新版已由通用延迟编译阶段通过 propose_archive_release 完成）
      if (task.intent === "archive_release" && !compiledJustNow) {
        const releaseId = String(task.payload.release_id || "").trim();
        if (!releaseId) {
          const msg = "缺少待归档的版本 ID";
          tasks[i] = { ...task, status: "failed", error_message: msg };
          return await savePlan(completedById.size > 0 ? "partial_failed" : "failed", msg);
        }
        const previewRes = await apiJson<{
          message?: string;
          name?: string;
          requirement_count?: number;
          workspace_count?: number;
          requirements?: Array<{ key: string; title: string; workspace_slug?: string }>;
        }>(ctx.apiOrigin, `/api/releases/${encodeURIComponent(releaseId)}/archive-preview`);
        if (!previewRes.ok) {
          const msg = previewRes.body.message || `获取归档预览失败（HTTP ${previewRes.status}）`;
          tasks[i] = { ...task, status: "failed", error_message: msg };
          return await savePlan(completedById.size > 0 ? "partial_failed" : "failed", msg);
        }

        let planSummary = "重新归档已发布批次，保留既有版本号。";
        const isPublished = Boolean(task.preview?.published);
        if (!isPublished) {
          const planRes = await apiJson<{ message?: string; summary?: string }>(
            ctx.apiOrigin,
            `/api/releases/${encodeURIComponent(releaseId)}/plan-preview?operation=publish`,
          );
          if (!planRes.ok) {
            const msg = planRes.body.message || `当前版本暂不允许归档（HTTP ${planRes.status}）`;
            tasks[i] = { ...task, status: "failed", error_message: msg };
            return await savePlan(completedById.size > 0 ? "partial_failed" : "failed", msg);
          }
          planSummary = planRes.body.summary || "归档后版本将标记为已发布，版本号永久冻结。";
        }

        const resolvedName = String(
          previewRes.body.name || task.payload.release_name || task.preview.release_name || "",
        ).trim();
        task = {
          ...task,
          ...(resolvedName ? { title: `归档版本 ${resolvedName}` } : {}),
          payload: {
            ...task.payload,
            ...(resolvedName ? { release_name: resolvedName } : {}),
          },
          preview: {
            ...task.preview,
            deferred_preview: false,
            ...(resolvedName ? { release_name: resolvedName } : {}),
            plan_summary: planSummary,
            requirement_count: previewRes.body.requirement_count ?? 0,
            workspace_count: previewRes.body.workspace_count ?? 0,
            requirements: (previewRes.body.requirements ?? []).slice(0, 12),
          },
        };
      }

      tasks[i] = { ...task, status: "waiting_confirm", error_message: "" };
      ctx.recorder?.emit({
        agentId: `action:${task.id}`,
        parentAgentId: "action:task_plan",
        kind: "guardrail_event",
        title: `高危破坏性步骤 ${task.id} (${task.intent}) 触发 HITL 暂停确认门禁`,
        source: { file: "frontend/client/agent-action-executor.ts", fn: "executeTaskPlan" },
        data: {
          rule: "P-10_task_plan_destructive_confirm_gate",
          taskId: task.id,
          intent: task.intent,
          payload: task.payload,
          preview: task.preview,
        },
      });
      emitPlanCheckpoint({
        step: i + 1,
        nodeId: task.id,
        nodeLabel: task.title,
        nextNode: task.id,
        edgeKind: "interrupt",
        edgeLabel: "高危破坏性步骤 HITL 确认门禁",
        status: "interrupted",
      });
      return await savePlan("pending", "");
    }

    // Mark running and persist so frontend polling reflects live progress
    tasks[i] = { ...task, status: "running", error_message: "" };
    await savePlan("executing", "");
    const stepStarted = Date.now();
    ctx.recorder?.emit({
      agentId: `action:${task.id}`,
      parentAgentId: "action:task_plan",
      kind: "action_execution",
      title: `开始执行计划步骤 ${task.id} · ${task.title}`,
      source: { file: "frontend/client/agent-action-executor.ts", fn: "executeTaskPlan" },
      data: {
        phase: "step_start",
        taskId: task.id,
        intent: task.intent,
        isRetryingPartial,
        payload: task.payload,
        preview: task.preview,
      },
    });

    try {
      const outcome = await executeSingleAction(ctx, {
        intent: task.intent,
        title: task.title,
        payload: task.payload,
        preview: task.preview,
        previousResult: task.result,
        retryMaterialize: isRetryingPartial && task.intent === "create_workspace",
        retryClone: isRetryingPartial && task.intent === "create_repository",
        retryDeleteDefinition: isRetryingPartial && task.intent === "delete_workspace",
        retryApply: isRetryingPartial && task.intent === "update_workspace",
      });
      const stepDurationMs = Math.max(1, Date.now() - stepStarted);

      if (outcome.status === "pending") {
        tasks[i] = {
          ...task,
          ...(outcome.title ? { title: outcome.title } : {}),
          ...(outcome.payload ? { payload: outcome.payload } : {}),
          ...(outcome.preview ? { preview: outcome.preview } : {}),
          ...(outcome.result ? { result: outcome.result } : {}),
          status: "waiting_confirm",
          error_message: outcome.error_message,
        };
        ctx.recorder?.emit({
          agentId: `action:${task.id}`,
          parentAgentId: "action:task_plan",
          durationMs: stepDurationMs,
          kind: "guardrail_event",
          title: `步骤 ${task.id} 触发二次确认（本地脏改动或排期 409 刷新）`,
          source: { file: "frontend/client/agent-action-executor.ts", fn: "executeSingleAction" },
          data: {
            rule: "P-10_hitl_action_pause_or_dirty_check",
            taskId: task.id,
            intent: task.intent,
            outcome,
          },
        });
        return await savePlan("pending", outcome.error_message);
      }

      if (outcome.status === "partial_failed") {
        tasks[i] = {
          ...task,
          ...(outcome.title ? { title: outcome.title } : {}),
          ...(outcome.payload ? { payload: outcome.payload } : {}),
          ...(outcome.preview ? { preview: outcome.preview } : {}),
          ...(outcome.result ? { result: outcome.result } : {}),
          status: "partial_failed",
          error_message: outcome.error_message,
        };
        ctx.recorder?.emit({
          agentId: `action:${task.id}`,
          parentAgentId: "action:task_plan",
          durationMs: stepDurationMs,
          kind: "guardrail_event",
          title: `两阶段步骤 ${task.id} 进入 partial_failed（保留第一阶段产物待单点重试）`,
          source: { file: "frontend/client/agent-action-executor.ts", fn: "executeSingleAction" },
          data: {
            rule: "P-11_two_phase_partial_failed",
            taskId: task.id,
            intent: task.intent,
            outcome,
          },
        });
        return await savePlan("partial_failed", outcome.error_message);
      }

      if (outcome.status === "failed") {
        const message = outcome.error_message || "步骤执行失败";
        tasks[i] = {
          ...task,
          ...(outcome.title ? { title: outcome.title } : {}),
          ...(outcome.payload ? { payload: outcome.payload } : {}),
          ...(outcome.preview ? { preview: outcome.preview } : {}),
          ...(outcome.result ? { result: outcome.result } : {}),
          status: "failed",
          error_message: message,
        };
        ctx.recorder?.emit({
          agentId: `action:${task.id}`,
          parentAgentId: "action:task_plan",
          durationMs: stepDurationMs,
          kind: "action_execution",
          title: `计划步骤失败 · ${task.id} (${task.intent})`,
          source: { file: "frontend/client/agent-action-executor.ts", fn: "executeSingleAction" },
          data: { phase: "step_error", taskId: task.id, intent: task.intent, error: message },
        });
        return await savePlan(completedById.size > 0 ? "partial_failed" : "failed", message);
      }

      tasks[i] = {
        ...task,
        ...(outcome.title ? { title: outcome.title } : {}),
        ...(outcome.payload ? { payload: outcome.payload } : {}),
        ...(outcome.preview ? { preview: outcome.preview } : {}),
        result: outcome.result || {},
        status: "succeeded",
        error_message: "",
      };
      ctx.recorder?.emit({
        agentId: `action:${task.id}`,
        parentAgentId: "action:task_plan",
        durationMs: stepDurationMs,
        kind: "action_execution",
        title: `计划步骤完成 · ${task.id} (${task.intent})`,
        source: { file: "frontend/client/agent-action-executor.ts", fn: "executeSingleAction" },
        data: {
          phase: "step_done",
          taskId: task.id,
          intent: task.intent,
          status: "succeeded",
          result: tasks[i].result,
        },
      });
      completedById.set(task.id, tasks[i]);
      const nextTask = tasks[i + 1];
      emitPlanCheckpoint({
        step: i + 1,
        nodeId: task.id,
        nodeLabel: task.title,
        nextNode: nextTask ? nextTask.id : "__end__",
        edgeKind: nextTask ? "normal" : "end",
        status: nextTask ? "running" : "completed",
        durationMs: stepDurationMs,
      });
      await savePlan("executing", "");
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : "步骤执行失败";
      tasks[i] = { ...task, status: "failed", error_message: message };
      ctx.recorder?.emit({
        agentId: `action:${task.id}`,
        parentAgentId: "action:task_plan",
        durationMs: Math.max(1, Date.now() - stepStarted),
        kind: "action_execution",
        title: `计划步骤失败 · ${task.id} (${task.intent})`,
        source: { file: "frontend/client/agent-action-executor.ts", fn: "executeSingleAction" },
        data: { phase: "step_error", taskId: task.id, intent: task.intent, error: message },
      });
      return await savePlan(completedById.size > 0 ? "partial_failed" : "failed", message);
    }
  }

  return await savePlan("succeeded", "");
}

function clipHistoryField(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxChars - 12))}…[已截断]`;
}

function summarizeCardResultBrief(
  result: Record<string, unknown>,
  intent?: string,
  payload?: Record<string, unknown>,
): string {
  const parts: string[] = [];
  if (typeof result.key === "string" && result.key) parts.push(`key=${result.key}`);
  if (typeof result.slug === "string" && result.slug) parts.push(`slug=${result.slug}`);
  if (typeof result.name === "string" && result.name) parts.push(`name=${result.name}`);
  if (typeof result.alias === "string" && result.alias) parts.push(`alias=${result.alias}`);
  if (typeof result.id === "string" && result.id) parts.push(`id=${result.id}`);
  if (typeof result.path === "string" && result.path) parts.push(`path=${result.path}`);
  if (intent === "call_mcp_tool") {
    const serverName =
      typeof result.server_name === "string" && result.server_name
        ? result.server_name
        : typeof payload?.server_name === "string"
          ? payload.server_name
          : "";
    const toolName =
      typeof result.tool_name === "string" && result.tool_name
        ? result.tool_name
        : typeof payload?.tool_name === "string"
          ? payload.tool_name
          : "";
    if (serverName || toolName) parts.push(`mcp=${serverName}/${toolName}`);
    if (payload?.arguments && typeof payload.arguments === "object") {
      try {
        parts.push(`args=${clipHistoryField(JSON.stringify(payload.arguments), 400)}`);
      } catch {
        // ignore serialization error
      }
    }
    if (typeof result.text === "string" && result.text.trim()) {
      parts.push(`output=${clipHistoryField(result.text, 3000)}`);
    } else if (result.structured !== undefined) {
      try {
        parts.push(`output=${clipHistoryField(JSON.stringify(result.structured), 3000)}`);
      } catch {
        // ignore serialization error
      }
    }
  } else if (intent === "upsert_mcp_server") {
    const server = result.server as { id?: unknown } | undefined;
    if (server && typeof server.id === "string" && server.id) {
      parts.push(`server_id=${server.id}`);
    }
    if (typeof result.tool_count === "number") {
      parts.push(`tools=${result.tool_count}`);
    }
  } else if (intent === "system_upgrade") {
    if (typeof result.from_version === "string" && typeof result.to_version === "string") {
      parts.push(`version=v${result.from_version}->v${result.to_version}`);
    } else if (typeof result.target_tag === "string") {
      parts.push(`target=${result.target_tag}`);
    }
    if (Array.isArray(result.applied_migrations) && result.applied_migrations.length > 0) {
      parts.push(`migrations=${result.applied_migrations.join(",")}`);
    }
  } else if (intent === "configure_user") {
    if (typeof result.member === "string" && result.member) {
      parts.push(`member=${result.member}`);
    }
    if (typeof result.effective_api_origin === "string" && result.effective_api_origin) {
      parts.push(`origin=${result.effective_api_origin}`);
    }
  } else if (intent === "create_handoff") {
    if (typeof result.to_member === "string" && result.to_member) {
      parts.push(`to=${result.to_member}`);
    }
    if (typeof result.handoff_status === "string" && result.handoff_status) {
      parts.push(`status=${result.handoff_status}`);
    }
  } else if (intent === "send_team_reminder") {
    if (Array.isArray(result.mentioned_members) && result.mentioned_members.length) {
      parts.push(`at=${(result.mentioned_members as string[]).join(",")}`);
    }
    if (typeof result.state === "string" && result.state) {
      parts.push(`state=${result.state}`);
    }
  } else if (intent === "start_deploy_watch") {
    if (typeof result.repo_alias === "string" && result.repo_alias) {
      parts.push(`repo=${result.repo_alias}`);
    }
    if (typeof result.environment === "string" && result.environment) {
      parts.push(`env=${result.environment}`);
    }
  } else if (intent === "dispatch_workers") {
    if (typeof result.batch_id === "string" && result.batch_id) {
      parts.push(`batch_id=${result.batch_id}`);
    }
    if (typeof result.worker_count === "number") {
      parts.push(`workers=${result.worker_count}`);
    }
    if (typeof result.batch_status === "string" && result.batch_status) {
      parts.push(`batch_status=${result.batch_status}`);
    }
  } else if (intent === "schedule_requirement") {
    if (
      Array.isArray(result.completed_requirement_keys) &&
      result.completed_requirement_keys.length
    ) {
      parts.push(`done=${(result.completed_requirement_keys as string[]).join(",")}`);
    }
    if (
      Array.isArray(result.remaining_requirement_keys) &&
      result.remaining_requirement_keys.length
    ) {
      parts.push(`remaining=${(result.remaining_requirement_keys as string[]).join(",")}`);
    }
  } else if (intent === "system_control") {
    if (typeof result.operation === "string" && result.operation) {
      parts.push(`op=${result.operation}`);
    }
    if (typeof result.summary === "string" && result.summary) {
      parts.push(`summary=${clipHistoryField(result.summary, 240)}`);
    }
  }
  return parts.join(", ");
}

export function formatActionCardsForHistory(cards?: ActionCardDto[]): string {
  if (!Array.isArray(cards) || cards.length === 0) return "";
  const lines: string[] = [];
  for (const card of cards) {
    if (card.intent === "task_plan" && Array.isArray(card.payload?.tasks)) {
      const tasks = card.payload.tasks as TaskPlanItem[];
      const enabled = tasks.filter((t) => t.status !== "skipped");
      const done = enabled.filter((t) => t.status === "succeeded").length;
      lines.push(
        `- [task_plan:${card.id}] ${card.title} | 状态: ${card.status} (${done}/${enabled.length})${card.error_message ? ` | 错误: ${card.error_message}` : ""}`,
      );
      for (const task of tasks) {
        const brief = summarizeCardResultBrief(task.result || {}, task.intent, task.payload || {});
        lines.push(
          `  - ${task.id} [${task.intent}] ${task.title} | 状态: ${task.status}${brief ? ` (${brief})` : ""}${task.error_message ? ` | 错误: ${task.error_message}` : ""}`,
        );
      }
    } else {
      const brief = summarizeCardResultBrief(card.result || {}, card.intent, card.payload || {});
      lines.push(
        `- [${card.intent}] ${card.title} | 状态: ${card.status}${brief ? ` (${brief})` : ""}${card.error_message ? ` | 错误: ${card.error_message}` : ""}`,
      );
    }
  }
  return lines.join("\n");
}
