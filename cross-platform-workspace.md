# 跨平台工作台改动

当前产品正式支持 macOS 和 Windows。“本机”指用户当前使用工作台网页的浏览器所在电脑，适用于任意浏览器；运行 API、数据库和后台任务的电脑称为“服务端机器”。本机操作必须真实作用于浏览器所在电脑，两个系统须具备一致的功能与完成标准。Linux 不属于当前正式支持范围。

下文是历史路径兼容改动记录，其中“当前系统”指执行服务进程的系统。保留其他系统路径、登记挂载信息或在服务端打开工具，不代表已实现跨电脑的本机能力。当前跨电脑执行缺口已纳入项目任务，尚未完成双系统验收。

## 路径

Windows 上以 `/` 开头的路径视为 POSIX 绝对路径，macOS 和 Linux 上以盘符开头的路径视为 Windows 绝对路径。这类路径称为外部路径。

- `isForeignAbsolutePath` 判断路径是否属于另一个操作系统。
- `resolvePortablePath` 对外部路径原样返回，只解析当前系统的路径。
- 索引仓库目录时使用 `resolvePortablePath`，不再把 `/Users/...` 解析成当前盘符下的目录。
- 准备仓库来源时，外部路径不算本机目录。没有本机目录、也没有远程地址时，提示先在仓库管理中填写。

## Workspace 展示

数据库里的 `kind` 和 `workspace_file` 仍保存创建时的值。接口返回给页面的类型按当前系统是否能看到目录来决定。

- `localWorkspaceMounted`：`virtual:` 前缀或外部路径为未挂载；当前系统上的路径还要实际存在。
- 已保存为本地、但当前系统未挂载的 Workspace，接口里显示为虚拟，`filePath` 为空。
- 挂载路径是否存在也按当前系统重新计算，不沿用数据库里的 `path_exists`。
- 重新索引时不再删除扫描不到的本地 Workspace。另一个系统上的目录记录会留下来。
- 未挂载时不打开 IDE、不列 Agent 会话，删除时也不去清理那个目录。
- 编辑未挂载的 Workspace 只更新登记信息。若原记录是本地，原挂载路径会保留。
- 「加载到本地」接受当前系统尚未挂载的 Workspace。真正的虚拟记录在加载成功后仍会删除；未挂载的本地记录保留，避免丢掉另一个系统上的路径。

## 打开工具

Windows 上不再直接 `spawn` 一个不在 PATH 里的命令名。`.cmd` 和 `.bat` 通过 `cmd.exe /d /s /c` 启动。

| 工具                         | Windows 上的查找方式                                                     |
| ---------------------------- | ------------------------------------------------------------------------ |
| Cursor、Cursor Agent         | `%LOCALAPPDATA%\Programs\cursor\resources\app\bin\cursor.cmd`            |
| VS Code                      | 用户目录或 Program Files 下的 `code.cmd`                                 |
| Codex、Codex CLI             | `%LOCALAPPDATA%\OpenAI\Codex\bin\<版本>\codex.exe`，取修改时间最新的一份 |
| IntelliJ IDEA                | `Program Files\JetBrains` 或 Toolbox 下的 `idea64.exe`                   |
| Claude Code、OpenCode 桌面版 | 先确认系统注册了 `claude` 或 `opencode` 协议，再用 `start` 打开          |
| 其余 CLI                     | 在 PATH 或已解析出的绝对路径中查找，找到后用新的 `cmd /k` 窗口运行       |

未找到时返回明确的安装或设置路径提示。Linux 上的终端和桌面协议启动仍未接入。

## 开发页会话

Vite 把字符串形式的代理默认改写成目标 Host。本地服务要求请求的 Origin 与 Host 一致，因此开发页 `http://127.0.0.1:4173` 无法建立会话。`apps/web/vite.config.ts` 将 `/api` 代理设为 `changeOrigin: false`，保留页面的 Host。

## 各文件代码改动

### `packages/runtime/src/index.ts`

```diff
diff --git a/packages/runtime/src/index.ts b/packages/runtime/src/index.ts
index dfe8896..69ed341 100644
--- a/packages/runtime/src/index.ts
+++ b/packages/runtime/src/index.ts
@@ -1,5 +1,5 @@
 import { createHash } from "node:crypto";
-import { spawn } from "node:child_process";
+import { execFileSync, spawn } from "node:child_process";
 import fs from "node:fs";
 import os from "node:os";
 import path from "node:path";
@@ -26,6 +26,29 @@ export interface WorkbenchSettings {
   tools: { vscode: string; cursor: string; idea: string; claude: string; codex: string; cursorCli: string; opencode: string };
 }

+const WINDOWS_ABSOLUTE = /^[A-Za-z]:[\\/]/;
+
+export function isForeignAbsolutePath(stored: string): boolean {
+  if (!stored) return false;
+  const windows = WINDOWS_ABSOLUTE.test(stored) || stored.startsWith("\\\\");
+  const posix = stored.startsWith("/") && !stored.startsWith("//");
+  return process.platform === "win32" ? posix : windows;
+}
+
+export function resolvePortablePath(stored: string): string {
+  if (!stored || isForeignAbsolutePath(stored)) return stored;
+  return path.resolve(stored);
+}
+
+export function localWorkspaceMounted(workspaceFile: string): boolean {
+  if (!workspaceFile || workspaceFile.startsWith("virtual:") || isForeignAbsolutePath(workspaceFile)) return false;
+  try {
+    return fs.existsSync(workspaceFile);
+  } catch {
+    return false;
+  }
+}
+
 export function defaultWorkbenchSettingsFile(home = os.homedir()): string {
   return path.join(home, ".code-workspace-manager", "settings.json");
 }
@@ -315,7 +338,19 @@ export function launchIde(workspaceFile: string, ide: Ide, configuredCommand = "
   const workingDirectory = targetKind === "directory" ? workspaceFile : path.dirname(workspaceFile);
   const cliCommands: Partial<Record<Ide, string>> = { "codex-cli": "codex", "cursor-cli": "cursor-agent", "opencode-cli": "opencode", "claudecode-cli": "claude" };
   if (cliCommands[ide]) {
-    if (process.platform !== "darwin") return Promise.reject(new Error("系统默认终端启动目前仅接入 macOS"));
+    if (process.platform === "win32") {
+      const fallback = configuredCommand || cliCommands[ide]!;
+      const command = ide === "cursor-cli"
+        ? resolveCursorAgent(configuredCommand)
+        : ide === "codex-cli" && !configuredCommand
+          ? windowsCodexExecutable() || fallback
+          : fallback;
+      if (!windowsCommandAvailable(command)) return Promise.reject(new Error("未找到 " + (configuredCommand || cliCommands[ide]) + "。请安装，或在设置中填写完整路径"));
+      const comspec = process.env.ComSpec || "cmd.exe";
+      const script = "cd /d " + quoteWindows(workingDirectory) + " && " + quoteWindows(command);
+      return spawnIdeCommand(comspec, ["/d", "/s", "/c", "start", quoteWindows(ide), "cmd", "/k", script], ide);
+    }
+    if (process.platform !== "darwin") return Promise.reject(new Error("系统默认终端启动目前仅接入 macOS 和 Windows"));
     const command = ide === "cursor-cli" ? resolveCursorAgent(configuredCommand) : (configuredCommand || cliCommands[ide]!);
     const quote = (value: string) => "'" + value.replace(/'/g, "'\"'\"'") + "'";
     const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-launch-"));
@@ -334,8 +369,13 @@ export function launchIde(workspaceFile: string, ide: Ide, configuredCommand = "
     });
   }
   if (ide === "claude" || ide === "opencode") {
-    if (process.platform !== "darwin") return Promise.reject(new Error("桌面应用启动目前仅接入 macOS"));
     const url = (ide === "opencode" ? "opencode://open-project?directory=" : "claude://code/new?folder=") + encodeURIComponent(workingDirectory);
+    if (process.platform === "win32") {
+      const scheme = ide === "opencode" ? "opencode" : "claude";
+      if (!windowsProtocolRegistered(scheme)) return Promise.reject(new Error("未找到 " + (ide === "opencode" ? "OpenCode" : "Claude Code") + " 桌面应用。请先安装，或确认系统已注册对应的打开协议"));
+      return spawnIdeCommand(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", "start", "", url], ide);
+    }
+    if (process.platform !== "darwin") return Promise.reject(new Error("桌面应用启动目前仅接入 macOS 和 Windows"));
     return new Promise((resolve, reject) => {
       const child = spawn("/usr/bin/open", [url], { stdio: ["ignore", "ignore", "pipe"] });
       let stderr = "";
@@ -354,26 +394,85 @@ export function launchIde(workspaceFile: string, ide: Ide, configuredCommand = "
     const candidates = [path.join("/Applications", app, "Contents/Resources/app/bin", binary), path.join(os.homedir(), "Applications", app, "Contents/Resources/app/bin", binary)];
     command = candidates.find((candidate) => fs.existsSync(candidate)) || "";
   }
+  if (!command && process.platform === "win32" && (cursorLike || ide === "vscode" || ide === "codex")) {
+    command = ide === "codex" ? windowsCodexExecutable() : windowsCliShim(cursorLike ? "cursor" : "vscode");
+    if (!command) return Promise.reject(new Error("未找到 " + (ide === "codex" ? "Codex" : cursorLike ? "Cursor" : "VS Code") + "。请安装，或在设置中填写启动命令的完整路径"));
+  }
   command ||= ide === "codex" ? "codex" : cursorLike ? "cursor" : "code";
   const args = ide === "codex" ? ["app", workingDirectory] : ide === "cursor-agent" ? [workingDirectory] : ["--new-window", workspaceFile];
-  return new Promise((resolve, reject) => {
-    const env = { ...process.env };
-    delete env.ELECTRON_RUN_AS_NODE;
-    delete env.VSCODE_IPC_HOOK_CLI;
-    const child = spawn(command, args, { env, stdio: ["ignore", "ignore", "pipe"] });
-    let stderr = "";
-    const timeout = setTimeout(() => {
-      child.kill();
-      reject(new Error("IDE 启动命令超时，请检查应用窗口或设置中的 CLI 路径"));
-    }, 20_000);
-    child.stderr?.on("data", (data: Buffer) => { stderr = (stderr + data.toString()).slice(-8000); });
-    child.once("error", (error) => { clearTimeout(timeout); reject(new Error("无法启动 " + ide + "：" + error.message)); });
-    child.once("close", (code) => {
-      clearTimeout(timeout);
-      if (code === 0) resolve();
-      else reject(new Error(ide + " 启动失败（退出码 " + code + "）：" + (stderr.trim() || "请检查 IDE 安装及 CLI 路径")));
-    });
-  });
+  return spawnIdeCommand(command, args, ide);
+}
+
+function quoteWindows(value: string): string {
+  if (!/[\s"&|<>^]/.test(value)) return value;
+  return "\"" + value.replace(/"/g, "\"\"") + "\"";
+}
+
+function windowsCommandAvailable(command: string): boolean {
+  if (!command) return false;
+  if (path.win32.isAbsolute(command) || command.includes("\\") || command.includes("/")) return fs.existsSync(command);
+  const directories = (process.env.PATH || "").split(";").filter(Boolean);
+  const extensions = ["", ".exe", ".cmd", ".bat", ".com"];
+  return directories.some((directory) => extensions.some((extension) => fs.existsSync(path.join(directory, command + extension))));
+}
+
+function windowsProtocolRegistered(scheme: string): boolean {
+  for (const root of ["HKCU\\Software\\Classes\\", "HKLM\\Software\\Classes\\"]) {
+    try {
+      execFileSync("reg", ["query", root + scheme], { stdio: "ignore" });
+      return true;
+    } catch {
+      // Try the next registry hive.
+    }
+  }
+  return false;
+}
+
+function windowsIdeaExecutable(): string {
+  const roots = [
+    path.join(process.env.ProgramFiles || "", "JetBrains"),
+    path.join(process.env["ProgramFiles(x86)"] || "", "JetBrains"),
+    path.join(process.env.LOCALAPPDATA || "", "JetBrains", "Toolbox", "apps"),
+  ];
+  const found: string[] = [];
+  const walk = (directory: string, depth: number) => {
+    if (depth < 0 || !fs.existsSync(directory)) return;
+    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
+      const target = path.join(directory, entry.name);
+      if (entry.isFile() && /^idea64\.exe$/i.test(entry.name)) found.push(target);
+      else if (entry.isDirectory()) walk(target, depth - 1);
+    }
+  };
+  for (const root of roots) walk(root, 5);
+  return found.sort((left, right) => fs.statSync(right).mtimeMs - fs.statSync(left).mtimeMs)[0] || "";
+}
+
+function windowsCodexExecutable(): string {
+  const root = path.join(process.env.LOCALAPPDATA || "", "OpenAI", "Codex", "bin");
+  if (!fs.existsSync(root)) return "";
+  const matches = fs.readdirSync(root, { withFileTypes: true })
+    .filter((entry) => entry.isDirectory())
+    .map((entry) => path.join(root, entry.name, "codex.exe"))
+    .filter((candidate) => fs.existsSync(candidate))
+    .sort((left, right) => fs.statSync(right).mtimeMs - fs.statSync(left).mtimeMs);
+  return matches[0] || "";
+}
+
+function windowsCliShim(ide: "cursor" | "vscode"): string {
+  const local = process.env.LOCALAPPDATA || "";
+  const programFiles = process.env.ProgramFiles || "";
+  const programFilesX86 = process.env["ProgramFiles(x86)"] || "";
+  const candidates = ide === "cursor"
+    ? [
+      path.join(local, "Programs", "cursor", "resources", "app", "bin", "cursor.cmd"),
+      path.join(local, "Programs", "Cursor", "resources", "app", "bin", "cursor.cmd"),
+    ]
+    : [
+      path.join(local, "Programs", "Microsoft VS Code", "bin", "code.cmd"),
+      path.join(programFiles, "Microsoft VS Code", "bin", "code.cmd"),
+      path.join(programFilesX86, "Microsoft VS Code", "bin", "code.cmd"),
+    ];
+  return candidates.find((candidate) => fs.existsSync(candidate)) || "";
 }

 function spawnIdeCommand(command: string, args: string[], label: string): Promise<void> {
@@ -381,7 +480,10 @@ function spawnIdeCommand(command: string, args: string[], label: string): Promis
     const env = { ...process.env };
     delete env.ELECTRON_RUN_AS_NODE;
     delete env.VSCODE_IPC_HOOK_CLI;
-    const child = spawn(command, args, { env, stdio: ["ignore", "ignore", "pipe"] });
+    const windowsShim = process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
+    const file = windowsShim ? (process.env.ComSpec || "cmd.exe") : command;
+    const argv = windowsShim ? ["/d", "/s", "/c", [quoteWindows(command), ...args.map(quoteWindows)].join(" ")] : args;
+    const child = spawn(file, argv, { env, stdio: ["ignore", "ignore", "pipe"] });
     let stderr = "";
     const timeout = setTimeout(() => {
       child.kill();
@@ -425,6 +527,11 @@ function launchIntelliJIdea(target: string, configuredCommand = ""): Promise<voi
     const found = apps.flatMap((name) => [path.join("/Applications", name), path.join(os.homedir(), "Applications", name)]).find((candidate) => fs.existsSync(candidate));
     return spawnIdeCommand("/usr/bin/open", ["-na", found || "IntelliJ IDEA.app", "--args", target], "IntelliJ IDEA");
   }
+  if (process.platform === "win32") {
+    const found = windowsIdeaExecutable();
+    if (!found) return Promise.reject(new Error("未找到 IntelliJ IDEA。请安装，或在设置中填写 idea64.exe 的完整路径"));
+    return spawnIdeCommand(found, [target], "IntelliJ IDEA");
+  }
   return spawnIdeCommand("idea", [target], "IntelliJ IDEA");
 }
```

### `apps/app-server/src/context.ts`

```diff
diff --git a/apps/app-server/src/context.ts b/apps/app-server/src/context.ts
index 8012619..7d958fa 100644
--- a/apps/app-server/src/context.ts
+++ b/apps/app-server/src/context.ts
@@ -5,6 +5,7 @@ import fs from "node:fs";
 import path from "node:path";
 import chokidar, { type FSWatcher } from "chokidar";
 import {
+  resolvePortablePath,
   scanWorkspaces,
   scanWorkspacePaths,
 } from "@code-workspace/runtime";
@@ -72,13 +73,14 @@ export async function createWorkbenchContext(
       db.transaction(() => {
         const timestamp = now();
         for (const repo of catalog.repos) {
-          const repositoryId = idFor(`${repo.alias}\0${path.resolve(repo.path)}`);
+          const repoPath = resolvePortablePath(repo.path);
+          const repositoryId = idFor(`${repo.alias}\0${repoPath}`);
           db.prepare(`
             INSERT INTO repositories(id, alias, canonical_path, subpath, source_hash, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(alias) DO UPDATE SET canonical_path=excluded.canonical_path,
               subpath=excluded.subpath, source_hash=excluded.source_hash, updated_at=excluded.updated_at
-          `).run(repositoryId, repo.alias, path.resolve(repo.path), repo.subpath, idFor(JSON.stringify(repo)), timestamp);
+          `).run(repositoryId, repo.alias, repoPath, repo.subpath, idFor(JSON.stringify(repo)), timestamp);
         }
         for (const workspace of workspaces) {
           db.prepare(`
@@ -109,13 +111,7 @@ export async function createWorkbenchContext(
             db.prepare("INSERT INTO workspace_repositories(workspace_id, repository_id, mount_alias, folder_path, branch, from_ref, mode, path_exists, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(workspace.id, repository.id, mounted.alias, folderPath, mounted.branch || "", mounted.fromBranch || "", mounted.fromMode || "worktree", mounted.pathExists ? 1 : 0, index);
           });
         }
-        if (workspaces.length) {
-          const placeholders = workspaces.map(() => "?").join(",");
-          db.prepare(`DELETE FROM workspaces WHERE kind = 'local' AND id NOT IN (${placeholders})`)
-            .run(...workspaces.map((workspace) => workspace.id));
-        } else {
-          db.prepare("DELETE FROM workspaces WHERE kind = 'local'").run();
-        }
+        // Keep local rows the current platform cannot see. Another OS may still have the directory.
       })();
       return { catalog, workspaces };
     };
```

### `apps/app-server/src/server.ts`

```diff
diff --git a/apps/app-server/src/server.ts b/apps/app-server/src/server.ts
index 9864593..f3d8d6c 100644
--- a/apps/app-server/src/server.ts
+++ b/apps/app-server/src/server.ts
@@ -20,7 +20,9 @@ import cookie from "@fastify/cookie";
 import fastifyStatic from "@fastify/static";
 import { auditVersion, validateWorkspaceSlug } from "@code-workspace/core";
 import {
+  isForeignAbsolutePath,
   launchIde,
+  localWorkspaceMounted,
   openDirectoryPicker,
   createWorkspace,
 } from "@code-workspace/runtime";
@@ -97,7 +99,8 @@ function parseSelectedRepositories(db: WorkbenchDatabase, selected: Array<{ repo
     const fromRef = (item.fromRef || "").trim();
     const subpath = (item.subpath || "").trim();
     if (!repo || !validGitRef(branch) || (fromRef && !validGitRef(fromRef)) || !["worktree", "checkout"].includes(mode) || subpath.split(/[\\/]/).includes("..") || path.isAbsolute(subpath) || path.win32.isAbsolute(subpath) || subpath.includes("\0")) return { error: "请选择有效仓库、分支、From 和相对 Subpath" };
-    if ((!repo.path || !fs.existsSync(String(repo.path))) && !String(repo.remoteUrl || "").trim()) return { error: "部分仓库没有本地来源，也没有远程地址" };
+    const repoPath = String(repo.path || "");
+    if ((!repoPath || isForeignAbsolutePath(repoPath) || !fs.existsSync(repoPath)) && !String(repo.remoteUrl || "").trim()) return { error: "部分仓库在当前系统没有本地目录，也没有远程地址。请先在仓库管理中填写本机路径或远程地址" };
     repositories.push({ ...repo, repositoryId: item.repositoryId, branch, fromRef, mode, subpath });
   }
   return { repositories };
@@ -108,23 +111,27 @@ function requirementBindError(db: WorkbenchDatabase, requirementId: string) {
   if (archiveState(db, "requirements", requirementId)) return { status: 409, error: "已归档需求不能关联" };
 }

+function presentedWorkspace(kind: string, workspaceFile: string): { kind: "local" | "virtual"; filePath: string } {
+  const mounted = kind === "local" && localWorkspaceMounted(workspaceFile);
+  return { kind: mounted ? "local" : "virtual", filePath: mounted ? workspaceFile : "" };
+}
+
 function requirementWorkspaceList(db: WorkbenchDatabase, requirementId: string) {
   return (db.prepare("SELECT * FROM workspaces WHERE requirement_id = ? ORDER BY kind = 'virtual', slug").all(requirementId) as JsonObject[]).map((workspace) => ({
     id: workspace.id,
     archivedAt: archiveState(db, "workspaces", String(workspace.id)),
     slug: workspace.slug,
     description: String(workspace.description || ""),
-    filePath: workspace.kind === "virtual" ? "" : workspace.workspace_file,
-    kind: workspace.kind,
+    ...presentedWorkspace(String(workspace.kind), String(workspace.workspace_file || "")),
     repositories: workspaceRepositories(db, String(workspace.id)),
   }));
 }

 function attachRequirementWorkspaces<T extends JsonObject>(db: WorkbenchDatabase, rows: T[]) {
   const grouped = new Map<string, Array<{ id: string; slug: string; kind: string }>>();
-  for (const link of db.prepare("SELECT id, requirement_id AS requirementId, slug, kind FROM workspaces WHERE requirement_id IS NOT NULL ORDER BY kind = 'virtual', slug").all() as Array<{ id: string; requirementId: string; slug: string; kind: string }>) {
+  for (const link of db.prepare("SELECT id, requirement_id AS requirementId, slug, kind, workspace_file AS workspaceFile FROM workspaces WHERE requirement_id IS NOT NULL ORDER BY kind = 'virtual', slug").all() as Array<{ id: string; requirementId: string; slug: string; kind: string; workspaceFile: string }>) {
     const links = grouped.get(link.requirementId) ?? [];
-    links.push({ id: link.id, slug: link.slug, kind: link.kind });
+    links.push({ id: link.id, slug: link.slug, kind: presentedWorkspace(link.kind, link.workspaceFile).kind });
     grouped.set(link.requirementId, links);
   }
   return rows.map((row) => {
@@ -180,14 +187,18 @@ function requirementDetail(db: WorkbenchDatabase, id: string): JsonObject | unde
 function workspaceAgentSessions(db: WorkbenchDatabase, id: string): { linked: boolean; sessions: AgentSessionRecord[] } | { error: { status: number; body: { error: string } } } {
   const row = db.prepare("SELECT kind, workspace_file FROM workspaces WHERE id = ?").get(id) as { kind: string; workspace_file: string } | undefined;
   if (!row) return { error: { status: 404, body: { error: "Workspace 不存在" } } };
-  if (row.kind === "virtual" || !row.workspace_file) return { linked: false, sessions: [] };
+  if (!localWorkspaceMounted(row.workspace_file)) return { linked: false, sessions: [] };
   const mounts = db.prepare("SELECT folder_path FROM workspace_repositories WHERE workspace_id = ?").all(id) as Array<{ folder_path: string }>;
   return { linked: true, sessions: listAgentSessions(os.homedir(), { containerDir: path.dirname(row.workspace_file), workspaceFile: row.workspace_file, mountPaths: mounts.map((mount) => mount.folder_path) }) };
 }

 function workspaceRepositories(db: WorkbenchDatabase, workspaceId: string): JsonObject[] {
   return (db.prepare("SELECT repository_id AS repositoryId, mount_alias AS alias, folder_path AS folderPath, branch, from_ref AS fromBranch, mode AS fromMode, path_exists AS pathExists FROM workspace_repositories WHERE workspace_id = ? ORDER BY sort_order").all(workspaceId) as JsonObject[])
-    .map((repo) => ({ ...repo, pathExists: Boolean(repo.pathExists) }));
+    .map((repo) => {
+      const folderPath = String(repo.folderPath || "");
+      const pathExists = Boolean(folderPath) && !isForeignAbsolutePath(folderPath) && fs.existsSync(folderPath);
+      return { ...repo, pathExists };
+    });
 }

 function validReleaseDate(value: unknown): boolean {
@@ -448,8 +459,7 @@ export async function buildServer(options: ServerOptions): Promise<FastifyInstan
       id: row.id,
       archivedAt: archiveState(db, "workspaces", String(row.id)),
       slug: row.slug,
-      filePath: row.kind === "virtual" ? "" : row.workspace_file,
-      kind: row.kind,
+      ...presentedWorkspace(String(row.kind), String(row.workspace_file || "")),
       description: row.description,
       mtimeMs: row.mtime,
       requirementId: row.requirement_id,
@@ -533,8 +543,7 @@ export async function buildServer(options: ServerOptions): Promise<FastifyInstan
       id: row.id,
       archivedAt: archiveState(db, "workspaces", String(row.id)),
       slug: row.slug,
-      filePath: row.kind === "virtual" ? "" : row.workspace_file,
-      kind: row.kind,
+      ...presentedWorkspace(String(row.kind), String(row.workspace_file || "")),
       description: row.description,
       mtimeMs: row.mtime,
       requirementId: row.requirement_id,
@@ -868,9 +877,9 @@ export async function buildServer(options: ServerOptions): Promise<FastifyInstan
     const requirement = requirementDetail(db, id) as JsonObject | undefined;
     if (!requirement) return reply.code(404).send({ error: "需求不存在" });
     const body = request.body as { materialize?: boolean; sourceWorkspaceId?: string; slug?: string; description?: string; repositories?: Array<{ repositoryId: string; branch: string; fromRef?: string; mode?: RepositoryMode; subpath?: string }> };
-    const linked = db.prepare("SELECT id, slug, kind FROM workspaces WHERE requirement_id = ?").all(id) as Array<{ id: string; slug: string; kind: string }>;
-    const source = body.sourceWorkspaceId ? linked.find((item) => item.id === body.sourceWorkspaceId) : body.materialize ? linked.find((item) => item.kind === "virtual") : undefined;
-    if (body.materialize && (!source || source.kind !== "virtual")) return reply.code(409).send({ error: "请选择要加载的虚拟 Workspace" });
+    const linked = db.prepare("SELECT id, slug, kind, workspace_file FROM workspaces WHERE requirement_id = ?").all(id) as Array<{ id: string; slug: string; kind: string; workspace_file: string }>;
+    const source = body.sourceWorkspaceId ? linked.find((item) => item.id === body.sourceWorkspaceId) : body.materialize ? linked.find((item) => !localWorkspaceMounted(item.workspace_file)) : undefined;
+    if (body.materialize && (!source || localWorkspaceMounted(source.workspace_file))) return reply.code(409).send({ error: "请选择当前系统尚未挂载的 Workspace" });
     const slug = String(body.slug || source?.slug || String(requirement.key).toLowerCase());
     if (!validateWorkspaceSlug(slug)) return reply.code(400).send({ error: "Workspace slug 无效" });
     let repositories = requirement.repositories as Array<JsonObject>;
@@ -891,7 +900,11 @@ export async function buildServer(options: ServerOptions): Promise<FastifyInstan
     if (!repositories.length) return reply.code(400).send({ error: "创建 Workspace 前至少关联一个仓库" });
     const occupied = db.prepare("SELECT id, requirement_id FROM workspaces WHERE slug = ?").get(slug) as { id: string; requirement_id: string | null } | undefined;
     if (occupied && occupied.id !== source?.id) return reply.code(409).send({ error: occupied.requirement_id && occupied.requirement_id !== id ? "该 Workspace 已关联其他需求" : "该 Workspace 名称已存在，请换一个名称" });
-    if (repositories.some((repo) => (!repo.path || !fs.existsSync(String(repo.path))) && !String(repo.remoteUrl || "").trim())) return reply.code(400).send({ error: "部分仓库没有本地来源，也没有远程地址" });
+    if (repositories.some((repo) => {
+      const repoPath = String(repo.path || "");
+      const available = Boolean(repoPath) && !isForeignAbsolutePath(repoPath) && fs.existsSync(repoPath);
+      return !available && !String(repo.remoteUrl || "").trim();
+    })) return reply.code(400).send({ error: "部分仓库在当前系统没有本地目录，也没有远程地址。请先在仓库管理中填写本机路径或远程地址" });
     const materialize = body.materialize === true;
     const targetDirectory = path.join(parent, "cw-" + slug);
     if (materialize && fs.existsSync(targetDirectory)) return reply.code(409).send({ error: "目标目录已存在，请换一个 Workspace 名称，避免覆盖现有资源" });
@@ -943,10 +956,12 @@ export async function buildServer(options: ServerOptions): Promise<FastifyInstan
           for (const repo of repositories) db.prepare("INSERT INTO requirement_repositories(requirement_id, repository_id, branch, from_ref, mode, subpath) VALUES (?, ?, ?, ?, ?, ?)").run(id, repo.repositoryId, repo.branch, repo.fromRef || "", repo.mode || "worktree", repo.subpath || "");
         }
         if (materialize && source) {
-          const current = db.prepare("SELECT requirement_id, kind FROM workspaces WHERE id = ?").get(source.id) as JsonObject | undefined;
-          if (!current || current.kind !== "virtual" || current.requirement_id !== id) throw new Error("虚拟 Workspace 关联已变化，请重新绑定生成的本地 Workspace");
-          db.prepare("DELETE FROM workspace_repositories WHERE workspace_id = ?").run(source.id);
-          db.prepare("DELETE FROM workspaces WHERE id = ?").run(source.id);
+          const current = db.prepare("SELECT requirement_id, kind, workspace_file FROM workspaces WHERE id = ?").get(source.id) as JsonObject | undefined;
+          if (!current || current.requirement_id !== id || localWorkspaceMounted(String(current.workspace_file || ""))) throw new Error("虚拟 Workspace 关联已变化，请重新绑定生成的本地 Workspace");
+          if (current.kind === "virtual") {
+            db.prepare("DELETE FROM workspace_repositories WHERE workspace_id = ?").run(source.id);
+            db.prepare("DELETE FROM workspaces WHERE id = ?").run(source.id);
+          }
         }
         db.prepare("UPDATE workspaces SET requirement_id = ? WHERE id = ?").run(id, indexed.id);
       })();
@@ -1048,7 +1063,7 @@ export async function buildServer(options: ServerOptions): Promise<FastifyInstan
     if (body.agent !== "none") return reply.code(400).send({ error: "请直接选择独立工具打开项目", code: "AGENT_COMPANION_REMOVED" });
     const workspace = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(body.workspaceId) as JsonObject | undefined;
     if (!workspace) return reply.code(404).send({ error: "Workspace 不存在" });
-    if (workspace.kind === "virtual") return reply.code(409).send({ error: "虚拟 Workspace 仅记录仓库与分支，没有本地文件可打开", code: "VIRTUAL_WORKSPACE" });
+    if (!localWorkspaceMounted(String(workspace.workspace_file || ""))) return reply.code(409).send({ error: "虚拟 Workspace 仅记录仓库与分支，没有本地文件可打开", code: "VIRTUAL_WORKSPACE" });
     if (body.mountIndex !== undefined) {
       if (!Number.isInteger(body.mountIndex) || body.mountIndex < 0 || body.agent !== "none") return reply.code(400).send({ error: "仓库打开参数无效" });
       const mount = db.prepare("SELECT folder_path FROM workspace_repositories WHERE workspace_id = ? AND sort_order = ?").get(body.workspaceId, body.mountIndex) as { folder_path: string } | undefined;
```

### `apps/app-server/src/repository-source.ts`

```diff
diff --git a/apps/app-server/src/repository-source.ts b/apps/app-server/src/repository-source.ts
index 4d9394f..bc3484e 100644
--- a/apps/app-server/src/repository-source.ts
+++ b/apps/app-server/src/repository-source.ts
@@ -1,6 +1,7 @@
 import { execFile } from "node:child_process";
 import fs from "node:fs";
 import path from "node:path";
+import { isForeignAbsolutePath } from "@code-workspace/runtime";

 function git(args: string[], cwd?: string): Promise<string> {
   const command = cwd ? ["-C", cwd, ...args] : args;
@@ -22,7 +23,7 @@ function cloneable(value: string) {
 /** Use the configured directory, or clone the remote into the workbench cache. */
 export async function ensureRepositorySource(parent: string, repo: { id: string; alias: string; path?: string | null; remoteUrl?: string | null }, log: (line: string) => void): Promise<string> {
   const local = String(repo.path || "").trim();
-  if (local && fs.existsSync(local)) return local;
+  if (local && !isForeignAbsolutePath(local) && fs.existsSync(local)) return local;
   const remote = String(repo.remoteUrl || "").trim();
   if (!cloneable(remote) || !/^[A-Za-z0-9._-]+$/.test(repo.id)) throw new Error(repo.alias + " 没有可用的本地来源或远程地址");
   const cache = path.join(parent, ".workbench", "remote-sources", repo.id);
```

### `apps/app-server/src/workspace-edit.ts`

```diff
diff --git a/apps/app-server/src/workspace-edit.ts b/apps/app-server/src/workspace-edit.ts
index 7e67f15..b7f83f6 100644
--- a/apps/app-server/src/workspace-edit.ts
+++ b/apps/app-server/src/workspace-edit.ts
@@ -3,6 +3,7 @@ import { randomUUID } from "node:crypto";
 import fs from "node:fs";
 import path from "node:path";
 import type { FastifyInstance } from "fastify";
+import { localWorkspaceMounted } from "@code-workspace/runtime";
 import { createWorkspace } from "@code-workspace/runtime";
 import { ensureRepositorySource } from "./repository-source.ts";
 import type { RepositoryMode } from "@code-workspace/contracts";
@@ -26,7 +27,8 @@ export function registerWorkspaceEditing(app: FastifyInstance, contexts: Workben
     const workspace = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as { workspace_file: string; kind: string; requirement_id: string | null; slug: string; description: string } | undefined;
     if (!workspace) return reply.code(404).send({ error: "Workspace 不存在" });
     const body = request.body as { repositories?: Selection[]; slug?: string; description?: string };
-    if (body?.slug !== undefined && (typeof body.slug !== "string" || (workspace.kind === "virtual" ? !body.slug.trim() || body.slug.trim().length > 80 : !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(body.slug.trim())))) return reply.code(400).send({ error: "Workspace 名称格式无效" });
+    const recordOnly = !localWorkspaceMounted(workspace.workspace_file);
+    if (body?.slug !== undefined && (typeof body.slug !== "string" || (recordOnly ? !body.slug.trim() || body.slug.trim().length > 80 : !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(body.slug.trim())))) return reply.code(400).send({ error: "Workspace 名称格式无效" });
     if (body?.description !== undefined && typeof body.description !== "string") return reply.code(400).send({ error: "Workspace 描述格式无效" });
     if (!Array.isArray(body?.repositories) || body.repositories.length > 100 || new Set(body.repositories.map((r) => r?.repositoryId)).size !== body.repositories.length) return reply.code(400).send({ error: "仓库清单无效或重复" });
     const busy = db.prepare("SELECT id FROM jobs WHERE state IN ('pending', 'running') AND (json_extract(input_json, '$.workspaceId') = ? OR (? IS NOT NULL AND json_extract(input_json, '$.requirementId') = ?))").get(id, workspace.requirement_id, workspace.requirement_id);
@@ -44,14 +46,15 @@ export function registerWorkspaceEditing(app: FastifyInstance, contexts: Workben
       const mount = mounts.find((m) => m.repository_id === repo.id);
       selected.push({ ...item, branch: item.branch.trim(), repo, mount });
     }
-    if (workspace.kind === "virtual") {
+    if (recordOnly) {
       const jobId = queue.create("workspace.update", { workspaceId: id, requirementId: workspace.requirement_id }, async (log) => {
         db.transaction(() => {
-          const current = db.prepare("SELECT kind FROM workspaces WHERE id = ?").get(id) as { kind: string } | undefined;
-          if (current?.kind !== "virtual") throw new Error("Workspace 状态已变化，请刷新后重试");
+          const current = db.prepare("SELECT workspace_file FROM workspaces WHERE id = ?").get(id) as { workspace_file: string } | undefined;
+          if (!current || localWorkspaceMounted(current.workspace_file)) throw new Error("Workspace 状态已变化，请刷新后重试");
           db.prepare("DELETE FROM workspace_repositories WHERE workspace_id = ?").run(id);
           selected.forEach((item, index) => {
-            db.prepare("INSERT INTO workspace_repositories(workspace_id, repository_id, mount_alias, folder_path, branch, from_ref, mode, path_exists, sort_order) VALUES (?, ?, ?, '', ?, ?, ?, 0, ?)").run(id, item.repo.id, item.repo.alias, item.branch, item.fromRef?.trim() || "", item.mode || "worktree", index);
+            const folderPath = workspace.kind === "local" ? item.mount?.folder_path || "" : "";
+            db.prepare("INSERT INTO workspace_repositories(workspace_id, repository_id, mount_alias, folder_path, branch, from_ref, mode, path_exists, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)").run(id, item.repo.id, item.repo.alias, folderPath, item.branch, item.fromRef?.trim() || "", item.mode || "worktree", index);
           });
           db.prepare("UPDATE workspaces SET slug = ?, description = ?, mtime = ?, updated_at = ? WHERE id = ?").run(body.slug?.trim() ?? workspace.slug, body.description ?? workspace.description, Date.now(), new Date().toISOString(), id);
         })();
```

### `apps/app-server/src/workspace-delete.ts`

```diff
diff --git a/apps/app-server/src/workspace-delete.ts b/apps/app-server/src/workspace-delete.ts
index e216c4f..6a5d44e 100644
--- a/apps/app-server/src/workspace-delete.ts
+++ b/apps/app-server/src/workspace-delete.ts
@@ -2,6 +2,7 @@ import fs from "node:fs";
 import path from "node:path";
 import { execFileSync } from "node:child_process";
 import type { FastifyInstance } from "fastify";
+import { localWorkspaceMounted } from "@code-workspace/runtime";
 import type { WorkbenchContextManager } from "./context.ts";

 const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 15000, maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }).trim();
@@ -18,7 +19,7 @@ export function registerWorkspaceDeletion(app: FastifyInstance, contexts: Workbe
     const discardChanges = (request.body as { discardChanges?: unknown }).discardChanges === true;
     if (db.prepare("SELECT id FROM jobs WHERE state IN ('pending','running') LIMIT 1").get()) return reply.code(409).send({ error: "请等待后台任务结束后再删除" });
     try {
-      if (row.kind !== "virtual") {
+      if (localWorkspaceMounted(row.workspace_file)) {
         const parent = fs.realpathSync(context.parent);
         const file = path.resolve(row.workspace_file);
         const root = path.dirname(file);
```

### `apps/web/vite.config.ts`

```diff
diff --git a/apps/web/vite.config.ts b/apps/web/vite.config.ts
index e10104f..7ee061b 100644
--- a/apps/web/vite.config.ts
+++ b/apps/web/vite.config.ts
@@ -6,6 +6,12 @@ export default defineConfig({
   server: {
     host: "127.0.0.1",
     port: 4173,
-    proxy: { "/api": "http://127.0.0.1:46321" },
+    proxy: {
+      "/api": {
+        target: "http://127.0.0.1:46321",
+        // Keep the page Host so the API can require Origin to match Host.
+        changeOrigin: false,
+      },
+    },
   },
 });
```

### `test/workbench-platform.test.mjs`

新增文件：

```javascript
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildServer } from "../apps/app-server/src/server.ts";
import {
  isForeignAbsolutePath,
  localWorkspaceMounted,
  resolvePortablePath,
} from "../packages/runtime/src/index.ts";

const foreignWorkspace =
  process.platform === "win32"
    ? "/Users/jason/Documents/code-workspace/cw-goods-notify-wms-v2/cw-goods-notify-wms-v2.code-workspace"
    : "C:\\Users\\jason\\Documents\\code-workspace\\cw-goods-notify-wms-v2\\cw-goods-notify-wms-v2.code-workspace";

test("absolute paths from another operating system are not rewritten or treated as mounted", () => {
  assert.equal(isForeignAbsolutePath(foreignWorkspace), true);
  assert.equal(resolvePortablePath(foreignWorkspace), foreignWorkspace);
  assert.equal(localWorkspaceMounted(foreignWorkspace), false);
  const native = path.join(os.tmpdir(), "cwm-platform-" + Date.now(), "cw-demo.code-workspace");
  assert.equal(isForeignAbsolutePath(native), false);
  assert.equal(localWorkspaceMounted(native), false);
  fs.mkdirSync(path.dirname(native), { recursive: true });
  fs.writeFileSync(native, "{}");
  try {
    assert.equal(localWorkspaceMounted(native), true);
    assert.equal(resolvePortablePath(native), path.resolve(native));
  } finally {
    fs.rmSync(path.dirname(native), { recursive: true, force: true });
  }
});

test("a local workspace missing on this platform is presented as virtual and kept across indexing", async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-platform-server-"));
  const app = await buildServer({
    parent,
    projectRoot: process.cwd(),
    settingsFile: path.join(parent, "settings.json"),
    auth: false,
    watch: false,
  });
  try {
    const db = app.workbench.contexts.current().db;
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO workspaces(id, slug, workspace_file, description, mtime, snapshot_json, updated_at, kind) VALUES (?, ?, ?, ?, ?, '{}', ?, 'local')",
    ).run(
      "foreign-local",
      "goods-notify-wms-v2",
      foreignWorkspace,
      "商品推送wms收尾",
      Date.now(),
      now,
    );
    app.workbench.contexts.current().reindex();
    const listed = (await app.inject({ method: "GET", url: "/api/workspaces" })).json();
    const workspace = listed.find((item) => item.id === "foreign-local");
    assert.equal(workspace.kind, "virtual");
    assert.equal(workspace.filePath, "");
    assert.equal(
      db.prepare("SELECT kind, workspace_file FROM workspaces WHERE id = ?").get("foreign-local")
        .kind,
      "local",
    );
    assert.equal(
      db.prepare("SELECT workspace_file FROM workspaces WHERE id = ?").get("foreign-local")
        .workspace_file,
      foreignWorkspace,
    );
    const launch = await app.inject({
      method: "POST",
      url: "/api/launches",
      payload: { workspaceId: "foreign-local", ide: "cursor", agent: "none" },
    });
    assert.equal(launch.statusCode, 409);
    assert.equal(launch.json().code, "VIRTUAL_WORKSPACE");

    db.prepare(
      "INSERT INTO requirements(id, key, title, content_md, created_at, updated_at) VALUES (?, ?, ?, '', ?, ?)",
    ).run("req-foreign", "#90001", "跨平台加载", now, now);
    db.prepare("UPDATE workspaces SET requirement_id = ? WHERE id = ?").run(
      "req-foreign",
      "foreign-local",
    );
    db.prepare(
      "INSERT INTO repositories(id, alias, canonical_path, subpath, source_hash, updated_at) VALUES (?, ?, ?, '', ?, ?)",
    ).run(
      "repo-foreign",
      "ms-dayhandle",
      "/Users/jason/Documents/bgkj/DIEP/ms-dayhandle",
      "import",
      now,
    );
    const materialize = await app.inject({
      method: "POST",
      url: "/api/requirements/req-foreign/workspace",
      payload: {
        materialize: true,
        sourceWorkspaceId: "foreign-local",
        slug: "requirement-90001",
        repositories: [{ repositoryId: "repo-foreign", branch: "main", mode: "worktree" }],
      },
    });
    assert.equal(materialize.statusCode, 400, materialize.body);
    assert.match(materialize.json().error, /远程地址/);
    assert.equal(
      db.prepare("SELECT workspace_file FROM workspaces WHERE id = ?").get("foreign-local")
        .workspace_file,
      foreignWorkspace,
    );
  } finally {
    await app.close();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
```

验证：

```bash
node --import tsx --test test/workbench-platform.test.mjs
```
