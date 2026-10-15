import { openPlatformUri } from "./platform.ts";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Agent, Ide, RepositoryMode, WorkspaceRecord } from "@code-workspace/contracts";

export interface CatalogRepository {
  alias: string;
  path: string;
  subpath: string;
  lastFormBranch: string;
  lastFromMode: RepositoryMode;
}

export interface Catalog {
  parent: string;
  base: string;
  repos: CatalogRepository[];
}

export interface WorkbenchSettings {
  parentFolder: string;
  catalogFile: string;
  workspaceSources: string[];
  tools: { vscode: string; cursor: string; idea: string; claude: string; codex: string; cursorCli: string; opencode: string };
}

const WINDOWS_ABSOLUTE = /^[A-Za-z]:[\\/]/;

export function isForeignAbsolutePath(stored: string): boolean {
  if (!stored) return false;
  const windows = WINDOWS_ABSOLUTE.test(stored) || stored.startsWith("\\\\");
  const posix = stored.startsWith("/") && !stored.startsWith("//");
  return process.platform === "win32" ? posix : windows;
}

export function resolvePortablePath(stored: string): string {
  if (!stored || isForeignAbsolutePath(stored)) return stored;
  return path.resolve(stored);
}

export function localWorkspaceMounted(workspaceFile: string): boolean {
  if (!workspaceFile || workspaceFile.startsWith("virtual:") || isForeignAbsolutePath(workspaceFile)) return false;
  try {
    return fs.existsSync(workspaceFile);
  } catch {
    return false;
  }
}

export function defaultWorkbenchSettingsFile(home = os.homedir()): string {
  return path.join(home, ".code-workspace-manager", "settings.json");
}

export function loadWorkbenchSettings(settingsFile: string, fallbackParent: string): WorkbenchSettings {
  const defaults: WorkbenchSettings = {
    parentFolder: path.resolve(fallbackParent),
    catalogFile: path.join(path.resolve(fallbackParent), "repos.yaml"),
    workspaceSources: [],
    tools: { vscode: "", cursor: "", idea: "", claude: "", codex: "", cursorCli: "", opencode: "" },
  };
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsFile, "utf8")) as Partial<WorkbenchSettings>;
    const parentFolder = parsed.parentFolder ? path.resolve(parsed.parentFolder) : defaults.parentFolder;
    return {
      parentFolder,
      catalogFile: parsed.catalogFile ? path.resolve(parsed.catalogFile) : path.join(parentFolder, "repos.yaml"),
      workspaceSources: Array.isArray(parsed.workspaceSources) ? [...new Set(parsed.workspaceSources.map((item) => path.resolve(String(item))))] : [],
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

export interface DirectoryPickerCommand {
  command: string;
  args: string[];
  env: Record<string, string>;
  shell: false;
}

export function directoryPickerCommand(platform: NodeJS.Platform, initialPath: string): DirectoryPickerCommand {
  if (platform === "darwin") {
    return {
      command: "osascript",
      args: [
        "-e", "set startPath to system attribute \"CWM_PICKER_INITIAL\"",
        "-e", "set selectedFolder to choose folder with prompt \"选择工作目录\" default location POSIX file startPath",
        "-e", "POSIX path of selectedFolder",
      ],
      env: { CWM_PICKER_INITIAL: initialPath },
      shell: false,
    };
  }
  if (platform === "win32") {
    return {
      command: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-Command", [
        "Add-Type -AssemblyName System.Windows.Forms",
        "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog",
        "$dialog.SelectedPath = $env:CWM_PICKER_INITIAL",
        "if ($dialog.ShowDialog() -eq 'OK') { Write-Output $dialog.SelectedPath } else { exit 1 }",
      ].join("; ")],
      env: { CWM_PICKER_INITIAL: initialPath },
      shell: false,
    };
  }
  return {
    command: "zenity",
    args: ["--file-selection", "--directory", `--filename=${initialPath}${path.sep}`],
    env: {},
    shell: false,
  };
}

export function openDirectoryPicker(initialPath: string): Promise<string | null> {
  const specification = directoryPickerCommand(process.platform, initialPath);
  return new Promise((resolve, reject) => {
    const child = spawn(specification.command, specification.args, {
      shell: specification.shell,
      env: { ...process.env, ...specification.env },
      windowsHide: false,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.once("error", reject);
    child.once("close", (code) => {
      const selected = stdout.trim();
      if (code === 0 && selected) return resolve(path.resolve(selected));
      if (!selected && (code === 1 || code === 130)) return resolve(null);
      reject(new Error(stderr.trim() || "系统目录选择器不可用"));
    });
  });
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return trimmed;
}

export function loadCatalog(parent: string, defaultBase = "origin/main", catalogPath = path.join(parent, "repos.yaml")): Catalog {
  if (!fs.existsSync(catalogPath)) return { parent, base: defaultBase, repos: [] };

  const lines = fs.readFileSync(catalogPath, "utf8").split(/\r?\n/);
  let catalogParent = parent;
  let base = defaultBase;
  let current: CatalogRepository | null = null;
  const repos: CatalogRepository[] = [];

  for (const rawLine of lines) {
    const line = rawLine.replace(/\s+#.*$/, "");
    if (!line.trim()) continue;
    const rootMatch = line.match(/^(parent|base):\s*(.*)$/);
    if (rootMatch) {
      if (rootMatch[1] === "parent") catalogParent = unquote(rootMatch[2]);
      if (rootMatch[1] === "base") base = unquote(rootMatch[2]);
      continue;
    }
    const repoMatch = line.match(/^\s{2}([^:#][^:]*):\s*$/);
    if (repoMatch) {
      current = {
        alias: unquote(repoMatch[1]),
        path: "",
        subpath: "",
        lastFormBranch: "",
        lastFromMode: "worktree",
      };
      repos.push(current);
      continue;
    }
    const fieldMatch = line.match(/^\s{4}([A-Za-z_]+):\s*(.*)$/);
    if (!current || !fieldMatch) continue;
    const value = unquote(fieldMatch[2]);
    if (fieldMatch[1] === "path") current.path = value;
    if (fieldMatch[1] === "subpath") current.subpath = value;
    if (fieldMatch[1] === "last_form_branch") current.lastFormBranch = value;
    if (fieldMatch[1] === "last_from_mode" && (value === "worktree" || value === "checkout")) {
      current.lastFromMode = value;
    }
  }

  return { parent: catalogParent || parent, base, repos: repos.filter((repo) => repo.alias && repo.path) };
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

export function saveCatalog(catalog: Catalog, catalogPath = path.join(catalog.parent, "repos.yaml")): void {
  const lines = [`parent: ${yamlString(catalog.parent)}`, `base: ${yamlString(catalog.base)}`, "repos:"];
  for (const repo of catalog.repos) {
    lines.push(`  ${repo.alias}:`);
    lines.push(`    path: ${yamlString(repo.path)}`);
    if (repo.subpath) lines.push(`    subpath: ${yamlString(repo.subpath)}`);
    if (repo.lastFormBranch) lines.push(`    last_form_branch: ${yamlString(repo.lastFormBranch)}`);
    lines.push(`    last_from_mode: ${repo.lastFromMode}`);
  }
  fs.mkdirSync(path.dirname(catalogPath), { recursive: true });
  fs.writeFileSync(catalogPath, `${lines.join("\n")}\n`);
}

function stableId(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 20);
}

export function scanWorkspaces(parent: string): WorkspaceRecord[] {
  if (!fs.existsSync(parent)) return [];
  const records: WorkspaceRecord[] = [];
  for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
    if (!entry.isDirectory() || (!entry.name.startsWith("cw-") && !entry.name.startsWith("requirements-"))) continue;
    const expected = path.join(parent, entry.name, `${entry.name}.code-workspace`);
    const fallback = fs.readdirSync(path.join(parent, entry.name)).find((name) => name.endsWith(".code-workspace"));
    const filePath = fs.existsSync(expected) ? expected : fallback ? path.join(parent, entry.name, fallback) : "";
    if (!filePath) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      const settings = parsed.settings ?? {};
      const metadata = Array.isArray(settings["codeWorkspace.repos"]) ? settings["codeWorkspace.repos"] : [];
      const folders = Array.isArray(parsed.folders) ? parsed.folders : [];
      const folderByAlias = new Map(folders.map((folder: { name?: string; path?: string }) => [folder.name ?? "", folder.path ?? ""]));
      const repositories = metadata.map((repo: Record<string, unknown>) => {
        const alias = String(repo.alias ?? "");
        const declaredPath = String(folderByAlias.get(alias) ?? "");
        const folderPath = declaredPath && !path.isAbsolute(declaredPath)
          ? path.resolve(path.dirname(filePath), declaredPath)
          : declaredPath;
        return {
          alias,
          branch: String(repo.branch ?? ""),
          fromBranch: String(repo.from_branch ?? ""),
          fromMode: (repo.from_mode === "checkout" ? "checkout" : "worktree") as RepositoryMode,
          folderPath,
          pathExists: Boolean(folderPath && fs.existsSync(folderPath)),
        };
      });
      const prefix = entry.name.startsWith("cw-") ? "cw-" : "requirements-";
      records.push({
        id: stableId(path.resolve(filePath)),
        slug: String(settings["codeWorkspace.name"] || entry.name.slice(prefix.length)),
        filePath,
        description: String(settings["codeWorkspace.description"] ?? ""),
        mtimeMs: fs.statSync(filePath).mtimeMs,
        requirementId: null,
        repositories,
      });
    } catch {
      // An invalid external workspace is ignored and can be surfaced by diagnostics later.
    }
  }
  return records.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function parseWorkspaceFile(filePath: string): WorkspaceRecord | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const settings = parsed.settings ?? {};
    const folders = Array.isArray(parsed.folders) ? parsed.folders : [];
    const metadata = Array.isArray(settings["codeWorkspace.repos"]) ? settings["codeWorkspace.repos"] : [];
    const metadataByAlias = new Map(metadata.map((repo: Record<string, unknown>) => [String(repo.alias ?? ""), repo]));
    const repositories = folders.map((folder: Record<string, unknown>) => {
      const declaredPath = String(folder.path ?? "");
      const folderPath = path.isAbsolute(declaredPath) ? declaredPath : path.resolve(path.dirname(filePath), declaredPath);
      const alias = String(folder.name || path.basename(folderPath));
      const repo = metadataByAlias.get(alias) ?? {};
      return {
        alias,
        branch: String(repo.branch ?? ""),
        fromBranch: String(repo.from_branch ?? ""),
        fromMode: (repo.from_mode === "checkout" ? "checkout" : "worktree") as RepositoryMode,
        folderPath,
        pathExists: fs.existsSync(folderPath),
      };
    });
    let slug = path.basename(filePath, ".code-workspace");
    if (slug.startsWith("cw-")) slug = slug.slice(3);
    if (slug.startsWith("requirements-")) slug = slug.slice(13);
    return {
      id: stableId(path.resolve(filePath)),
      slug: String(settings["codeWorkspace.name"] || slug),
      filePath: path.resolve(filePath),
      description: String(settings["codeWorkspace.description"] ?? ""),
      mtimeMs: fs.statSync(filePath).mtimeMs,
      requirementId: null,
      repositories,
    };
  } catch {
    return null;
  }
}

export function scanWorkspacePaths(sources: string[], maxDepth = 3): WorkspaceRecord[] {
  const files = new Set<string>();
  const walk = (directory: string, depth: number) => {
    if (depth < 0) return;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === ".workbench" || entry.name === "node_modules") continue;
      const target = path.join(directory, entry.name);
      if (entry.isFile() && entry.name.endsWith(".code-workspace")) files.add(path.resolve(target));
      if (entry.isDirectory()) walk(target, depth - 1);
    }
  };
  for (const source of sources) {
    const resolved = path.resolve(source);
    if (!fs.existsSync(resolved)) continue;
    const stat = fs.statSync(resolved);
    if (stat.isFile() && resolved.endsWith(".code-workspace")) files.add(resolved);
    if (stat.isDirectory()) walk(resolved, maxDepth);
  }
  return [...files].map(parseWorkspaceFile).filter((record): record is WorkspaceRecord => Boolean(record)).sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export { createWorkspace, type WorkspaceInput, type WorkspaceResult } from "./workspace.ts";

function resolveCursorAgent(configuredCommand: string): string {
  if (configuredCommand) return configuredCommand;
  const candidates = [process.env.CWM_CURSOR_AGENT_PATH, path.join(os.homedir(), ".local/bin/cursor-agent"), "/usr/local/bin/cursor-agent", "/opt/homebrew/bin/cursor-agent"].filter((value): value is string => Boolean(value));
  return candidates.find((candidate) => fs.existsSync(candidate)) || "cursor-agent";
}

export function launchIde(workspaceFile: string, ide: Ide, configuredCommand = "", targetKind: "workspace" | "directory" = "workspace"): Promise<void> {
  if (!path.isAbsolute(workspaceFile) || (targetKind === "workspace" && !workspaceFile.endsWith(".code-workspace")) || !fs.existsSync(workspaceFile)) {
    return Promise.reject(new Error("Workspace 文件不存在或路径无效：" + workspaceFile));
  }
  if (targetKind === "directory" && !fs.statSync(workspaceFile).isDirectory()) return Promise.reject(new Error("仓库目录不存在"));
  const workingDirectory = targetKind === "directory" ? workspaceFile : path.dirname(workspaceFile);
  const cliCommands: Partial<Record<Ide, string>> = { "codex-cli": "codex", "cursor-cli": "cursor-agent", "opencode-cli": "opencode", "claudecode-cli": "claude" };
  if (cliCommands[ide]) {
    if (process.platform === "win32") return launchWindowsCli(ide, configuredCommand, cliCommands[ide]!, workingDirectory);
    if (process.platform !== "darwin") return Promise.reject(new Error("系统默认终端启动目前仅接入 macOS 和 Windows"));
    const command = ide === "cursor-cli" ? resolveCursorAgent(configuredCommand) : (configuredCommand || cliCommands[ide]!);
    const quote = (value: string) => "'" + value.replace(/'/g, "'\"'\"'") + "'";
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-launch-"));
    const script = path.join(directory, ide + ".command");
    const shell = process.env.SHELL && path.isAbsolute(process.env.SHELL) ? process.env.SHELL : "/bin/zsh";
    const invocation = "if command -v " + quote(command) + " >/dev/null 2>&1; then exec " + quote(command) + "; else printf '%s\\n' " + quote("Command not found: " + command + ". Configure its path in Workbench settings.") + "; read reply; fi";
    fs.writeFileSync(script, ["#!/bin/sh", "rm -f -- " + quote(script), "rmdir -- " + quote(directory), "unset ELECTRON_RUN_AS_NODE VSCODE_IPC_HOOK_CLI", "cd " + quote(workingDirectory) + " || exit 1", "exec " + quote(shell) + " -ilc " + quote(invocation), ""].join("\n"), { mode: 0o700 });
    return new Promise((resolve, reject) => {
      const child = spawn("/usr/bin/open", [script], { stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      const cleanup = () => { fs.rmSync(script, { force: true }); try { fs.rmdirSync(directory); } catch {} };
      const timer = setTimeout(() => { child.kill(); cleanup(); reject(new Error("启动默认终端超时")); }, 20_000);
      child.stderr?.on("data", (data: Buffer) => { stderr = (stderr + data.toString()).slice(-8000); });
      child.once("error", (error) => { clearTimeout(timer); cleanup(); reject(error); });
      child.once("close", (code) => { clearTimeout(timer); if (code === 0) resolve(); else { cleanup(); reject(new Error("无法启动系统默认终端：" + stderr.trim())); } });
    });
  }
  if (ide === "claude" || ide === "opencode") {
    if (process.platform === "win32") return launchWindowsDesktopApp(ide, workingDirectory);
    if (process.platform !== "darwin") {
      return openPlatformUri((ide === "opencode" ? "opencode://open-project?directory=" : "claude://code/new?folder=") + encodeURIComponent(workingDirectory));
    }
    const url = (ide === "opencode" ? "opencode://open-project?directory=" : "claude://code/new?folder=") + encodeURIComponent(workingDirectory);
    return new Promise((resolve, reject) => {
      const child = spawn("/usr/bin/open", [url], { stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      const timeout = setTimeout(() => { child.kill(); reject(new Error("打开桌面应用超时，请检查应用安装")); }, 20_000);
      child.stderr?.on("data", (data: Buffer) => { stderr = (stderr + data.toString()).slice(-8000); });
      child.once("error", (error) => { clearTimeout(timeout); reject(error); });
      child.once("close", (code) => { clearTimeout(timeout); if (code === 0) resolve(); else reject(new Error("无法打开 " + ide + "，请确认已安装最新版桌面应用：" + stderr.trim())); });
    });
  }
  if (ide === "idea") return launchIntelliJIdea(workingDirectory, configuredCommand);
  const cursorLike = ide === "cursor" || ide === "cursor-agent";
  let command = configuredCommand || (ide === "codex" ? process.env.CWM_CODEX_PATH : cursorLike ? process.env.CWM_CURSOR_PATH : process.env.CWM_VSCODE_PATH) || "";
  if (!command && ide !== "codex" && process.platform === "darwin") {
    const app = cursorLike ? "Cursor.app" : "Visual Studio Code.app";
    const binary = cursorLike ? "cursor" : "code";
    const candidates = [path.join("/Applications", app, "Contents/Resources/app/bin", binary), path.join(os.homedir(), "Applications", app, "Contents/Resources/app/bin", binary)];
    command = candidates.find((candidate) => fs.existsSync(candidate)) || "";
  }
  if (!command && process.platform === "win32" && (cursorLike || ide === "vscode" || ide === "codex")) {
    command = ide === "codex" ? windowsCodexExecutable() : windowsCliShim(cursorLike ? "cursor" : "vscode");
    if (!command) return Promise.reject(new Error("未找到 " + (ide === "codex" ? "Codex" : cursorLike ? "Cursor" : "VS Code") + "。请安装，或在设置中填写启动命令的完整路径"));
  }
  command ||= ide === "codex" ? "codex" : cursorLike ? "cursor" : "code";
  const args = ide === "codex" ? ["app", workingDirectory] : ide === "cursor-agent" ? [workingDirectory] : ["--new-window", workspaceFile];
  if (process.platform === "win32") return spawnIdeCommand(command, args, ide);
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.VSCODE_IPC_HOOK_CLI;
    const child = spawn(command, args, { env, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error("IDE 启动命令超时，请检查应用窗口或设置中的 CLI 路径"));
    }, 20_000);
    child.stderr?.on("data", (data: Buffer) => { stderr = (stderr + data.toString()).slice(-8000); });
    child.once("error", (error) => { clearTimeout(timeout); reject(new Error("无法启动 " + ide + "：" + error.message)); });
    child.once("close", (code) => {
      clearTimeout(timeout);
      if (code === 0) resolve();
      else reject(new Error(ide + " 启动失败（退出码 " + code + "）：" + (stderr.trim() || "请检查 IDE 安装及 CLI 路径")));
    });
  });
}

function quoteWindows(value: string): string {
  if (!/[\s"&|<>^]/.test(value)) return value;
  return "\"" + value.replace(/"/g, "\"\"") + "\"";
}

function windowsCommandAvailable(command: string): boolean {
  if (!command) return false;
  if (path.win32.isAbsolute(command) || command.includes("\\") || command.includes("/")) return fs.existsSync(command);
  const directories = (process.env.PATH || "").split(";").filter(Boolean);
  const extensions = ["", ".exe", ".cmd", ".bat", ".com"];
  return directories.some((directory) => extensions.some((extension) => fs.existsSync(path.join(directory, command + extension))));
}

function windowsProtocolRegistered(scheme: string): boolean {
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

function windowsIdeaExecutable(): string {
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
  return found.sort((left, right) => fs.statSync(right).mtimeMs - fs.statSync(left).mtimeMs)[0] || "";
}

function windowsCodexExecutable(): string {
  const root = path.join(process.env.LOCALAPPDATA || "", "OpenAI", "Codex", "bin");
  if (!fs.existsSync(root)) return "";
  const matches = fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(root, entry.name, "codex.exe"))
    .filter((candidate) => fs.existsSync(candidate))
    .sort((left, right) => fs.statSync(right).mtimeMs - fs.statSync(left).mtimeMs);
  return matches[0] || "";
}

function windowsCliShim(ide: "cursor" | "vscode"): string {
  const local = process.env.LOCALAPPDATA || "";
  const programFiles = process.env.ProgramFiles || "";
  const programFilesX86 = process.env["ProgramFiles(x86)"] || "";
  const candidates = ide === "cursor"
    ? [
      path.join(local, "Programs", "cursor", "resources", "app", "bin", "cursor.cmd"),
      path.join(local, "Programs", "Cursor", "resources", "app", "bin", "cursor.cmd"),
    ]
    : [
      path.join(local, "Programs", "Microsoft VS Code", "bin", "code.cmd"),
      path.join(programFiles, "Microsoft VS Code", "bin", "code.cmd"),
      path.join(programFilesX86, "Microsoft VS Code", "bin", "code.cmd"),
    ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || "";
}

function launchWindowsCli(ide: Ide, configuredCommand: string, fallbackName: string, workingDirectory: string): Promise<void> {
  const fallback = configuredCommand || fallbackName;
  const command = ide === "cursor-cli"
    ? resolveCursorAgent(configuredCommand)
    : ide === "codex-cli" && !configuredCommand
      ? windowsCodexExecutable() || fallback
      : fallback;
  if (!windowsCommandAvailable(command)) return Promise.reject(new Error("未找到 " + (configuredCommand || fallbackName) + "。请安装，或在设置中填写完整路径"));
  const comspec = process.env.ComSpec || "cmd.exe";
  const script = "cd /d " + quoteWindows(workingDirectory) + " && " + quoteWindows(command);
  const child = spawn(comspec, ["/d", "/c", "start", "\"\"", "cmd", "/k", script], { detached: true, stdio: "ignore", windowsHide: false });
  child.once("error", () => {});
  child.unref();
  return Promise.resolve();
}

function launchWindowsDesktopApp(ide: "claude" | "opencode", workingDirectory: string): Promise<void> {
  const url = (ide === "opencode" ? "opencode://open-project?directory=" : "claude://code/new?folder=") + encodeURIComponent(workingDirectory);
  const scheme = ide === "opencode" ? "opencode" : "claude";
  if (!windowsProtocolRegistered(scheme)) return Promise.reject(new Error("未找到 " + (ide === "opencode" ? "OpenCode" : "Claude Code") + " 桌面应用。请先安装，或确认系统已注册对应的打开协议"));
  return spawnIdeCommand(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", "start", "", url], ide);
}

function spawnIdeCommand(command: string, args: string[], label: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.VSCODE_IPC_HOOK_CLI;
    const windowsShim = process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
    const file = windowsShim ? (process.env.ComSpec || "cmd.exe") : command;
    const argv = windowsShim ? ["/d", "/s", "/c", [quoteWindows(command), ...args.map(quoteWindows)].join(" ")] : args;
    const child = spawn(file, argv, { env, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error(label + " 启动命令超时，请检查应用窗口或设置中的 CLI 路径"));
    }, 20_000);
    child.stderr?.on("data", (data: Buffer) => { stderr = (stderr + data.toString()).slice(-8000); });
    child.once("error", (error) => { clearTimeout(timeout); reject(new Error("无法启动 " + label + "：" + error.message)); });
    child.once("close", (code) => {
      clearTimeout(timeout);
      if (code === 0) resolve();
      else reject(new Error(label + " 启动失败（退出码 " + code + "）：" + (stderr.trim() || "请检查 IDE 安装及 CLI 路径")));
    });
  });
}

function toolboxIdeaScript(preferred = ""): string {
  const directory = path.join(os.homedir(), "Library/Application Support/JetBrains/Toolbox/scripts");
  if (!fs.existsSync(directory)) return "";
  const names = fs.readdirSync(directory).filter((name) => /^idea(?:\d+)?$/i.test(name));
  if (preferred) {
    if (names.includes(preferred)) return path.join(directory, preferred);
    if (preferred.toLowerCase() !== "idea") return "";
  }
  const match = names.find((name) => name.toLowerCase() === "idea") || names[0];
  return match ? path.join(directory, match) : "";
}

function launchIntelliJIdea(target: string, configuredCommand = ""): Promise<void> {
  const command = configuredCommand || process.env.CWM_IDEA_PATH || "";
  if (command) {
    if (process.platform === "darwin" && command.endsWith(".app")) {
      return spawnIdeCommand("/usr/bin/open", ["-na", command, "--args", target], "IntelliJ IDEA");
    }
    const resolved = path.isAbsolute(command) ? command : toolboxIdeaScript(command) || command;
    return spawnIdeCommand(resolved, [target], "IntelliJ IDEA");
  }
  if (process.platform === "darwin") {
    const script = toolboxIdeaScript() || ["/usr/local/bin/idea", "/opt/homebrew/bin/idea"].find((candidate) => fs.existsSync(candidate)) || "";
    if (script) return spawnIdeCommand(script, [target], "IntelliJ IDEA");
    const apps = ["IntelliJ IDEA.app", "IntelliJ IDEA CE.app", "IntelliJ IDEA Community Edition.app"];
    const found = apps.flatMap((name) => [path.join("/Applications", name), path.join(os.homedir(), "Applications", name)]).find((candidate) => fs.existsSync(candidate));
    return spawnIdeCommand("/usr/bin/open", ["-na", found || "IntelliJ IDEA.app", "--args", target], "IntelliJ IDEA");
  }
  if (process.platform === "win32") {
    const found = windowsIdeaExecutable();
    if (!found) return Promise.reject(new Error("未找到 IntelliJ IDEA。请安装，或在设置中填写 idea64.exe 的完整路径"));
    return spawnIdeCommand(found, [target], "IntelliJ IDEA");
  }
  return spawnIdeCommand("idea", [target], "IntelliJ IDEA");
}

export function agentCommand(agent: Agent): string | null {
  if (agent === "none") return null;
  return agent === "claude" ? (process.env.CWM_CLAUDE_PATH || "claude") : (process.env.CWM_CODEX_PATH || "codex");
}
