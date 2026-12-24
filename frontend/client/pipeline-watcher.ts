import { backendFetch } from "./api-client.ts";
import { defaultMcpManager, type McpClientManager, type McpServerConfig } from "./runtime/index.ts";
import { readState, type PipelineWatchClientConfig } from "./state.ts";

export type DeployWatchDto = {
  id: string;
  owner: string;
  owner_display_name?: string;
  repository_id: string | null;
  repo_alias: string;
  workspace_id: string | null;
  requirement_id: string | null;
  release_id: string | null;
  source_branch: string;
  target_branch: string;
  environment: string;
  commit_sha: string;
  watch_mode: string;
  ci_status: string;
  ci_summary: string;
  ci_url: string;
  deploy_status: string;
  deploy_summary: string;
  deploy_url: string;
  overall_status: string;
  notify_members: string[];
  last_checked_at: string | null;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
};

export type StartDeployWatchInput = {
  repository_id?: string | null;
  repo_alias?: string;
  workspace_id?: string | null;
  requirement_id?: string | null;
  release_id?: string | null;
  source_branch?: string;
  target_branch?: string;
  environment?: string;
  commit_sha?: string;
  watch_mode?: "mcp_watch" | "webhook" | "hybrid";
  track_ci?: boolean;
  track_deploy?: boolean;
  notify_members?: string[];
  /** Override poll interval in milliseconds (useful in tests). */
  pollIntervalMsOverride?: number;
};

type RepoPipelineConfigDto = {
  ci_project_key?: string;
  argocd_app_test?: string;
  argocd_app_staging?: string;
  wiki_url?: string;
};

type ActiveWatchEntry = {
  watchId: string;
  startedAt: number;
  timeoutMs: number;
  pollIntervalMs: number;
  attempts: number;
  repoAlias: string;
  environment: string;
  targetBranch: string;
  sourceBranch: string;
  commitSha: string;
  pipelineConfig: RepoPipelineConfigDto;
  timer?: NodeJS.Timeout;
  inFlight: boolean;
  stopped: boolean;
};

export function renderArgsTemplate(
  template: Record<string, string> | undefined,
  vars: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!template) return out;
  for (const [key, rawVal] of Object.entries(template)) {
    const rendered = String(rawVal ?? "").replace(
      /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g,
      (_match, varName: string) => vars[varName] ?? "",
    );
    out[key] = rendered;
  }
  return out;
}

function tryParseJson(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    if (Array.isArray(parsed) && parsed[0] && typeof parsed[0] === "object") {
      return parsed[0] as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

export function interpretCiMcpResult(
  text: string,
  structured?: unknown,
): { status: string; summary: string; url: string } {
  const obj =
    structured && typeof structured === "object" && !Array.isArray(structured)
      ? (structured as Record<string, unknown>)
      : tryParseJson(text);
  const rawStatus = String(
    obj?.conclusion ?? obj?.status ?? obj?.state ?? obj?.result ?? "",
  ).trim();
  const url = String(obj?.url ?? obj?.web_url ?? obj?.html_url ?? obj?.build_url ?? "").trim();
  const summary = String(obj?.summary ?? obj?.message ?? "").trim();
  const lower = (rawStatus || text).toLowerCase();

  let status = "running";
  if (/\b(succeeded|success|passed|green|completed)\b|构建成功|通过/.test(lower)) {
    status = "succeeded";
  } else if (
    /\b(failed|failure|error|aborted|cancelled|canceled|red)\b|构建失败|失败/.test(lower)
  ) {
    status = "failed";
  } else if (/\b(pending|queued|waiting|created)\b|排队/.test(lower)) {
    status = "pending";
  } else if (/\b(running|in_progress|building|started)\b|构建中|运行中/.test(lower)) {
    status = "running";
  }
  return {
    status,
    summary: summary || text.trim().slice(0, 240) || `CI 状态：${status}`,
    url,
  };
}

export function interpretArgoMcpResult(
  text: string,
  structured?: unknown,
): { status: string; summary: string; url: string } {
  const obj =
    structured && typeof structured === "object" && !Array.isArray(structured)
      ? (structured as Record<string, unknown>)
      : tryParseJson(text);
  const statusObj =
    obj?.status && typeof obj.status === "object" ? (obj.status as Record<string, unknown>) : obj;
  const syncObj =
    statusObj?.sync && typeof statusObj.sync === "object"
      ? (statusObj.sync as Record<string, unknown>)
      : null;
  const healthObj =
    statusObj?.health && typeof statusObj.health === "object"
      ? (statusObj.health as Record<string, unknown>)
      : null;

  const syncRaw = String(obj?.sync_status ?? syncObj?.status ?? obj?.sync ?? "").trim();
  const healthRaw = String(obj?.health_status ?? healthObj?.status ?? obj?.health ?? "").trim();
  const url = String(obj?.url ?? obj?.external_url ?? obj?.app_url ?? "").trim();
  const explicitSummary = String(obj?.summary ?? obj?.message ?? "").trim();
  const combined = `${syncRaw} ${healthRaw} ${text}`.toLowerCase();

  let status = "syncing";
  if (/\b(degraded|missing)\b/.test(healthRaw.toLowerCase() || combined)) {
    status = "degraded";
  } else if (/\b(failed|error)\b|部署失败|同步失败/.test(combined)) {
    status = "failed";
  } else if (
    (/\bsynced\b|已同步/.test(syncRaw.toLowerCase() || combined) &&
      (!healthRaw || /\bhealthy\b|健康/.test(healthRaw.toLowerCase()))) ||
    /\b(deployed|succeeded|success)\b/.test(syncRaw.toLowerCase())
  ) {
    status = "synced";
  } else if (/\b(progressing|outofsync|syncing|running)\b|同步中|部署中/.test(combined)) {
    status = "syncing";
  } else if (/\b(pending|unknown)\b/.test(combined)) {
    status = "pending";
  }

  const summary =
    explicitSummary ||
    (syncRaw || healthRaw
      ? `ArgoCD sync=${syncRaw || status}${healthRaw ? `, health=${healthRaw}` : ""}`
      : text.trim().slice(0, 240) || `ArgoCD 状态：${status}`);
  return { status, summary, url };
}

export type PipelineWatcherManager = {
  startWatch: (input: StartDeployWatchInput) => Promise<DeployWatchDto>;
  probeOnce: (watchId: string) => Promise<DeployWatchDto>;
  stopWatch: (watchId: string) => Promise<DeployWatchDto | null>;
  listActive: () => Array<{
    watchId: string;
    repoAlias: string;
    environment: string;
    attempts: number;
    startedAt: number;
  }>;
  dispose: () => void;
};

export function createPipelineWatcherManager(options: {
  home: string;
  fallbackApiOrigin: string;
  mcpManager?: McpClientManager;
}): PipelineWatcherManager {
  const { home, fallbackApiOrigin } = options;
  const mcpManager = options.mcpManager ?? defaultMcpManager;
  const active = new Map<string, ActiveWatchEntry>();

  const apiFetch = (route: string, init?: RequestInit) =>
    backendFetch(home, fallbackApiOrigin, route, init);

  async function loadRepoPipelineConfig(
    repositoryId?: string | null,
    repoAlias?: string,
  ): Promise<RepoPipelineConfigDto> {
    try {
      if (repositoryId) {
        const res = await apiFetch(`/api/repositories/${encodeURIComponent(repositoryId)}`);
        if (res.ok) {
          const body = (await res.json()) as { pipeline_config?: RepoPipelineConfigDto };
          return body.pipeline_config ?? {};
        }
      }
      if (repoAlias) {
        const res = await apiFetch("/api/repositories?page=1&page_size=100");
        if (res.ok) {
          const body = (await res.json()) as {
            items?: Array<{ alias: string; pipeline_config?: RepoPipelineConfigDto }>;
          };
          const matched = (body.items ?? []).find(
            (item) => item.alias.toLowerCase() === repoAlias.toLowerCase(),
          );
          if (matched?.pipeline_config) return matched.pipeline_config;
        }
      }
    } catch {
      // ignore lookup failures
    }
    return {};
  }

  function findMcpServer(serverId: string | undefined): McpServerConfig | null {
    if (!serverId) return null;
    const state = readState(home);
    const found = (state.mcpServers ?? []).find((item) => item.id === serverId && item.enabled);
    return found ?? null;
  }

  function clearTimer(entry: ActiveWatchEntry) {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
  }

  function scheduleNext(entry: ActiveWatchEntry) {
    if (entry.stopped) return;
    clearTimer(entry);
    const backoffFactor = entry.attempts >= 6 ? 2 : entry.attempts >= 3 ? 1.4 : 1;
    const delayMs = Math.round(entry.pollIntervalMs * backoffFactor);
    entry.timer = setTimeout(() => {
      void pollCycle(entry);
    }, delayMs);
    entry.timer.unref();
  }

  async function recordWatchEvent(
    watchId: string,
    payload: {
      source: string;
      stage: "ci" | "deploy";
      status: string;
      summary: string;
      external_url?: string;
      commit_sha?: string;
      branch?: string;
      raw_payload?: Record<string, unknown>;
    },
  ): Promise<DeployWatchDto | null> {
    const res = await apiFetch(`/api/pipelines/watches/${encodeURIComponent(watchId)}/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) return null;
    return (await res.json()) as DeployWatchDto;
  }

  async function runSingleProbe(entry: ActiveWatchEntry): Promise<DeployWatchDto> {
    const watchRes = await apiFetch(`/api/pipelines/watches/${encodeURIComponent(entry.watchId)}`);
    if (!watchRes.ok) {
      throw new Error(`读取追踪任务失败（HTTP ${watchRes.status}）`);
    }
    let watch = (await watchRes.json()) as DeployWatchDto;
    if (watch.overall_status !== "watching") {
      entry.stopped = true;
      clearTimer(entry);
      active.delete(entry.watchId);
      return watch;
    }

    const cfg: PipelineWatchClientConfig = readState(home).pipelineWatch ?? {};
    const ciServer = findMcpServer(cfg.ciMcpServerId);
    const argoServer = findMcpServer(cfg.argoMcpServerId);
    const argoApp =
      entry.environment === "staging"
        ? entry.pipelineConfig.argocd_app_staging || `${entry.repoAlias}-staging`
        : entry.pipelineConfig.argocd_app_test || `${entry.repoAlias}-${entry.environment}`;
    const templateVars: Record<string, string> = {
      repo: entry.repoAlias,
      ci_project: entry.pipelineConfig.ci_project_key || entry.repoAlias,
      branch: entry.targetBranch,
      source_branch: entry.sourceBranch,
      commit_sha: entry.commitSha,
      argocd_app: argoApp,
      env: entry.environment,
      environment: entry.environment,
    };

    if (Date.now() - entry.startedAt >= entry.timeoutMs) {
      const stage: "ci" | "deploy" =
        watch.ci_status === "pending" || watch.ci_status === "running" ? "ci" : "deploy";
      const updated = await recordWatchEvent(entry.watchId, {
        source: stage === "ci" ? "mcp_ci" : "mcp_argocd",
        stage,
        status: "timeout",
        summary: `追踪超过 ${Math.round(entry.timeoutMs / 60_000)} 分钟仍未到达终态`,
        commit_sha: entry.commitSha,
        branch: entry.targetBranch,
      });
      entry.stopped = true;
      clearTimer(entry);
      active.delete(entry.watchId);
      return updated ?? watch;
    }

    // 1. Poll CI/CD MCP while CI is not terminal
    if (
      ciServer &&
      cfg.ciToolName &&
      watch.ci_status !== "succeeded" &&
      watch.ci_status !== "failed" &&
      watch.ci_status !== "skipped"
    ) {
      try {
        const ciArgs = renderArgsTemplate(
          cfg.ciArgsTemplate ?? {
            project: "{{ci_project}}",
            branch: "{{branch}}",
            commit_sha: "{{commit_sha}}",
          },
          templateVars,
        );
        const callRes = await mcpManager.callTool(ciServer, cfg.ciToolName, ciArgs);
        const parsed = interpretCiMcpResult(callRes.text, callRes.structuredContent);
        const updated = await recordWatchEvent(entry.watchId, {
          source: "mcp_ci",
          stage: "ci",
          status: parsed.status,
          summary: parsed.summary,
          external_url: parsed.url,
          commit_sha: entry.commitSha,
          branch: entry.targetBranch,
          raw_payload: {
            tool: cfg.ciToolName,
            args: ciArgs,
            text: callRes.text.slice(0, 2000),
          },
        });
        if (updated) watch = updated;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "调用 CI/CD MCP 失败";
        const updated = await recordWatchEvent(entry.watchId, {
          source: "mcp_ci",
          stage: "ci",
          status: "running",
          summary: `探测 CI/CD MCP 暂时异常（稍后重试）：${msg}`,
          commit_sha: entry.commitSha,
          branch: entry.targetBranch,
        });
        if (updated) watch = updated;
      }
    }

    // 2. Poll ArgoCD MCP once CI succeeded/skipped (or when CI MCP is not bound)
    const ciReadyForArgo =
      watch.ci_status === "succeeded" ||
      watch.ci_status === "skipped" ||
      !(ciServer && cfg.ciToolName);
    if (
      watch.overall_status === "watching" &&
      ciReadyForArgo &&
      argoServer &&
      cfg.argoToolName &&
      watch.deploy_status !== "synced" &&
      watch.deploy_status !== "failed" &&
      watch.deploy_status !== "degraded" &&
      watch.deploy_status !== "skipped"
    ) {
      try {
        const argoArgs = renderArgsTemplate(
          cfg.argoArgsTemplate ?? {
            app: "{{argocd_app}}",
          },
          templateVars,
        );
        const callRes = await mcpManager.callTool(argoServer, cfg.argoToolName, argoArgs);
        const parsed = interpretArgoMcpResult(callRes.text, callRes.structuredContent);
        const updated = await recordWatchEvent(entry.watchId, {
          source: "mcp_argocd",
          stage: "deploy",
          status: parsed.status,
          summary: parsed.summary,
          external_url: parsed.url,
          commit_sha: entry.commitSha,
          branch: entry.targetBranch,
          raw_payload: {
            tool: cfg.argoToolName,
            args: argoArgs,
            text: callRes.text.slice(0, 2000),
          },
        });
        if (updated) watch = updated;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "调用 ArgoCD MCP 失败";
        const updated = await recordWatchEvent(entry.watchId, {
          source: "mcp_argocd",
          stage: "deploy",
          status: "syncing",
          summary: `探测 ArgoCD MCP 暂时异常（稍后重试）：${msg}`,
          commit_sha: entry.commitSha,
          branch: entry.targetBranch,
        });
        if (updated) watch = updated;
      }
    }

    if (watch.overall_status !== "watching") {
      entry.stopped = true;
      clearTimer(entry);
      active.delete(entry.watchId);
    }
    return watch;
  }

  async function pollCycle(entry: ActiveWatchEntry) {
    if (entry.stopped || entry.inFlight) return;
    entry.inFlight = true;
    entry.attempts += 1;
    try {
      const watch = await runSingleProbe(entry);
      if (!entry.stopped && watch.overall_status === "watching") {
        scheduleNext(entry);
      }
    } catch {
      if (!entry.stopped) scheduleNext(entry);
    } finally {
      entry.inFlight = false;
    }
  }

  async function startWatch(input: StartDeployWatchInput): Promise<DeployWatchDto> {
    const cfg: PipelineWatchClientConfig = readState(home).pipelineWatch ?? {};
    const hasCiMcp = Boolean(findMcpServer(cfg.ciMcpServerId) && cfg.ciToolName);
    const hasArgoMcp = Boolean(findMcpServer(cfg.argoMcpServerId) && cfg.argoToolName);
    const watchMode = input.watch_mode ?? (hasCiMcp || hasArgoMcp ? "hybrid" : "webhook");

    const createRes = await apiFetch("/api/pipelines/watches", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        repository_id: input.repository_id ?? null,
        repo_alias: input.repo_alias ?? "",
        workspace_id: input.workspace_id ?? null,
        requirement_id: input.requirement_id ?? null,
        release_id: input.release_id ?? null,
        source_branch: input.source_branch ?? "",
        target_branch: input.target_branch || "test",
        environment: input.environment || input.target_branch || "test",
        commit_sha: input.commit_sha ?? "",
        watch_mode: watchMode,
        track_ci: input.track_ci ?? (hasCiMcp || watchMode !== "mcp_watch"),
        track_deploy: input.track_deploy ?? (hasArgoMcp || watchMode !== "mcp_watch"),
        notify_members: input.notify_members ?? [],
      }),
    });
    if (!createRes.ok) {
      const err = (await createRes.json().catch(() => null)) as { message?: string } | null;
      throw new Error(err?.message || `创建部署追踪失败（HTTP ${createRes.status}）`);
    }
    const created = (await createRes.json()) as DeployWatchDto;

    if (hasCiMcp || hasArgoMcp) {
      const pipelineConfig = await loadRepoPipelineConfig(
        created.repository_id,
        created.repo_alias,
      );
      const pollIntervalMs =
        input.pollIntervalMsOverride ?? Math.max(5, cfg.pollIntervalSec ?? 15) * 1000;
      const timeoutMs = Math.max(2, cfg.timeoutMinutes ?? 20) * 60_000;
      const entry: ActiveWatchEntry = {
        watchId: created.id,
        startedAt: Date.now(),
        timeoutMs,
        pollIntervalMs,
        attempts: 0,
        repoAlias: created.repo_alias,
        environment: created.environment,
        targetBranch: created.target_branch,
        sourceBranch: created.source_branch,
        commitSha: created.commit_sha,
        pipelineConfig,
        inFlight: false,
        stopped: false,
      };
      active.set(created.id, entry);
      const initialDelay = input.pollIntervalMsOverride ? Math.min(50, pollIntervalMs) : 1_500;
      entry.timer = setTimeout(() => {
        void pollCycle(entry);
      }, initialDelay);
      entry.timer.unref();
    }
    return created;
  }

  async function probeOnce(watchId: string): Promise<DeployWatchDto> {
    let entry = active.get(watchId);
    if (!entry) {
      const res = await apiFetch(`/api/pipelines/watches/${encodeURIComponent(watchId)}`);
      if (!res.ok) throw new Error(`追踪任务不存在（HTTP ${res.status}）`);
      const dto = (await res.json()) as DeployWatchDto;
      const pipelineConfig = await loadRepoPipelineConfig(dto.repository_id, dto.repo_alias);
      entry = {
        watchId: dto.id,
        startedAt: Date.parse(dto.created_at) || Date.now(),
        timeoutMs: Math.max(2, readState(home).pipelineWatch?.timeoutMinutes ?? 20) * 60_000,
        pollIntervalMs: Math.max(5, readState(home).pipelineWatch?.pollIntervalSec ?? 15) * 1000,
        attempts: 0,
        repoAlias: dto.repo_alias,
        environment: dto.environment,
        targetBranch: dto.target_branch,
        sourceBranch: dto.source_branch,
        commitSha: dto.commit_sha,
        pipelineConfig,
        inFlight: false,
        stopped: false,
      };
    }
    return await runSingleProbe(entry);
  }

  async function stopWatch(watchId: string): Promise<DeployWatchDto | null> {
    const entry = active.get(watchId);
    if (entry) {
      entry.stopped = true;
      clearTimer(entry);
      active.delete(watchId);
    }
    const res = await apiFetch(`/api/pipelines/watches/${encodeURIComponent(watchId)}/cancel`, {
      method: "POST",
    });
    if (!res.ok) return null;
    return (await res.json()) as DeployWatchDto;
  }

  function listActive() {
    return [...active.values()].map((item) => ({
      watchId: item.watchId,
      repoAlias: item.repoAlias,
      environment: item.environment,
      attempts: item.attempts,
      startedAt: item.startedAt,
    }));
  }

  function dispose() {
    for (const entry of active.values()) {
      entry.stopped = true;
      clearTimer(entry);
    }
    active.clear();
  }

  return { startWatch, probeOnce, stopWatch, listActive, dispose };
}
