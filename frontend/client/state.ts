import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isWorkerAgentId,
  normalizeUpdaterPreferences,
  sanitizeMcpServerForPublic,
  type AiModelProfile,
  type AiModelRouting,
  type McpServerConfig,
  type PublicMcpServerConfig,
  type UpdaterPreferences,
  type WorkerAgentOverrides,
  type WorkerTransportKind,
} from "./runtime/index.ts";
import { DEFAULT_DISABLED_SKILLS } from "./skills/defaults.ts";

export type WorkspaceMountState = {
  directory: string;
  workspaceFile: string;
  repositoryFolders?: Record<string, string>;
};

export type PublicAiModelProfile = {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  apiKeySet: boolean;
  contextLimit?: number;
};

export type TeamImHandles = {
  wecomUserId?: string;
  mobile?: string;
  feishuOpenId?: string;
};

export type TeamClientConfig = {
  enabled?: boolean;
  apiOrigin?: string;
  member?: string;
  displayName?: string;
  aliases?: string[];
  teamToken?: string;
  onboardingDismissed?: boolean;
  imHandles?: TeamImHandles;
};

export type PublicTeamClientConfig = {
  enabled: boolean;
  apiOrigin: string;
  member: string;
  displayName: string;
  aliases: string[];
  teamTokenSet: boolean;
  onboardingDismissed: boolean;
  imHandles: {
    wecomUserId: string;
    mobile: string;
    feishuOpenId: string;
  };
  deviceId: string;
};

/**
 * Single source of truth for whether Team Collaboration mode is enabled on this client.
 * - Fresh installs & upgrades from main (no `team` config): `false` (standalone mode).
 * - Explicit `team.enabled` boolean always wins (preserving saved fields when toggled off).
 * - Legacy tzj_v2 states that saved `member` or `apiOrigin` before `enabled` existed infer `true`.
 */
export function isTeamModeEnabled(state?: Pick<ClientState, "team">): boolean {
  const team = state?.team;
  if (!team) return false;
  if (typeof team.enabled === "boolean") return team.enabled;
  return Boolean(team.member?.trim() || team.apiOrigin?.trim());
}

export type PipelineWatchClientConfig = {
  ciMcpServerId?: string;
  ciToolName?: string;
  ciArgsTemplate?: Record<string, string>;
  argoMcpServerId?: string;
  argoToolName?: string;
  argoArgsTemplate?: Record<string, string>;
  wikiMcpServerId?: string;
  pollIntervalSec?: number;
  timeoutMinutes?: number;
  autoWatchOnMergeTest?: boolean;
};

export type ClientState = {
  root: string;
  git: string;
  tools: Record<string, string>;
  repositoryPaths: Record<string, string>;
  mounts: Record<string, WorkspaceMountState>;
  deviceId?: string;
  team?: TeamClientConfig;
  pipelineWatch?: PipelineWatchClientConfig;
  ai?: { baseUrl: string; model: string; apiKey: string };
  aiProfiles?: AiModelProfile[];
  aiRouting?: AiModelRouting;
  mcpServers?: McpServerConfig[];
  disabledTools?: string[];
  disabledSkills?: string[];
  enabledSkills?: string[];
  workerAgents?: WorkerAgentOverrides;
  updater?: UpdaterPreferences;
};

export function stateDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return env.CWM_CLIENT_HOME || path.join(os.homedir(), ".cwm-client");
}

export function emptyState(): ClientState {
  return { root: "", git: "git", tools: {}, repositoryPaths: {}, mounts: {} };
}

function sanitizeTools(tools?: Record<string, string>): Record<string, string> {
  if (!tools) return {};
  const cleaned = { ...tools };
  delete cleaned["cursor-agent"];
  return cleaned;
}

function sanitizeStringList(items?: unknown): string[] | undefined {
  if (!Array.isArray(items)) return undefined;
  const cleaned = [
    ...new Set(items.map((item) => (typeof item === "string" ? item.trim() : "")).filter(Boolean)),
  ].sort();
  return cleaned.length ? cleaned : undefined;
}

function sanitizeImHandles(raw?: TeamImHandles): TeamImHandles | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const wecomUserId =
    typeof raw.wecomUserId === "string" ? raw.wecomUserId.trim().slice(0, 120) : "";
  const mobile = typeof raw.mobile === "string" ? raw.mobile.trim().slice(0, 32) : "";
  const feishuOpenId =
    typeof raw.feishuOpenId === "string" ? raw.feishuOpenId.trim().slice(0, 120) : "";
  if (!wecomUserId && !mobile && !feishuOpenId) return undefined;
  return {
    ...(wecomUserId ? { wecomUserId } : {}),
    ...(mobile ? { mobile } : {}),
    ...(feishuOpenId ? { feishuOpenId } : {}),
  };
}

function sanitizeStringRecord(raw?: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    if (!key) continue;
    out[key] = String(v ?? "").trim();
  }
  return Object.keys(out).length ? out : undefined;
}

export function sanitizePipelineWatchConfig(
  raw?: PipelineWatchClientConfig,
): PipelineWatchClientConfig | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const ciMcpServerId = typeof raw.ciMcpServerId === "string" ? raw.ciMcpServerId.trim() : "";
  const ciToolName = typeof raw.ciToolName === "string" ? raw.ciToolName.trim() : "";
  const ciArgsTemplate = sanitizeStringRecord(raw.ciArgsTemplate);
  const argoMcpServerId = typeof raw.argoMcpServerId === "string" ? raw.argoMcpServerId.trim() : "";
  const argoToolName = typeof raw.argoToolName === "string" ? raw.argoToolName.trim() : "";
  const argoArgsTemplate = sanitizeStringRecord(raw.argoArgsTemplate);
  const wikiMcpServerId = typeof raw.wikiMcpServerId === "string" ? raw.wikiMcpServerId.trim() : "";
  const pollIntervalSec =
    typeof raw.pollIntervalSec === "number" && Number.isFinite(raw.pollIntervalSec)
      ? Math.min(120, Math.max(5, Math.round(raw.pollIntervalSec)))
      : undefined;
  const timeoutMinutes =
    typeof raw.timeoutMinutes === "number" && Number.isFinite(raw.timeoutMinutes)
      ? Math.min(60, Math.max(2, Math.round(raw.timeoutMinutes)))
      : undefined;
  const autoWatchOnMergeTest =
    typeof raw.autoWatchOnMergeTest === "boolean" ? raw.autoWatchOnMergeTest : undefined;
  if (
    !ciMcpServerId &&
    !ciToolName &&
    !ciArgsTemplate &&
    !argoMcpServerId &&
    !argoToolName &&
    !argoArgsTemplate &&
    !wikiMcpServerId &&
    pollIntervalSec === undefined &&
    timeoutMinutes === undefined &&
    autoWatchOnMergeTest === undefined
  ) {
    return undefined;
  }
  return {
    ...(ciMcpServerId ? { ciMcpServerId } : {}),
    ...(ciToolName ? { ciToolName } : {}),
    ...(ciArgsTemplate ? { ciArgsTemplate } : {}),
    ...(argoMcpServerId ? { argoMcpServerId } : {}),
    ...(argoToolName ? { argoToolName } : {}),
    ...(argoArgsTemplate ? { argoArgsTemplate } : {}),
    ...(wikiMcpServerId ? { wikiMcpServerId } : {}),
    ...(pollIntervalSec !== undefined ? { pollIntervalSec } : {}),
    ...(timeoutMinutes !== undefined ? { timeoutMinutes } : {}),
    ...(autoWatchOnMergeTest !== undefined ? { autoWatchOnMergeTest } : {}),
  };
}

function sanitizeTeamConfig(raw?: TeamClientConfig): TeamClientConfig | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const enabled = typeof raw.enabled === "boolean" ? raw.enabled : undefined;
  const apiOrigin = typeof raw.apiOrigin === "string" ? raw.apiOrigin.trim() : "";
  const member = typeof raw.member === "string" ? raw.member.trim().toLowerCase() : "";
  const displayName = typeof raw.displayName === "string" ? raw.displayName.trim() : "";
  const teamToken = typeof raw.teamToken === "string" ? raw.teamToken.trim() : "";
  const onboardingDismissed = raw.onboardingDismissed === true && !member;
  const imHandles = sanitizeImHandles(raw.imHandles);
  const aliases = Array.isArray(raw.aliases)
    ? [...new Set(raw.aliases.map((item) => String(item ?? "").trim()).filter(Boolean))].slice(
        0,
        20,
      )
    : [];
  if (
    enabled === undefined &&
    !apiOrigin &&
    !member &&
    !displayName &&
    !aliases.length &&
    !teamToken &&
    !onboardingDismissed &&
    !imHandles
  ) {
    return undefined;
  }
  return {
    ...(enabled !== undefined ? { enabled } : {}),
    ...(apiOrigin ? { apiOrigin } : {}),
    ...(member ? { member } : {}),
    ...(displayName ? { displayName } : {}),
    ...(aliases.length ? { aliases } : {}),
    ...(teamToken ? { teamToken } : {}),
    ...(onboardingDismissed ? { onboardingDismissed: true } : {}),
    ...(imHandles ? { imHandles } : {}),
  };
}

export function ensureDeviceId(directory = stateDirectory()): string {
  const state = readState(directory);
  if (state.deviceId?.trim()) return state.deviceId.trim();
  const nextId = crypto.randomUUID();
  writeState({ ...state, deviceId: nextId }, directory);
  return nextId;
}

export function sanitizeWorkerAgentOverrides(raw?: unknown): WorkerAgentOverrides | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: WorkerAgentOverrides = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!isWorkerAgentId(key) || !value || typeof value !== "object" || Array.isArray(value)) {
      continue;
    }
    const entry = value as Record<string, unknown>;
    const acpCommand = typeof entry.acpCommand === "string" ? entry.acpCommand.trim() : "";
    const cliCommand = typeof entry.cliCommand === "string" ? entry.cliCommand.trim() : "";
    const appCommand = typeof entry.appCommand === "string" ? entry.appCommand.trim() : "";
    const preferredTransport: WorkerTransportKind | undefined =
      entry.preferredTransport === "acp" ||
      entry.preferredTransport === "stream_json" ||
      entry.preferredTransport === "desktop_handoff"
        ? entry.preferredTransport
        : undefined;
    if (!acpCommand && !cliCommand && !appCommand && !preferredTransport) continue;
    out[key] = {
      ...(acpCommand ? { acpCommand } : {}),
      ...(cliCommand ? { cliCommand } : {}),
      ...(appCommand ? { appCommand } : {}),
      ...(preferredTransport ? { preferredTransport } : {}),
    };
  }
  return Object.keys(out).length ? out : undefined;
}

export function buildEffectiveWorkerAgentOverrides(state: ClientState): WorkerAgentOverrides {
  const base = state.workerAgents ?? {};
  const tools = state.tools ?? {};
  const merge = (
    id: keyof WorkerAgentOverrides,
    legacyCli?: string,
    legacyApp?: string,
  ): WorkerAgentOverrides[keyof WorkerAgentOverrides] | undefined => {
    const cur = base[id];
    const cliCommand = cur?.cliCommand || legacyCli?.trim() || undefined;
    const appCommand = cur?.appCommand || legacyApp?.trim() || undefined;
    if (!cur?.acpCommand && !cliCommand && !appCommand && !cur?.preferredTransport)
      return undefined;
    return {
      ...(cur?.acpCommand ? { acpCommand: cur.acpCommand } : {}),
      ...(cliCommand ? { cliCommand } : {}),
      ...(appCommand ? { appCommand } : {}),
      ...(cur?.preferredTransport ? { preferredTransport: cur.preferredTransport } : {}),
    };
  };
  const claude = merge("claude", tools["claudecode-cli"] || tools.claude);
  const grok = merge("grok", tools["grok-cli"] || tools.grokCli, tools.grokBuild);
  const codex = merge("codex", tools["codex-cli"] || tools.codex);
  const antigravity = merge("antigravity", tools.antigravityCli, tools.antigravity);
  return {
    ...(claude ? { claude } : {}),
    ...(grok ? { grok } : {}),
    ...(codex ? { codex } : {}),
    ...(antigravity ? { antigravity } : {}),
  };
}

export function readState(directory = stateDirectory()): ClientState {
  const file = path.join(directory, "state.json");
  if (!fs.existsSync(file)) return emptyState();
  const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<ClientState>;
  const disabledTools = sanitizeStringList(parsed.disabledTools);
  const disabledSkills = sanitizeStringList(parsed.disabledSkills);
  const enabledSkills = sanitizeStringList(parsed.enabledSkills);
  const team = sanitizeTeamConfig(parsed.team);
  const pipelineWatch = sanitizePipelineWatchConfig(parsed.pipelineWatch);
  const workerAgents = sanitizeWorkerAgentOverrides(parsed.workerAgents);
  const deviceId = typeof parsed.deviceId === "string" ? parsed.deviceId.trim() : "";
  return {
    ...emptyState(),
    ...parsed,
    tools: sanitizeTools(parsed.tools),
    ...(deviceId ? { deviceId } : {}),
    ...(team ? { team } : {}),
    ...(pipelineWatch ? { pipelineWatch } : {}),
    ...(workerAgents ? { workerAgents } : {}),
    ai: parsed.ai,
    ...(Array.isArray(parsed.aiProfiles) ? { aiProfiles: parsed.aiProfiles } : {}),
    ...(parsed.aiRouting && typeof parsed.aiRouting === "object"
      ? { aiRouting: parsed.aiRouting }
      : {}),
    ...(Array.isArray(parsed.mcpServers) ? { mcpServers: parsed.mcpServers } : {}),
    ...(disabledTools ? { disabledTools } : {}),
    ...(disabledSkills ? { disabledSkills } : {}),
    ...(enabledSkills ? { enabledSkills } : {}),
    ...(parsed.updater && typeof parsed.updater === "object"
      ? { updater: normalizeUpdaterPreferences(parsed.updater) }
      : {}),
  };
}

export function writeState(state: ClientState, directory = stateDirectory()): void {
  fs.mkdirSync(directory, { recursive: true });
  const disabledTools = sanitizeStringList(state.disabledTools);
  const disabledSkills = sanitizeStringList(state.disabledSkills);
  const enabledSkills = sanitizeStringList(state.enabledSkills);
  const team = sanitizeTeamConfig(state.team);
  const pipelineWatch = sanitizePipelineWatchConfig(state.pipelineWatch);
  const workerAgents = sanitizeWorkerAgentOverrides(state.workerAgents);
  const deviceId = typeof state.deviceId === "string" ? state.deviceId.trim() : "";
  const normalized: ClientState = {
    ...state,
    tools: sanitizeTools(state.tools),
  };
  if (deviceId) normalized.deviceId = deviceId;
  else delete normalized.deviceId;
  if (team) normalized.team = team;
  else delete normalized.team;
  if (pipelineWatch) normalized.pipelineWatch = pipelineWatch;
  else delete normalized.pipelineWatch;
  if (workerAgents) normalized.workerAgents = workerAgents;
  else delete normalized.workerAgents;
  if (disabledTools) normalized.disabledTools = disabledTools;
  else delete normalized.disabledTools;
  if (disabledSkills) normalized.disabledSkills = disabledSkills;
  else delete normalized.disabledSkills;
  if (enabledSkills) normalized.enabledSkills = enabledSkills;
  else delete normalized.enabledSkills;
  if (state.updater && typeof state.updater === "object") {
    normalized.updater = normalizeUpdaterPreferences(state.updater);
  } else {
    delete normalized.updater;
  }
  fs.writeFileSync(path.join(directory, "state.json"), JSON.stringify(normalized, null, 2));
}

export function resolveDisabledSkills(
  state: Pick<ClientState, "disabledSkills" | "enabledSkills">,
): string[] {
  const enabledOverrides = new Set(state.enabledSkills ?? []);
  const disabled = new Set(state.disabledSkills ?? []);
  for (const id of DEFAULT_DISABLED_SKILLS) {
    if (!enabledOverrides.has(id)) disabled.add(id);
  }
  return [...disabled].sort();
}

export function publicState(state: ClientState, directory = stateDirectory()) {
  const aiProfiles: PublicAiModelProfile[] = (state.aiProfiles ?? []).map((profile) => ({
    id: profile.id,
    name: profile.name,
    baseUrl: profile.baseUrl,
    model: profile.model,
    apiKeySet: Boolean(profile.apiKey),
    ...(typeof profile.contextLimit === "number" && profile.contextLimit > 0
      ? { contextLimit: profile.contextLimit }
      : {}),
  }));
  const mcpServers: PublicMcpServerConfig[] = (state.mcpServers ?? []).map(
    sanitizeMcpServerForPublic,
  );
  return {
    root: state.root,
    git: state.git,
    tools: state.tools,
    paths: {
      workspaces: state.root,
      reports: path.join(directory, "reviews"),
      skills: path.join(directory, "skills"),
    },
    ai: state.ai
      ? { baseUrl: state.ai.baseUrl, model: state.ai.model, apiKeySet: Boolean(state.ai.apiKey) }
      : undefined,
    aiProfiles,
    aiRouting: state.aiRouting ?? {},
    mcpServers,
    team: {
      enabled: isTeamModeEnabled(state),
      apiOrigin: state.team?.apiOrigin || "",
      member: state.team?.member || "",
      displayName: state.team?.displayName || "",
      aliases: state.team?.aliases ?? [],
      teamTokenSet: Boolean(state.team?.teamToken),
      onboardingDismissed: Boolean(state.team?.onboardingDismissed && !state.team?.member),
      imHandles: {
        wecomUserId: state.team?.imHandles?.wecomUserId || "",
        mobile: state.team?.imHandles?.mobile || "",
        feishuOpenId: state.team?.imHandles?.feishuOpenId || "",
      },
      deviceId: state.deviceId || "",
    },
    pipelineWatch: state.pipelineWatch ?? {},
    workerAgents: state.workerAgents ?? {},
    disabledTools: state.disabledTools ?? [],
    disabledSkills: resolveDisabledSkills(state),
  };
}
