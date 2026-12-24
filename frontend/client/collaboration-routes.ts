import type { FastifyInstance } from "fastify";
import { backendFetch, resolveApiOrigin } from "./api-client.ts";
import type { PipelineWatcherManager, StartDeployWatchInput } from "./pipeline-watcher.ts";
import type { UpstreamAgentHandoff } from "./runtime/index.ts";
import {
  readState,
  sanitizePipelineWatchConfig,
  stateDirectory,
  writeState,
  type PipelineWatchClientConfig,
} from "./state.ts";

export function toUpstreamHandoff(dto: Record<string, unknown>): UpstreamAgentHandoff {
  const payload = (dto.payload && typeof dto.payload === "object" ? dto.payload : {}) as Record<
    string,
    unknown
  >;
  const repos = Array.isArray(payload.repositories)
    ? (payload.repositories as Array<Record<string, unknown>>).map((r) => ({
        alias: String(r.alias || ""),
        branch: typeof r.branch === "string" ? r.branch : undefined,
        targetBranch: typeof r.target_branch === "string" ? r.target_branch : undefined,
        commitSha: typeof r.commit_sha === "string" ? r.commit_sha : undefined,
        changedFiles: Array.isArray(r.changed_files) ? r.changed_files.map(String) : undefined,
        apiContracts: Array.isArray(r.api_contracts) ? r.api_contracts.map(String) : undefined,
      }))
    : [];
  const wikiLinks = Array.isArray(payload.wiki_links)
    ? (payload.wiki_links as Array<Record<string, unknown>>)
        .filter((w) => typeof w.url === "string" && w.url.trim())
        .map((w) => ({
          title: typeof w.title === "string" ? w.title : "",
          url: String(w.url),
        }))
    : [];
  const checklist = Array.isArray(payload.checklist)
    ? (payload.checklist as Array<Record<string, unknown>>)
        .filter((c) => typeof c.text === "string" && c.text.trim())
        .map((c) => ({ text: String(c.text), done: Boolean(c.done) }))
    : [];
  const dw =
    dto.deploy_watch && typeof dto.deploy_watch === "object"
      ? (dto.deploy_watch as Record<string, unknown>)
      : null;
  const deployStatusSummary = dw
    ? `${String(dw.repo_alias || "")} (${String(dw.environment || "test")})：总状态 ${String(dw.overall_status || "")} · CI=${String(dw.ci_status || "")} · ArgoCD=${String(dw.deploy_status || "")}`
    : "";

  return {
    id: String(dto.id || ""),
    title: String(dto.title || ""),
    fromMember: String(dto.from_member || ""),
    fromDisplayName: String(dto.from_display_name || dto.from_member || ""),
    status: String(dto.status || "accepted"),
    summaryMd: String(dto.summary_md || ""),
    repositories: repos,
    wikiLinks,
    checklist,
    downstreamPrompt:
      typeof payload.downstream_prompt === "string" ? payload.downstream_prompt : undefined,
    deployStatusSummary: deployStatusSummary || undefined,
    createdAt: typeof dto.created_at === "string" ? dto.created_at : undefined,
  };
}

export function registerCollaborationRoutes(
  app: FastifyInstance,
  options: {
    home?: string;
    apiOrigin?: string;
    pipelineWatcher: PipelineWatcherManager;
    generateWorkspaceHandoff?: (
      workspaceId: string,
      customNote?: string,
      extraUpstream?: UpstreamAgentHandoff[],
    ) => Promise<{
      path: string;
      filename: string;
      markdown: string;
      launchPrompt: string;
      updatedAt: string;
    }>;
  },
) {
  const home = options.home || stateDirectory();
  const fallbackApiOrigin =
    options.apiOrigin || process.env.CWM_API_ORIGIN || "http://127.0.0.1:8000";
  const apiFetch = (route: string, init?: RequestInit) =>
    backendFetch(home, fallbackApiOrigin, route, init);

  function buildWatchConfigPayload() {
    const state = readState(home);
    const effectiveOrigin = resolveApiOrigin(state, fallbackApiOrigin);
    return {
      config: {
        ciMcpServerId: state.pipelineWatch?.ciMcpServerId || "",
        ciToolName: state.pipelineWatch?.ciToolName || "",
        ciArgsTemplate: state.pipelineWatch?.ciArgsTemplate ?? {
          project: "{{ci_project}}",
          branch: "{{branch}}",
          commit_sha: "{{commit_sha}}",
        },
        argoMcpServerId: state.pipelineWatch?.argoMcpServerId || "",
        argoToolName: state.pipelineWatch?.argoToolName || "",
        argoArgsTemplate: state.pipelineWatch?.argoArgsTemplate ?? {
          app: "{{argocd_app}}",
        },
        wikiMcpServerId: state.pipelineWatch?.wikiMcpServerId || "",
        pollIntervalSec: state.pipelineWatch?.pollIntervalSec ?? 15,
        timeoutMinutes: state.pipelineWatch?.timeoutMinutes ?? 20,
        autoWatchOnMergeTest: state.pipelineWatch?.autoWatchOnMergeTest ?? false,
      },
      webhookUrls: {
        generic: `${effectiveOrigin}/webhooks/deploy/generic`,
        gitlab: `${effectiveOrigin}/webhooks/deploy/gitlab`,
        github: `${effectiveOrigin}/webhooks/deploy/github`,
        argocd: `${effectiveOrigin}/webhooks/deploy/argocd`,
      },
      activeWatches: options.pipelineWatcher.listActive(),
    };
  }

  app.get("/local/pipeline-watch/config", async () => buildWatchConfigPayload());

  app.patch("/local/pipeline-watch/config", async (request) => {
    const body = (request.body ?? {}) as PipelineWatchClientConfig;
    const state = readState(home);
    const merged: PipelineWatchClientConfig = {
      ...(state.pipelineWatch ?? {}),
      ...body,
    };
    const nextConfig = sanitizePipelineWatchConfig(merged);
    writeState(
      {
        ...state,
        ...(nextConfig ? { pipelineWatch: nextConfig } : { pipelineWatch: undefined }),
      },
      home,
    );
    return buildWatchConfigPayload();
  });

  app.get("/local/pipeline-watch/active", async () => ({
    items: options.pipelineWatcher.listActive(),
  }));

  app.post("/local/pipeline-watch/start", async (request) => {
    const body = (request.body ?? {}) as StartDeployWatchInput;
    return await options.pipelineWatcher.startWatch(body);
  });

  app.post("/local/pipeline-watch/:id/probe", async (request) => {
    const watchId = (request.params as { id: string }).id;
    return await options.pipelineWatcher.probeOnce(watchId);
  });

  app.post("/local/pipeline-watch/:id/stop", async (request) => {
    const watchId = (request.params as { id: string }).id;
    const stopped = await options.pipelineWatcher.stopWatch(watchId);
    if (!stopped) throw new Error("停止追踪失败或追踪记录不存在");
    return stopped;
  });

  app.post("/local/handoffs/:id/accept-and-prepare", async (request) => {
    const handoffId = (request.params as { id: string }).id;
    const body = (request.body ?? {}) as {
      targetWorkspaceId?: string;
      note?: string;
      notifyGroup?: boolean;
    };

    const actionRes = await apiFetch(`/api/handoffs/${encodeURIComponent(handoffId)}/action`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "accept",
        note: typeof body.note === "string" ? body.note : "",
        ...(body.targetWorkspaceId ? { target_workspace_id: body.targetWorkspaceId } : {}),
        notify_group: body.notifyGroup ?? true,
      }),
    });
    if (!actionRes.ok) {
      const err = (await actionRes.json().catch(() => null)) as { message?: string } | null;
      throw new Error(err?.message || `签收交付单失败（HTTP ${actionRes.status}）`);
    }
    const handoff = (await actionRes.json()) as Record<string, unknown>;
    const workspaceId =
      body.targetWorkspaceId ||
      (typeof handoff.target_workspace_id === "string" ? handoff.target_workspace_id : "");

    let brief: {
      path: string;
      filename: string;
      markdown: string;
      launchPrompt: string;
      updatedAt: string;
    } | null = null;
    if (workspaceId && options.generateWorkspaceHandoff) {
      const state = readState(home);
      if (state.mounts[workspaceId]?.directory) {
        brief = await options.generateWorkspaceHandoff(workspaceId, "", [
          toUpstreamHandoff(handoff),
        ]);
      }
    }

    return {
      handoff,
      brief,
      mountedHere: Boolean(brief),
      chatPrefillPrompt:
        (handoff.payload as { downstream_prompt?: string } | undefined)?.downstream_prompt ||
        `我已签收来自 ${String(handoff.from_display_name || handoff.from_member || "队友")} 的交付单「${String(handoff.title || "")}」，请结合上游交付摘要与本机代码帮我梳理接下来的联调与开发步骤。`,
    };
  });
}
