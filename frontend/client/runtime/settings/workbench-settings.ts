import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface WorkbenchSettings {
  parentFolder: string;
  catalogFile: string;
  workspaceSources: string[];
  tools: {
    vscode: string;
    cursor: string;
    grokBuild: string;
    grokCli: string;
    idea: string;
    claude: string;
    codex: string;
    cursorCli: string;
    opencode: string;
  };
}

export function defaultWorkbenchSettingsFile(home = os.homedir()): string {
  return path.join(home, ".code-workspace-manager", "settings.json");
}

export function loadWorkbenchSettings(
  settingsFile: string,
  fallbackParent: string,
): WorkbenchSettings {
  const defaults: WorkbenchSettings = {
    parentFolder: path.resolve(fallbackParent),
    catalogFile: path.join(path.resolve(fallbackParent), "repos.yaml"),
    workspaceSources: [],
    tools: {
      vscode: "",
      cursor: "",
      grokBuild: "",
      grokCli: "",
      idea: "",
      claude: "",
      codex: "",
      cursorCli: "",
      opencode: "",
    },
  };
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsFile, "utf8")) as Partial<WorkbenchSettings>;
    const parentFolder = parsed.parentFolder
      ? path.resolve(parsed.parentFolder)
      : defaults.parentFolder;
    return {
      parentFolder,
      catalogFile: parsed.catalogFile
        ? path.resolve(parsed.catalogFile)
        : path.join(parentFolder, "repos.yaml"),
      workspaceSources: Array.isArray(parsed.workspaceSources)
        ? [...new Set(parsed.workspaceSources.map((item) => path.resolve(String(item))))]
        : [],
      tools: { ...defaults.tools, ...(parsed.tools ?? {}) },
    };
  } catch {
    return defaults;
  }
}

export function saveWorkbenchSettings(settingsFile: string, settings: WorkbenchSettings): void {
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(settingsFile, 0o600);
}
