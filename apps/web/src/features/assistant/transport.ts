import type { LocalOperationIntent, WorkspaceMount } from "@code-workspace/contracts";
import { sharedReviewRecord } from "@code-workspace/core";
import { centralApi } from "../../shared/api/client.ts";
import { uuid } from "../../shared/lib/uuid.ts";
import { adoptCacheKey, missingMounts, type AdoptItem } from "./adopt-policy.ts";
import { pruneUnchangedBranches } from "./branch-activity.ts";
import {
  assistantAccount,
  assistantAuthenticated,
  assistantBrowser,
  assistantSnapshot,
  ensureLocalCapability,
  localApi,
} from "./controller.ts";

/**
 * Adoption scans the local workbench root, so keep it off the hot path: one in-flight request
 * at a time, and no retry for the same missing set within a minute.
 */
let adopting: Promise<unknown> | undefined;
function adoptAllowed(items: AdoptItem[]) {
  if (adopting) return false;
  const key = adoptCacheKey(assistantBrowser().deviceId || "", "", items);
  const saved = JSON.parse(sessionStorage.getItem("cwm.adopt.attempt") || "null") as {
    key: string;
    at: number;
  } | null;
  if (saved?.key === key && Date.now() - saved.at < 60_000) return false;
  sessionStorage.setItem("cwm.adopt.attempt", JSON.stringify({ key, at: Date.now() }));
  return true;
}

export async function materialize(workspaceId: string, operationId: string = uuid()) {
  await ensureLocalCapability();
  const intent = await centralApi<LocalOperationIntent>(
    `/workspaces/${workspaceId}/materialization-intents`,
    {
      method: "POST",
      body: JSON.stringify({ ...assistantBrowser(), requestId: operationId }),
    },
  );
  return assistantAuthenticated<{ jobId: string }>("/jobs", {
    method: "POST",
    body: JSON.stringify(intent),
  });
}

/**
 * A version lists every repository its requirements touch, including ones that only supplied
 * context. The shared pruning helper drops the branches that never moved past their comparison
 * branch, so the counters and the review describe work to ship.
 */
async function keepChangedBranches(payload: unknown) {
  const version = payload as {
    repositories?: Array<{
      id: string;
      commitCompareBranch?: string;
      branches?: string[];
    }>;
  };
  const repositories = version?.repositories;
  if (!Array.isArray(repositories) || !repositories.length) return payload;
  const pruned = await pruneUnchangedBranches(
    repositories.map((repo) => ({
      repositoryId: repo.id,
      branches: repo.branches || [],
      commitCompareBranch: repo.commitCompareBranch,
      repo,
    })),
  );
  // Identity is preserved when the assistant could not answer, which leaves the payload as is.
  if (
    pruned.length === repositories.length &&
    pruned.every((entry, i) => entry.repo === repositories[i])
  )
    return payload;
  return {
    ...version,
    repositories: pruned.map((entry) => ({ ...entry.repo, branches: entry.branches })),
  };
}

export async function assistantTransport(url: string, init?: RequestInit): Promise<unknown> {
  const method = init?.method || "GET";
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
  if (method === "POST" && /^\/versions\/[^/]+\/local-reports$/.test(url))
    return centralApi(url, { ...init, body: JSON.stringify(sharedReviewRecord(body)) });
  const audit = url.match(/^\/versions\/([^/]+)\/audits$/);
  const auditKey = (id: string) => "cwm.audit." + assistantAccount() + "." + id;
  if (audit && method === "POST") {
    await ensureLocalCapability();
    const input = await centralApi<Record<string, unknown>>(`/versions/${audit[1]}/audit-input`);
    const result = await assistantAuthenticated<{ jobId: string }>("/reviews", {
      method: "POST",
      body: JSON.stringify({ ...body, ...input, id: uuid() }),
    });
    localStorage.setItem(
      auditKey(audit[1]),
      JSON.stringify({ ...assistantBrowser(), jobId: result.jobId }),
    );
    return result;
  }
  const auditProgress = url.match(/^\/versions\/([^/]+)\/audit-progress$/);
  if (auditProgress) {
    const saved = JSON.parse(localStorage.getItem(auditKey(auditProgress[1])) || "null");
    if (
      saved &&
      assistantSnapshot().status === "connected" &&
      saved.deviceId === assistantBrowser().deviceId
    ) {
      const job = await assistantAuthenticated<any>("/jobs/" + saved.jobId.replace("local:", ""));
      return {
        jobId: saved.jobId,
        runId: job.id,
        state: job.state === "queued" ? "pending" : job.state,
        logs: job.logs,
        error: job.error,
        result: job.result?.result,
        // Mirrors the center: the latest total, because unchanged repositories leave the run.
        total: Number(
          [...(job.logs as string[])]
            .reverse()
            .find((line) => line.startsWith("审查仓库总数："))
            ?.split("：")[1] || 0,
        ),
        fetched: job.logs.filter((line: string) => line.startsWith("仓库快照已获取：")).length,
        reviewing: job.logs.some((line: string) => line.startsWith("开始完整性检查：")),
        workspaceFile: job.result?.workspaceFile,
        delivery: null,
        localResult: job.result,
      };
    }
  }
  const edit = url.match(/^\/workspaces\/([^/]+)\/repositories$/);
  if (edit && method === "PUT") {
    const key = "cwm.pending-edit." + assistantAccount();
    const previous = JSON.parse(sessionStorage.getItem(key) || "null");
    const input = JSON.stringify({ url, body });
    const pending =
      previous?.input === input
        ? previous
        : {
            input,
            workspaceId: edit[1],
            requestId: uuid(),
            operationId: uuid(),
            result: null,
          };
    sessionStorage.setItem(key, JSON.stringify(pending));
    if (!pending.result) {
      pending.result = await centralApi<{ jobId: string }>(url, {
        ...init,
        headers: { ...init?.headers, "Idempotency-Key": pending.requestId },
      });
      sessionStorage.setItem(key, JSON.stringify(pending));
    }
    await ensureLocalCapability();
    const mounts = await assistantAuthenticated<WorkspaceMount[]>("/workspaces");
    const result = mounts.some((mount) => mount.workspaceId === edit[1])
      ? await materialize(edit[1], pending.operationId)
      : pending.result;
    sessionStorage.removeItem(key);
    return result;
  }

  const remove = url.match(/^\/workspaces\/([^/]+)$/);
  if (remove && method === "DELETE" && body.localOnly) {
    // A destructive confirmation cannot be replayed automatically after reconnecting.
    if (assistantSnapshot().status !== "connected") {
      await ensureLocalCapability();
      throw new Error("已连接，请再次确认移除当前电脑的副本");
    }
    return assistantAuthenticated(url, init);
  }
  if (
    method === "POST" &&
    (url === "/workspaces" || /^\/requirements\/[^/]+\/workspace$/.test(url))
  ) {
    const key = "cwm.pending-create." + window.location.origin + "." + assistantAccount();
    const old = JSON.parse(sessionStorage.getItem(key) || "null") as {
      input: string;
      workspaceId?: string;
      requestId: string;
      operationId: string;
    } | null;
    const input = JSON.stringify({ url, body });
    const pending =
      old?.input === input
        ? old
        : {
            input,
            requestId: uuid(),
            operationId: uuid(),
            workspaceId: body.sourceWorkspaceId as string | undefined,
          };
    sessionStorage.setItem(key, JSON.stringify(pending));
    if (!pending.workspaceId) {
      const result = await centralApi<{ workspaceId: string }>(url, {
        ...init,
        headers: { ...init?.headers, "Idempotency-Key": pending.requestId },
      });
      pending.workspaceId = result.workspaceId;
      sessionStorage.setItem(key, JSON.stringify(pending));
    }
    const result = await materialize(pending.workspaceId, pending.operationId);
    sessionStorage.removeItem(key);
    return result;
  }
  if (url.startsWith("/jobs/local:")) return localApi(url.replace("/jobs/local:", "/jobs/"), init);
  if (url === "/launches") return localApi("/tools/launch", init);
  if (url === "/dialogs/select-directory") {
    if (assistantSnapshot().status !== "connected") await ensureLocalCapability();
    return assistantAuthenticated("/directories/select", init);
  }
  if (url === "/settings/tools/detect") return localApi("/tools/detect", init);
  if (url.startsWith("/ai/")) return localApi(url, init);
  if (/^\/reviews\/[^/]+\/ai-trace$/.test(url)) return localApi(url, init);
  if (/^\/workspaces\/[^/]+\/agent-sessions(?:\/open)?$/.test(url)) return localApi(url, init);
  if (/^\/workspaces\/[^/]+\/repositories\/\d+\/merge$/.test(url) && method === "POST")
    return localApi(url, init);
  const commits = url.match(/^\/workspaces\/([^/]+)\/repositories\/(\d+)\/commits/);
  if (commits) {
    const workspace = await centralApi<{
      repositories: Array<{ commitCompareBranch?: string; branch?: string; remoteUrl?: string }>;
    }>("/workspaces/" + commits[1]);
    const repo = workspace.repositories[Number(commits[2])];
    const extra = new URLSearchParams();
    extra.set("compareBranch", repo?.commitCompareBranch || "production");
    if (repo?.branch) extra.set("branch", repo.branch);
    if (repo?.remoteUrl) extra.set("remoteUrl", repo.remoteUrl);
    return localApi(url + (url.includes("?") ? "&" : "?") + extra.toString(), init);
  }
  if (
    (url === "/repositories" && method === "POST") ||
    (/^\/repositories\/[^/]+$/.test(url) && method === "PATCH")
  ) {
    let remoteUrl = body.remoteUrl;
    if (body.path) {
      const inspected = await localApi<{ remoteUrl: string }>("/repositories/inspect", {
        method: "POST",
        body: JSON.stringify({ path: body.path }),
      });
      remoteUrl ||= inspected.remoteUrl;
    }
    const result = await centralApi<{ id: string }>(url, {
      ...init,
      body: JSON.stringify({ ...body, path: "", remoteUrl }),
    });
    if (body.path)
      await localApi("/repositories", {
        method: "POST",
        body: JSON.stringify({ repositoryId: result.id, path: body.path }),
      });
    return { ...result, path: body.path || "" };
  }
  if (url === "/settings") {
    const shared = await centralApi<Record<string, unknown>>(url);
    const local =
      method !== "GET"
        ? await localApi<Record<string, unknown>>("/settings", init)
        : assistantSnapshot().status === "connected"
          ? await assistantAuthenticated<Record<string, unknown>>("/settings")
          : {};
    const cap = assistantSnapshot().capabilities;
    return {
      ...shared,
      parentFolder: cap?.root || "",
      activeParent: cap?.root || "",
      tools: cap?.tools || {},
      hostPlatform: cap?.device.platform,
      paths: { database: "", reports: "", backups: "", workspaces: cap?.root || "" },
      ...local,
    };
  }
  const result = await centralApi<unknown>(url, init);
  if (
    method === "GET" &&
    /^\/versions\/[^/]+$/.test(url) &&
    assistantSnapshot().status === "connected"
  )
    return keepChangedBranches(result);
  if (
    method === "GET" &&
    /^\/repositories(?:\/[^/]+)?$/.test(url) &&
    assistantSnapshot().status === "connected"
  ) {
    const registered =
      await assistantAuthenticated<Array<{ id: string; path: string }>>("/repositories");
    const overlay = (row: any) => ({
      ...row,
      path: registered.find((item) => item.id === row.id)?.path || "",
    });
    return Array.isArray(result) ? result.map(overlay) : overlay(result);
  }
  if (
    method === "GET" &&
    /^\/(workspaces|requirements)(\/|$)/.test(url) &&
    assistantSnapshot().status === "connected"
  ) {
    try {
      let mounts =
        await assistantAuthenticated<Array<WorkspaceMount & { exists: boolean }>>("/workspaces");
      const missing = missingMounts(result, mounts);
      if (missing.length && adoptAllowed(missing)) {
        try {
          adopting = assistantAuthenticated("/workspaces/adopt", {
            method: "POST",
            body: JSON.stringify({ items: missing }),
          }).finally(() => {
            adopting = undefined;
          });
          await adopting;
          // Re-read once; a second adoption round would only repeat the same scan.
          mounts =
            await assistantAuthenticated<Array<WorkspaceMount & { exists: boolean }>>(
              "/workspaces",
            );
        } catch {
          /* An older assistant has no adoption route; the list stays readable without it. */
        }
      }
      const details = new Map<string, Array<{ path: string; name: string; exists?: boolean }>>();
      const detailMatch = url.match(/^\/workspaces\/([^/?]+)$/);
      if (
        detailMatch &&
        mounts.some((mount) => mount.workspaceId === detailMatch[1] && mount.exists)
      ) {
        try {
          const detail = await assistantAuthenticated<{
            folders: Array<{ path: string; name: string; exists?: boolean }>;
          }>(`/workspaces/${detailMatch[1]}/local-detail`);
          details.set(detailMatch[1], detail.folders);
        } catch {
          /* Repository paths are optional detail; the local overlay still applies. */
        }
      }
      const enrich = (value: unknown): unknown => {
        if (Array.isArray(value)) return value.map(enrich);
        if (!value || typeof value !== "object") return value;
        const record = value as Record<string, unknown>;
        const mount = mounts.find((item) => item.workspaceId === record.id && item.exists);
        return {
          ...Object.fromEntries(Object.entries(record).map(([key, value]) => [key, enrich(value)])),
          ...(mount
            ? {
                kind: "local",
                localRevision: mount.revision,
                needsSync: Boolean(
                  record.definitionRevision && mount.revision !== record.definitionRevision,
                ),
                filePath: mount.workspaceFile,
                storedPath: mount.workspaceFile,
                ...(details.has(mount.workspaceId)
                  ? {
                      repositories: (record.repositories as any[]).map((repo, index) => {
                        const folders = details.get(mount.workspaceId) ?? [];
                        const folder =
                          folders.find((item) => item.name && item.name === repo.alias) ??
                          folders[index];
                        return {
                          ...repo,
                          folderPath: folder?.path || "",
                          pathExists: folder?.exists ?? Boolean(folder),
                        };
                      }),
                    }
                  : {}),
              }
            : {}),
        };
      };
      return enrich(result);
    } catch {
      /* Shared data stays readable; local status is never inferred from server files. */
    }
  }
  return result;
}
