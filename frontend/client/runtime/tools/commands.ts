import { VALID_IDES, type Agent, type Ide } from "../contracts.ts";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type WorkbenchSettings } from "../settings/workbench-settings.ts";
import { ensureAntigravityProject } from "./antigravity-agent.ts";
import { resolveCursorAgent } from "./cursor-agent.ts";
import { resolveGrokCli } from "./grok-cli.ts";
import { spawnIdeCommand } from "./process.ts";
import {
  windowsAntigravityExecutable,
  windowsCliShim,
  windowsCodexExecutable,
  windowsIdeaExecutable,
} from "./windows.ts";

export function toolboxIdeaScript(preferred = ""): string {
  const directory = path.join(
    os.homedir(),
    "Library/Application Support/JetBrains/Toolbox/scripts",
  );
  if (!fs.existsSync(directory)) return "";
  const names = fs.readdirSync(directory).filter((name) => /^idea(?:\d+)?$/i.test(name));
  if (preferred) {
    if (names.includes(preferred)) return path.join(directory, preferred);
    if (preferred.toLowerCase() !== "idea") return "";
  }
  const match = names.find((name) => name.toLowerCase() === "idea") || names[0];
  return match ? path.join(directory, match) : "";
}

export function resolveAntigravityAgent(configuredCommand = ""): string {
  const configured = configuredCommand || process.env.CWM_ANTIGRAVITY_PATH || "";
  if (configured) return configured;
  if (process.platform === "win32") return windowsAntigravityExecutable();
  if (process.platform === "darwin") return macApplication("Antigravity.app");
  return "";
}

function launchesAntigravityApp(command: string): boolean {
  return command.endsWith(".app") || command.toLowerCase().endsWith(".exe");
}

export function launchAntigravity(target: string, configuredCommand = ""): Promise<void> {
  const command = resolveAntigravityAgent(configuredCommand);
  if (!command) return Promise.reject(new Error("未找到 Antigravity Agent。请先安装 Antigravity"));
  const opened =
    process.platform === "darwin" && command.endsWith(".app")
      ? spawnIdeCommand("/usr/bin/open", ["-a", command], "Antigravity Agent")
      : spawnIdeCommand(
          command,
          launchesAntigravityApp(command) ? [] : [target],
          "Antigravity Agent",
        );
  // 只对真正的 Agent 应用创建 Project。测试里的替身命令只负责被调用。
  if (!launchesAntigravityApp(command)) return opened;
  return opened.then(() => ensureAntigravityProject(target));
}

export function launchIntelliJIdea(target: string, configuredCommand = ""): Promise<void> {
  const command = configuredCommand || process.env.CWM_IDEA_PATH || "";
  if (command) {
    if (process.platform === "darwin" && command.endsWith(".app")) {
      return spawnIdeCommand("/usr/bin/open", ["-na", command, "--args", target], "IntelliJ IDEA");
    }
    const resolved = path.isAbsolute(command) ? command : toolboxIdeaScript(command) || command;
    return spawnIdeCommand(resolved, [target], "IntelliJ IDEA");
  }
  if (process.platform === "darwin") {
    const script =
      toolboxIdeaScript() ||
      ["/usr/local/bin/idea", "/opt/homebrew/bin/idea"].find((candidate) =>
        fs.existsSync(candidate),
      ) ||
      "";
    if (script) return spawnIdeCommand(script, [target], "IntelliJ IDEA");
    const apps = [
      "IntelliJ IDEA.app",
      "IntelliJ IDEA CE.app",
      "IntelliJ IDEA Community Edition.app",
    ];
    const found = apps
      .flatMap((name) => [
        path.join("/Applications", name),
        path.join(os.homedir(), "Applications", name),
      ])
      .find((candidate) => fs.existsSync(candidate));
    return spawnIdeCommand(
      "/usr/bin/open",
      ["-na", found || "IntelliJ IDEA.app", "--args", target],
      "IntelliJ IDEA",
    );
  }
  if (process.platform === "win32") {
    const found = windowsIdeaExecutable();
    if (!found)
      return Promise.reject(
        new Error("未找到 IntelliJ IDEA。请安装，或在设置中填写 idea64.exe 的完整路径"),
      );
    return spawnIdeCommand(found, [target], "IntelliJ IDEA");
  }
  return spawnIdeCommand("idea", [target], "IntelliJ IDEA");
}

export function agentCommand(agent: Agent): string | null {
  if (agent === "none") return null;
  return agent === "claude"
    ? process.env.CWM_CLAUDE_PATH || "claude"
    : process.env.CWM_CODEX_PATH || "codex";
}

export function commandOnPath(name: string): string {
  if (!name) return "";
  try {
    const command = process.platform === "win32" ? "where" : "/usr/bin/which";
    const found = execFileSync(command, [name], {
      encoding: "utf8",
      timeout: 4000,
      stdio: ["ignore", "pipe", "pipe"],
    })
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    return found || "";
  } catch {
    return "";
  }
}

export function macApplication(name: string): string {
  return (
    [path.join("/Applications", name), path.join(os.homedir(), "Applications", name)].find(
      (candidate) => fs.existsSync(candidate),
    ) || ""
  );
}

/** VS Code 系应用包内可直接执行的 CLI；应用包本身是目录，不能 spawn。 */
export function appBundleBinary(bundle: string, binary: string): string {
  const candidate = path.join(bundle, "Contents/Resources/app/bin", binary);
  return fs.existsSync(candidate) ? candidate : "";
}

export function macBundleBinary(app: string, binary: string): string {
  return (
    [path.join("/Applications", app), path.join(os.homedir(), "Applications", app)]
      .map((bundle) => appBundleBinary(bundle, binary))
      .find(Boolean) || ""
  );
}

export type ToolCommandKey = keyof WorkbenchSettings["tools"];

const IDE_TOOL_COMMAND_KEY: Record<Ide, ToolCommandKey | null> = {
  vscode: "vscode",
  cursor: "cursor",
  "cursor-agent": "cursor",
  "grok-build": "grokBuild",
  "grok-cli": "grokCli",
  idea: "idea",
  codex: "codex",
  claude: "claude",
  opencode: "opencode",
  antigravity: null,
  "codex-cli": "codex",
  "cursor-cli": "cursorCli",
  "opencode-cli": "opencode",
  "claudecode-cli": "claude",
};

export function isValidIde(value: unknown): value is Ide {
  return typeof value === "string" && (VALID_IDES as readonly string[]).includes(value);
}

/** 将打开目标 Ide 映射到设置里对应的工具配置键，避免把桌面端误映射到 CLI。 */
export function resolveToolCommandForIde(
  ide: Ide,
  tools: Record<string, string> | undefined,
): string {
  if (!tools) return "";
  const key = IDE_TOOL_COMMAND_KEY[ide];
  if (key) return tools[key] || "";
  return tools[ide] || "";
}

export function detectToolCommands(): WorkbenchSettings["tools"] {
  if (process.platform === "win32") {
    return {
      vscode: windowsCliShim("vscode") || commandOnPath("code"),
      cursor: windowsCliShim("cursor") || commandOnPath("cursor"),
      grokBuild: windowsCliShim("grok-build") || commandOnPath("grok-build"),
      grokCli: resolveGrokCli("") === "grok" ? commandOnPath("grok") : resolveGrokCli(""),
      idea: windowsIdeaExecutable() || commandOnPath("idea64"),
      claude: commandOnPath("claude"),
      codex: windowsCodexExecutable() || commandOnPath("codex"),
      cursorCli: commandOnPath("cursor-agent"),
      opencode: commandOnPath("opencode"),
    };
  }
  return {
    vscode: commandOnPath("code") || macBundleBinary("Visual Studio Code.app", "code"),
    cursor: macBundleBinary("Cursor.app", "cursor") || commandOnPath("cursor"),
    grokBuild:
      commandOnPath("grok-build") ||
      macBundleBinary("Grok Build.app", "grok-build") ||
      macBundleBinary("Cursor.app", "grok-build") ||
      macApplication("Grok Build.app"),
    grokCli: resolveGrokCli("") === "grok" ? commandOnPath("grok") : resolveGrokCli(""),
    idea: toolboxIdeaScript() || commandOnPath("idea") || macApplication("IntelliJ IDEA.app"),
    claude: commandOnPath("claude"),
    codex: commandOnPath("codex"),
    cursorCli:
      resolveCursorAgent("") === "cursor-agent"
        ? commandOnPath("cursor-agent")
        : resolveCursorAgent(""),
    opencode: commandOnPath("opencode"),
  };
}
