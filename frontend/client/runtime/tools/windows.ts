import type { Ide } from "../contracts.ts";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resolveCursorAgent } from "./cursor-agent.ts";
import { resolveGrokCli } from "./grok-cli.ts";
import { quoteWindows, spawnIdeCommand } from "./process.ts";

export function windowsCommandAvailable(command: string): boolean {
  if (!command) return false;
  if (path.win32.isAbsolute(command) || command.includes("\\") || command.includes("/"))
    return fs.existsSync(command);
  const directories = (process.env.PATH || "").split(";").filter(Boolean);
  const extensions = ["", ".exe", ".cmd", ".bat", ".com"];
  return directories.some((directory) =>
    extensions.some((extension) => fs.existsSync(path.join(directory, command + extension))),
  );
}

export function windowsProtocolRegistered(scheme: string): boolean {
  for (const root of ["HKCU\\Software\\Classes\\", "HKLM\\Software\\Classes\\"]) {
    try {
      execFileSync("reg", ["query", root + scheme], { stdio: "ignore" });
      return true;
    } catch {
      // Try the next registry hive.
    }
  }
  return false;
}

export function windowsIdeaExecutable(): string {
  const roots = [
    path.join(process.env.ProgramFiles || "", "JetBrains"),
    path.join(process.env["ProgramFiles(x86)"] || "", "JetBrains"),
    path.join(process.env.LOCALAPPDATA || "", "JetBrains", "Toolbox", "apps"),
  ];
  const found: string[] = [];
  const walk = (directory: string, depth: number) => {
    if (depth < 0 || !fs.existsSync(directory)) return;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (entry.isFile() && /^idea64\.exe$/i.test(entry.name)) found.push(target);
      else if (entry.isDirectory()) walk(target, depth - 1);
    }
  };
  for (const root of roots) walk(root, 5);
  return (
    found.sort((left, right) => fs.statSync(right).mtimeMs - fs.statSync(left).mtimeMs)[0] || ""
  );
}

export function windowsCodexExecutable(): string {
  const root = path.join(process.env.LOCALAPPDATA || "", "OpenAI", "Codex", "bin");
  if (!fs.existsSync(root)) return "";
  const matches = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(root, entry.name, "codex.exe"))
    .filter((candidate) => fs.existsSync(candidate))
    .sort((left, right) => fs.statSync(right).mtimeMs - fs.statSync(left).mtimeMs);
  return matches[0] || "";
}

export function windowsAntigravityExecutable(): string {
  const local = process.env.LOCALAPPDATA || "";
  const programFiles = process.env.ProgramFiles || "";
  const candidates = [
    path.join(local, "Programs", "Antigravity", "Antigravity.exe"),
    path.join(programFiles, "Antigravity", "Antigravity.exe"),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || "";
}

export function windowsCliShim(ide: "cursor" | "vscode" | "grok-build"): string {
  const local = process.env.LOCALAPPDATA || "";
  const programFiles = process.env.ProgramFiles || "";
  const programFilesX86 = process.env["ProgramFiles(x86)"] || "";
  const candidates =
    ide === "cursor"
      ? [
          path.join(local, "Programs", "cursor", "resources", "app", "bin", "cursor.cmd"),
          path.join(local, "Programs", "Cursor", "resources", "app", "bin", "cursor.cmd"),
        ]
      : ide === "grok-build"
        ? [
            path.join(local, "Programs", "grok-build", "resources", "app", "bin", "grok-build.cmd"),
            path.join(local, "Programs", "Grok Build", "resources", "app", "bin", "grok-build.cmd"),
            path.join(programFiles, "Grok Build", "resources", "app", "bin", "grok-build.cmd"),
            path.join(local, "Programs", "cursor", "resources", "app", "bin", "grok-build.cmd"),
            path.join(local, "Programs", "Cursor", "resources", "app", "bin", "grok-build.cmd"),
            path.join(local, "Programs", "grok-build", "Grok Build.exe"),
            path.join(local, "Programs", "Grok Build", "Grok Build.exe"),
            path.join(programFiles, "Grok Build", "Grok Build.exe"),
          ]
        : [
            path.join(local, "Programs", "Microsoft VS Code", "bin", "code.cmd"),
            path.join(programFiles, "Microsoft VS Code", "bin", "code.cmd"),
            path.join(programFilesX86, "Microsoft VS Code", "bin", "code.cmd"),
          ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || "";
}

export function launchWindowsCli(
  ide: Ide,
  configuredCommand: string,
  fallbackName: string,
  workingDirectory: string,
): Promise<void> {
  const fallback = configuredCommand || fallbackName;
  const command =
    ide === "cursor-cli"
      ? resolveCursorAgent(configuredCommand)
      : ide === "grok-cli"
        ? resolveGrokCli(configuredCommand)
        : ide === "codex-cli" && !configuredCommand
          ? windowsCodexExecutable() || fallback
          : fallback;
  if (!windowsCommandAvailable(command))
    return Promise.reject(
      new Error(
        "未找到 " + (configuredCommand || fallbackName) + "。请安装，或在设置中填写完整路径",
      ),
    );
  const comspec = process.env.ComSpec || "cmd.exe";
  const script = "cd /d " + quoteWindows(workingDirectory) + " && " + quoteWindows(command);
  const child = spawn(comspec, ["/d", "/c", "start", '""', "cmd", "/k", script], {
    detached: true,
    stdio: "ignore",
    windowsHide: false,
  });
  child.once("error", () => {});
  child.unref();
  return Promise.resolve();
}

export function launchWindowsDesktopApp(
  ide: "claude" | "opencode",
  workingDirectory: string,
): Promise<void> {
  const url =
    (ide === "opencode" ? "opencode://open-project?directory=" : "claude://code/new?folder=") +
    encodeURIComponent(workingDirectory);
  const scheme = ide === "opencode" ? "opencode" : "claude";
  if (!windowsProtocolRegistered(scheme))
    return Promise.reject(
      new Error(
        "未找到 " +
          (ide === "opencode" ? "OpenCode" : "Claude Code") +
          " 桌面应用。请先安装，或确认系统已注册对应的打开协议",
      ),
    );
  return spawnIdeCommand(
    process.env.ComSpec || "cmd.exe",
    ["/d", "/s", "/c", "start", "", url],
    ide,
  );
}
