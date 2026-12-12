import path from "node:path";
import type { FastifyInstance } from "fastify";
import type { ChatActionIntent, FlightRecorder } from "./runtime/index.ts";
import type { ClientState } from "./state.ts";
import {
  deriveWorkspaceSlug,
  fetchAllApiPages,
  normalizeSubpathInput,
  validateRemoteUrl,
  type WorkspaceDto,
} from "./agent-tool-helpers.ts";

export type SingleActionIntent = Exclude<ChatActionIntent, "task_plan">;

export type TaskPlanItemStatus =
  "pending" | "waiting_confirm" | "running" | "succeeded" | "partial_failed" | "failed" | "skipped";

export type TaskPlanItem = {
  id: string;
  intent: SingleActionIntent;
  title: string;
  depends_on: string[];
  enabled?: boolean;
  requires_confirm?: boolean;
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
  load: () => ClientState;
  recorder?: FlightRecorder;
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
  status: "pending" | "succeeded" | "partial_failed" | "failed";
  title?: string;
  payload?: Record<string, unknown>;
  preview?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error_message: string;
};

const SINGLE_INTENTS = new Set<string>([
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
  "save_repo_summary",
  "save_push_plan",
  "open_workspace_tool",
  "archive_release",
  "send_notification",
  "manage_repository_group",
]);

export function isSingleActionIntent(value: string): value is SingleActionIntent {
  return SINGLE_INTENTS.has(value);
}

export async function apiJson<T>(
  apiOrigin: string,
  route: string,
  init?: RequestInit,
): Promise<{ status: number; ok: boolean; body: T }> {
  const response = await fetch(apiOrigin + route, {
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  });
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

function parseTaskRef(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith("$task:")) return null;
  const id = trimmed.slice(6).trim();
  return id || null;
}

function extractErrorMessage(body: string, fallback: string): string {
  try {
    const parsed = JSON.parse(body) as { message?: string };
    if (parsed.message) return parsed.message;
  } catch {
    // keep fallback
  }
  return fallback;
}

export async function executeSingleAction(
  ctx: ActionExecutionContext,
  input: SingleActionExecutionInput,
): Promise<SingleActionOutcome> {
  const { app, apiOrigin, load } = ctx;
  const { intent, title, payload, preview, previousResult } = input;

  if (intent === "create_requirement") {
    const key = String(payload.key || "").trim();
    const reqTitle = String(payload.title || "").trim();
    if (!reqTitle) throw new Error("需求标题不能为空");
    const contentMd = String(payload.content_md || "");
    const acceptanceItems = Array.isArray(payload.acceptance_items)
      ? payload.acceptance_items.map((item) => String(item).trim()).filter(Boolean)
      : [];

    const createdRes = await apiJson<{
      id: string;
      key: string;
      title: string;
      message?: string;
    }>(apiOrigin, "/api/requirements", {
      method: "POST",
      body: JSON.stringify({ key, title: reqTitle, content_md: contentMd }),
    });
    if (!createdRes.ok) {
      throw new Error(createdRes.body.message || `创建需求失败（HTTP ${createdRes.status}）`);
    }
    const created = createdRes.body;
    for (const item of acceptanceItems) {
      await apiJson(apiOrigin, `/api/requirements/${created.id}/acceptance-items`, {
        method: "POST",
        body: JSON.stringify({ content: item }),
      });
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
      },
      error_message: "",
    };
  }

  if (intent === "create_workspace") {
    const kind = payload.kind === "virtual" ? "virtual" : "local";
    let workspaceId =
      input.retryMaterialize && typeof previousResult?.id === "string" ? previousResult.id : "";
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
            subpath: String(repo.subpath || "").trim(),
          }))
        : [];
      const createdRes = await apiJson<{ id: string; slug: string; message?: string }>(
        apiOrigin,
        "/api/workspaces",
        {
          method: "POST",
          body: JSON.stringify({
            slug,
            description: String(payload.description || ""),
            kind,
            ...(payload.requirement_id ? { requirement_id: payload.requirement_id } : {}),
            repositories,
          }),
        },
      );
      if (!createdRes.ok) {
        throw new Error(
          createdRes.body.message || `创建 Workspace 失败（HTTP ${createdRes.status}）`,
        );
      }
      workspaceId = createdRes.body.id;
      slug = createdRes.body.slug || slug;
    }

    if (kind === "local") {
      const mat = await app.inject({
        method: "POST",
        url: `/local/workspaces/${encodeURIComponent(workspaceId)}/materialize`,
      });
      if (mat.statusCode >= 400) {
        const reason = extractErrorMessage(mat.body, `本机挂载失败（HTTP ${mat.statusCode}）`);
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
          error_message: reason,
        };
      }
      let localPath = "";
      try {
        const parsed = JSON.parse(mat.body) as { path?: string };
        localPath = parsed.path || "";
      } catch {
        // ignore
      }
      return {
        status: "succeeded",
        title: `生成本地 Workspace：${slug}`,
        result: {
          id: workspaceId,
          slug,
          kind,
          materialized: true,
          path: localPath,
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
  }

  if (intent === "schedule_requirement") {
    const requirementId = String(payload.requirement_id || "").trim();
    const releaseDate = String(payload.release_date || "").trim();
    const token = String(payload.token || "").trim();
    if (!requirementId) throw new Error("缺少待排期的需求 ID");
    const scheduledRes = await apiJson<{ id: string; name: string; message?: string }>(
      apiOrigin,
      `/api/requirements/${encodeURIComponent(requirementId)}/schedule`,
      {
        method: "POST",
        body: JSON.stringify({ release_date: releaseDate, token }),
      },
    );
    if (scheduledRes.status === 409) {
      const fresh = await apiJson<{
        summary?: string;
        token?: string;
        changes?: unknown[];
      }>(
        apiOrigin,
        `/api/requirements/${encodeURIComponent(requirementId)}/schedule-preview?release_date=${encodeURIComponent(releaseDate)}`,
      );
      if (fresh.ok) {
        return {
          status: "pending",
          payload: { ...payload, token: fresh.body.token || "" },
          preview: {
            ...preview,
            summary: fresh.body.summary || "",
            changes: fresh.body.changes || [],
          },
          error_message: "版本排期刚刚发生变化，已刷新最新版本号预览，请再次确认执行。",
        };
      }
    }
    if (!scheduledRes.ok) {
      throw new Error(scheduledRes.body.message || `安排排期失败（HTTP ${scheduledRes.status}）`);
    }
    return {
      status: "succeeded",
      result: {
        id: scheduledRes.body.id,
        name: scheduledRes.body.name,
        release_date: releaseDate,
        href: `/versions/${scheduledRes.body.id}`,
        label: `查看版本 ${scheduledRes.body.name}`,
      },
      error_message: "",
    };
  }

  if (intent === "create_repository") {
    const cloneAfter = Boolean(payload.clone_after_create);
    let repositoryId =
      input.retryClone && typeof previousResult?.id === "string" ? previousResult.id : "";
    let alias = String(payload.alias || previousResult?.alias || "").trim();
    const compareBranch =
      String(payload.commit_compare_branch || "production").trim() || "production";
    const subpath = String(payload.subpath || "").trim();

    if (!repositoryId) {
      const remoteUrl = validateRemoteUrl(String(payload.remote_url || ""));
      const createdRes = await apiJson<{ id: string; alias: string; message?: string }>(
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
      );
      if (!createdRes.ok) {
        throw new Error(createdRes.body.message || `登记仓库失败（HTTP ${createdRes.status}）`);
      }
      repositoryId = createdRes.body.id;
      alias = createdRes.body.alias || alias;
    }

    if (cloneAfter) {
      const cloned = await app.inject({
        method: "POST",
        url: `/local/repositories/${encodeURIComponent(repositoryId)}/clone`,
      });
      if (cloned.statusCode >= 400) {
        const reason = extractErrorMessage(
          cloned.body,
          `本机克隆失败（HTTP ${cloned.statusCode}）`,
        );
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
          error_message: reason,
        };
      }
      let localPath = "";
      try {
        const parsed = JSON.parse(cloned.body) as { path?: string };
        localPath = parsed.path || "";
      } catch {
        // ignore
      }
      return {
        status: "succeeded",
        result: {
          id: repositoryId,
          alias,
          commit_compare_branch: compareBranch,
          subpath,
          cloned: true,
          path: localPath,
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
  }

  if (intent === "delete_requirement") {
    const requirementId = String(payload.requirement_id || "").trim();
    const key = String(payload.requirement_key || preview.requirement_key || "").trim();
    const reqTitle = String(payload.requirement_title || preview.requirement_title || "").trim();
    const mode = payload.mode === "permanent" ? "permanent" : "cancel";
    if (!requirementId) throw new Error("缺少待操作的需求 ID");

    if (mode === "permanent") {
      const delRes = await apiJson<{ message?: string }>(
        apiOrigin,
        `/api/requirements/${encodeURIComponent(requirementId)}`,
        { method: "DELETE" },
      );
      if (!delRes.ok) {
        throw new Error(delRes.body.message || `彻底删除需求失败（HTTP ${delRes.status}）`);
      }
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

    const cancelRes = await apiJson<{
      id: string;
      key: string;
      title: string;
      message?: string;
    }>(apiOrigin, `/api/requirements/${encodeURIComponent(requirementId)}/cancel`, {
      method: "POST",
    });
    if (!cancelRes.ok) {
      throw new Error(cancelRes.body.message || `取消需求失败（HTTP ${cancelRes.status}）`);
    }
    const resolvedKey = cancelRes.body.key || key;
    return {
      status: "succeeded",
      title: resolvedKey ? `取消需求 ${resolvedKey}` : title,
      result: {
        id: requirementId,
        key: resolvedKey,
        title: cancelRes.body.title || reqTitle,
        mode: "cancel",
        href: "/versions/archives",
        label: "前往归档中心",
      },
      error_message: "",
    };
  }

  if (intent === "delete_workspace") {
    const workspaceId = String(payload.workspace_id || "").trim();
    const slug = String(payload.slug || preview.slug || "").trim();
    if (!workspaceId) throw new Error("缺少待操作的 Workspace ID");

    const state = load();
    const mount = state.mounts[workspaceId];
    const mountedHere = Boolean(mount);
    const alreadyRemovedLocal =
      Boolean(input.retryDeleteDefinition) && previousResult?.local_removed === true;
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
      const rem = await app.inject({
        method: "POST",
        url: `/local/workspaces/${encodeURIComponent(workspaceId)}/remove`,
        payload: { discardChanges },
      });
      if (rem.statusCode >= 400) {
        throw new Error(
          extractErrorMessage(rem.body, `移除本机副本失败（HTTP ${rem.statusCode}）`),
        );
      }
      let parsed: { removed?: boolean; requiresConfirmation?: boolean; warnings?: string[] } = {};
      try {
        parsed = JSON.parse(rem.body) as typeof parsed;
      } catch {
        // ignore
      }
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
            "检测到本地存在未提交修改、未推送提交、stash 或额外文件，请核对下方风险并勾选确认后再继续删除。",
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
        preview: {
          ...preview,
          requires_confirmation: false,
          warnings: [],
        },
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
      preview: {
        ...preview,
        requires_confirmation: false,
        warnings: [],
      },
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
  }

  if (intent === "update_requirement") {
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

    const patchBody: Record<string, unknown> = {
      title: reqTitle,
      content_md: contentMd,
    };
    if (nextKey && nextKey !== originalKey && preview.key_editable !== false) {
      patchBody.key = nextKey;
    }
    const updatedRes = await apiJson<{
      id: string;
      key: string;
      title: string;
      message?: string;
    }>(apiOrigin, `/api/requirements/${encodeURIComponent(requirementId)}`, {
      method: "PATCH",
      body: JSON.stringify(patchBody),
    });
    if (!updatedRes.ok) {
      throw new Error(updatedRes.body.message || `更新需求失败（HTTP ${updatedRes.status}）`);
    }
    for (const item of addAcceptanceItems) {
      const itemRes = await apiJson<{ message?: string }>(
        apiOrigin,
        `/api/requirements/${encodeURIComponent(requirementId)}/acceptance-items`,
        {
          method: "POST",
          body: JSON.stringify({ content: item }),
        },
      );
      if (!itemRes.ok) {
        throw new Error(itemRes.body.message || `追加验收项失败（HTTP ${itemRes.status}）`);
      }
    }
    const resolvedKey = updatedRes.body.key || nextKey || originalKey;
    return {
      status: "succeeded",
      result: {
        id: requirementId,
        key: resolvedKey,
        title: updatedRes.body.title || reqTitle,
        href: `/requirements/${requirementId}`,
        label: `查看需求 ${resolvedKey}`.trim(),
      },
      error_message: "",
    };
  }

  if (intent === "update_workspace") {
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

    const alreadyUpdatedDef =
      Boolean(input.retryApply) && previousResult?.definition_updated === true;
    if (!alreadyUpdatedDef) {
      const patchRes = await apiJson<{ id: string; slug: string; message?: string }>(
        apiOrigin,
        `/api/workspaces/${encodeURIComponent(workspaceId)}`,
        {
          method: "PATCH",
          body: JSON.stringify({
            slug,
            description,
            ...(payload.requirement_id ? { requirement_id: payload.requirement_id } : {}),
            repositories: repositories.map(({ branch_action: _ignore, ...rest }) => rest),
          }),
        },
      );
      if (!patchRes.ok) {
        throw new Error(
          patchRes.body.message || `更新 Workspace 定义失败（HTTP ${patchRes.status}）`,
        );
      }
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
        const reason = extractErrorMessage(
          applyRes.body,
          `本机同步 Workspace 失败（HTTP ${applyRes.statusCode}）`,
        );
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
          error_message: reason,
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
  }

  if (intent === "update_release") {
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
      const reqRes = await apiJson<{ message?: string }>(
        apiOrigin,
        `/api/releases/${encodeURIComponent(releaseId)}/requirements`,
        {
          method: "PUT",
          body: JSON.stringify({ requirement_ids: requirementIds }),
        },
      );
      if (!reqRes.ok) {
        throw new Error(reqRes.body.message || `更新版本关联需求失败（HTTP ${reqRes.status}）`);
      }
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

    const dateChanged = nextDate !== originalDate;
    const patchBody: Record<string, unknown> = { notes_md: notesMd };
    if (dateChanged) {
      patchBody.release_date = nextDate;
      if (token) patchBody.token = token;
    }
    const patchRes = await apiJson<{
      id: string;
      name: string;
      release_date?: string | null;
      message?: string;
    }>(apiOrigin, `/api/releases/${encodeURIComponent(releaseId)}`, {
      method: "PATCH",
      body: JSON.stringify(patchBody),
    });
    if (patchRes.status === 409) {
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
      if (fresh.ok) {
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
  }

  if (intent === "update_repository") {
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
    const updatedRes = await apiJson<{ id: string; alias: string; message?: string }>(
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
    );
    if (!updatedRes.ok) {
      throw new Error(updatedRes.body.message || `更新仓库失败（HTTP ${updatedRes.status}）`);
    }
    const resolvedAlias = updatedRes.body.alias || alias;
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
  }

  if (intent === "save_repo_summary") {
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
    const headSha = String(payload.head_sha || "").trim();
    const saved = await apiJson<{ message?: string }>(
      apiOrigin,
      `/api/repositories/${encodeURIComponent(repositoryId)}`,
      {
        method: "PATCH",
        body: JSON.stringify({
          ai_summary_json: JSON.stringify(merged),
          ai_summary_head: headSha,
          ai_summary_error: "",
        }),
      },
    );
    if (!saved.ok) {
      throw new Error(saved.body.message || `保存仓库摘要失败（HTTP ${saved.status}）`);
    }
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
  }

  if (intent === "save_push_plan") {
    const releaseId = String(payload.release_id || "").trim();
    const versionName = String(payload.version_name || preview.version_name || "").trim();
    if (!releaseId) throw new Error("缺少目标版本 ID");
    const saved = await apiJson<{ message?: string }>(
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
    );
    if (!saved.ok) {
      throw new Error(saved.body.message || `保存推送计划失败（HTTP ${saved.status}）`);
    }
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
  }

  if (intent === "open_workspace_tool") {
    const workspaceId = String(payload.workspace_id || "").trim();
    const workspaceSlug = String(payload.workspace_slug || preview.workspace_slug || "").trim();
    const ide = String(payload.ide || "cursor-agent").trim();
    const repositoryId = String(payload.repository_id || "").trim();
    if (!workspaceId) throw new Error("缺少目标 Workspace ID");
    const launched = await app.inject({
      method: "POST",
      url: "/local/tools/launch",
      payload: {
        workspaceId,
        ide,
        ...(repositoryId ? { repositoryId } : {}),
      },
    });
    if (launched.statusCode >= 400) {
      throw new Error(
        extractErrorMessage(launched.body, `打开工具失败（HTTP ${launched.statusCode}）`),
      );
    }
    return {
      status: "succeeded",
      result: {
        workspace_id: workspaceId,
        ide,
        href: `/workspaces/${workspaceId}`,
        label: `查看 Workspace ${workspaceSlug || ""}`.trim(),
      },
      error_message: "",
    };
  }

  if (intent === "archive_release") {
    const releaseId = String(payload.release_id || "").trim();
    const releaseName = String(payload.release_name || preview.release_name || "").trim();
    if (!releaseId) throw new Error("缺少目标版本 ID");
    const archived = await apiJson<{ id?: string; name?: string; message?: string }>(
      apiOrigin,
      `/api/releases/${encodeURIComponent(releaseId)}/archive`,
      { method: "POST" },
    );
    if (!archived.ok) {
      throw new Error(archived.body.message || `归档版本失败（HTTP ${archived.status}）`);
    }
    return {
      status: "succeeded",
      result: {
        id: releaseId,
        name: archived.body.name || releaseName,
        href: `/versions/${releaseId}`,
        label: `查看已归档版本 ${archived.body.name || releaseName}`.trim(),
      },
      error_message: "",
    };
  }

  if (intent === "send_notification") {
    const kind = payload.kind === "push_plan" ? "push_plan" : "review";
    const releaseId = String(payload.release_id || "").trim();
    const releaseName = String(payload.release_name || preview.release_name || "").trim();
    const token = String(payload.token || "").trim();
    const confirmRepeat = Boolean(payload.confirm_repeat);
    const confirmStale = Boolean(payload.confirm_stale);
    if (!releaseId) throw new Error("缺少目标版本 ID");

    if (kind === "review") {
      const sent = await app.inject({
        method: "POST",
        url: `/local/releases/${encodeURIComponent(releaseId)}/review/notify`,
        payload: {
          token,
          confirm_repeat: confirmRepeat,
          confirm_stale: confirmStale,
        },
      });
      if (sent.statusCode >= 400) {
        throw new Error(
          extractErrorMessage(sent.body, `发送审查通知失败（HTTP ${sent.statusCode}）`),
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
    }

    const sent = await apiJson<{ message?: string }>(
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
    );
    if (!sent.ok) {
      throw new Error(sent.body.message || `发送推送计划通知失败（HTTP ${sent.status}）`);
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
  }

  if (intent === "manage_repository_group") {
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
      const created = await apiJson<{ id?: string; name?: string; message?: string }>(
        apiOrigin,
        "/api/repository-groups",
        {
          method: "POST",
          body: JSON.stringify({ name, description, members }),
        },
      );
      if (!created.ok) {
        throw new Error(created.body.message || `创建仓库分组失败（HTTP ${created.status}）`);
      }
      return {
        status: "succeeded",
        result: {
          id: created.body.id || "",
          name: created.body.name || name,
          href: "/repositories",
          label: "前往仓库管理",
        },
        error_message: "",
      };
    }

    if (!groupId) throw new Error("缺少目标仓库分组 ID");
    if (action === "delete") {
      const deleted = await apiJson<{ message?: string }>(
        apiOrigin,
        `/api/repository-groups/${encodeURIComponent(groupId)}`,
        { method: "DELETE" },
      );
      if (!deleted.ok) {
        throw new Error(deleted.body.message || `删除仓库分组失败（HTTP ${deleted.status}）`);
      }
      return {
        status: "succeeded",
        result: {
          id: groupId,
          deleted: true,
          href: "/repositories",
          label: "前往仓库管理",
        },
        error_message: "",
      };
    }

    const updated = await apiJson<{ id?: string; name?: string; message?: string }>(
      apiOrigin,
      `/api/repository-groups/${encodeURIComponent(groupId)}`,
      {
        method: "PATCH",
        body: JSON.stringify({ name, description, members }),
      },
    );
    if (!updated.ok) {
      throw new Error(updated.body.message || `更新仓库分组失败（HTTP ${updated.status}）`);
    }
    return {
      status: "succeeded",
      result: {
        id: updated.body.id || groupId,
        name: updated.body.name || name,
        href: "/repositories",
        label: "前往仓库管理",
      },
      error_message: "",
    };
  }

  throw new Error(`不支持的意图动作：${String(intent)}`);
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
      if (!dep || typeof dep.result?.id !== "string") return entry;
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
      if (releaseDate) {
        title = `排期 ${reqKey} → ${releaseDate}`;
      }
    }
  }

  return {
    ...task,
    title,
    payload,
    preview,
  };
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
    return {
      ...task,
      enabled,
      payload: mergedPayload,
      preview: mergedPreview,
    };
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
    return await persistCard({
      status: "failed",
      error_message: "任务计划为空，无可执行的步骤",
    });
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

  await savePlan("executing", "");

  const completedById = new Map<string, TaskPlanItem>();
  for (const task of tasks) {
    if (task.status === "succeeded") completedById.set(task.id, task);
  }

  for (let i = 0; i < tasks.length; i += 1) {
    let task = tasks[i];
    if (task.status === "succeeded" || task.status === "skipped") {
      continue;
    }

    // Check upstream dependencies
    const deps = Array.isArray(task.depends_on) ? task.depends_on : [];
    const skippedDep = deps.find(
      (depId) => tasks.find((t) => t.id === depId)?.status === "skipped",
    );
    if (skippedDep) {
      tasks[i] = {
        ...task,
        status: "skipped",
        error_message: "因前置步骤已跳过，本步骤未执行",
      };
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

    // Resolve upstream $task:<id> bindings (only if not retrying a partial_failed task that already created its entity)
    const isRetryingPartial = task.status === "partial_failed";
    if (!isRetryingPartial) {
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

    // Gate A2-1: schedule_requirement with empty token (deferred until upstream requirement was created) -> fetch live preview & pause
    if (task.intent === "schedule_requirement" && !String(task.payload.token || "").trim()) {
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
      tasks[i] = {
        ...task,
        status: "waiting_confirm",
        payload: { ...task.payload, token: previewRes.body.token || "" },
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
        source: {
          file: "frontend/client/agent-action-executor.ts",
          fn: "executeTaskPlan",
        },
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
      tasks[i] = {
        ...task,
        status: "waiting_confirm",
        error_message: "",
      };
      ctx.recorder?.emit({
        agentId: `action:${task.id}`,
        parentAgentId: "action:task_plan",
        kind: "guardrail_event",
        title: `高危破坏性步骤 ${task.id} (${task.intent}) 触发 HITL 暂停确认门禁`,
        source: {
          file: "frontend/client/agent-action-executor.ts",
          fn: "executeTaskPlan",
        },
        data: {
          rule: "P-10_task_plan_destructive_confirm_gate",
          taskId: task.id,
          intent: task.intent,
          payload: task.payload,
          preview: task.preview,
        },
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
      source: {
        file: "frontend/client/agent-action-executor.ts",
        fn: "executeTaskPlan",
      },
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
        // Needs user confirmation (e.g. dirty local workspace warning or 409 refreshed preview)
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
          source: {
            file: "frontend/client/agent-action-executor.ts",
            fn: "executeSingleAction",
          },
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
          source: {
            file: "frontend/client/agent-action-executor.ts",
            fn: "executeSingleAction",
          },
          data: {
            rule: "P-11_two_phase_partial_failed",
            taskId: task.id,
            intent: task.intent,
            outcome,
          },
        });
        return await savePlan("partial_failed", outcome.error_message);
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
        source: {
          file: "frontend/client/agent-action-executor.ts",
          fn: "executeSingleAction",
        },
        data: {
          phase: "step_done",
          taskId: task.id,
          intent: task.intent,
          status: "succeeded",
          result: tasks[i].result,
        },
      });
      completedById.set(task.id, tasks[i]);
      await savePlan("executing", "");
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : "步骤执行失败";
      tasks[i] = {
        ...task,
        status: "failed",
        error_message: message,
      };
      ctx.recorder?.emit({
        agentId: `action:${task.id}`,
        parentAgentId: "action:task_plan",
        durationMs: Math.max(1, Date.now() - stepStarted),
        kind: "action_execution",
        title: `计划步骤失败 · ${task.id} (${task.intent})`,
        source: {
          file: "frontend/client/agent-action-executor.ts",
          fn: "executeSingleAction",
        },
        data: {
          phase: "step_error",
          taskId: task.id,
          intent: task.intent,
          error: message,
        },
      });
      return await savePlan(completedById.size > 0 ? "partial_failed" : "failed", message);
    }
  }

  return await savePlan("succeeded", "");
}

function summarizeCardResultBrief(result: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof result.key === "string" && result.key) parts.push(`key=${result.key}`);
  if (typeof result.slug === "string" && result.slug) parts.push(`slug=${result.slug}`);
  if (typeof result.name === "string" && result.name) parts.push(`name=${result.name}`);
  if (typeof result.alias === "string" && result.alias) parts.push(`alias=${result.alias}`);
  if (typeof result.id === "string" && result.id) parts.push(`id=${result.id}`);
  if (typeof result.path === "string" && result.path) parts.push(`path=${result.path}`);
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
        `- [task_plan] ${card.title} | 状态: ${card.status} (${done}/${enabled.length})${card.error_message ? ` | 错误: ${card.error_message}` : ""}`,
      );
      for (const task of tasks) {
        const brief = summarizeCardResultBrief(task.result || {});
        lines.push(
          `  - ${task.id} [${task.intent}] ${task.title} | 状态: ${task.status}${brief ? ` (${brief})` : ""}${task.error_message ? ` | 错误: ${task.error_message}` : ""}`,
        );
      }
    } else {
      const brief = summarizeCardResultBrief(card.result || {});
      lines.push(
        `- [${card.intent}] ${card.title} | 状态: ${card.status}${brief ? ` (${brief})` : ""}${card.error_message ? ` | 错误: ${card.error_message}` : ""}`,
      );
    }
  }
  return lines.join("\n");
}
