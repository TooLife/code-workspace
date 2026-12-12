import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type WorkspaceMountState = {
  directory: string;
  workspaceFile: string;
  repositoryFolders?: Record<string, string>;
};

export type ClientState = {
  root: string;
  git: string;
  tools: Record<string, string>;
  repositoryPaths: Record<string, string>;
  mounts: Record<string, WorkspaceMountState>;
  ai?: { baseUrl: string; model: string; apiKey: string };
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

export function readState(directory = stateDirectory()): ClientState {
  const file = path.join(directory, "state.json");
  if (!fs.existsSync(file)) return emptyState();
  const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<ClientState>;
  return {
    ...emptyState(),
    ...parsed,
    tools: sanitizeTools(parsed.tools),
    ai: parsed.ai,
  };
}

export function writeState(state: ClientState, directory = stateDirectory()): void {
  fs.mkdirSync(directory, { recursive: true });
  const normalized: ClientState = { ...state, tools: sanitizeTools(state.tools) };
  fs.writeFileSync(path.join(directory, "state.json"), JSON.stringify(normalized, null, 2));
}

export function publicState(state: ClientState, directory = stateDirectory()) {
  return {
    root: state.root,
    git: state.git,
    tools: state.tools,
    paths: {
      workspaces: state.root,
      reports: path.join(directory, "reviews"),
    },
    ai: state.ai
      ? { baseUrl: state.ai.baseUrl, model: state.ai.model, apiKeySet: Boolean(state.ai.apiKey) }
      : undefined,
  };
}
