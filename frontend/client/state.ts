import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  normalizeUpdaterPreferences,
  sanitizeMcpServerForPublic,
  type AiModelProfile,
  type AiModelRouting,
  type McpServerConfig,
  type PublicMcpServerConfig,
  type UpdaterPreferences,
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

export type ClientState = {
  root: string;
  git: string;
  tools: Record<string, string>;
  repositoryPaths: Record<string, string>;
  mounts: Record<string, WorkspaceMountState>;
  ai?: { baseUrl: string; model: string; apiKey: string };
  aiProfiles?: AiModelProfile[];
  aiRouting?: AiModelRouting;
  mcpServers?: McpServerConfig[];
  disabledTools?: string[];
  disabledSkills?: string[];
  enabledSkills?: string[];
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

export function readState(directory = stateDirectory()): ClientState {
  const file = path.join(directory, "state.json");
  if (!fs.existsSync(file)) return emptyState();
  const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<ClientState>;
  const disabledTools = sanitizeStringList(parsed.disabledTools);
  const disabledSkills = sanitizeStringList(parsed.disabledSkills);
  const enabledSkills = sanitizeStringList(parsed.enabledSkills);
  return {
    ...emptyState(),
    ...parsed,
    tools: sanitizeTools(parsed.tools),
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
  const normalized: ClientState = {
    ...state,
    tools: sanitizeTools(state.tools),
  };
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
    disabledTools: state.disabledTools ?? [],
    disabledSkills: resolveDisabledSkills(state),
  };
}
