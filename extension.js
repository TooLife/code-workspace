const vscode = require("vscode");
const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");
const { spawn, spawnSync } = require("child_process");

const VIEW_TYPE = "codeWorkspace.panel";

function defaultRoot() {
  return path.join(os.homedir(), "Documents", "code-workspace");
}

function defaultParent() {
  return defaultRoot();
}

function defaultCloneFolder() {
  return path.join(defaultRoot(), "repos");
}

function defaultScript() {
  return path.join(__dirname, "scripts", "code-workspace.sh");
}

function cfg() {
  const c = vscode.workspace.getConfiguration("codeWorkspace");
  const legacy = vscode.workspace.getConfiguration("reqSlice");
  const str = (key) => String(c.get(key) || legacy.get(key) || "").trim();
  const parent = str("parentFolder") || defaultParent();
  const scriptPath = str("scriptPath") || defaultScript();
  const baseRef = str("baseRef") || "origin/production";
  const cloneFolder = str("cloneFolder") || defaultCloneFolder();
  const openInNewWindow = c.get("openInNewWindow") !== false;
  return { parent, scriptPath, baseRef, openInNewWindow, cloneFolder };
}

function catalogPath(parent) {
  return path.join(parent, "repos.yaml");
}

function unquote(raw) {
  const v = String(raw || "").trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    return v.slice(1, -1);
  }
  return v;
}

function yamlQuote(value) {
  return `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function loadCatalog(parent) {
  const file = catalogPath(parent);
  if (!fs.existsSync(file)) {
    return { parent, base: cfg().baseRef, repos: [] };
  }
  const text = fs.readFileSync(file, "utf8");
  const repos = [];
  let current = null;
  let fileParent = parent;
  let base = cfg().baseRef;
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim() || raw.trim().startsWith("#")) continue;
    const parentMatch = raw.match(/^parent:\s*(.*)$/);
    if (parentMatch) {
      fileParent = unquote(parentMatch[1]) || fileParent;
      continue;
    }
    const baseMatch = raw.match(/^base:\s*(.*)$/);
    if (baseMatch) {
      base = unquote(baseMatch[1]) || base;
      continue;
    }
    if (/^repos:\s*(\{\})?$/.test(raw.trim())) continue;
    const aliasMatch = raw.match(/^  ([A-Za-z0-9._-]+):\s*$/);
    if (aliasMatch) {
      current = { alias: aliasMatch[1], path: "", subpath: "", last_form_branch: "", last_from_mode: "" };
      repos.push(current);
      continue;
    }
    const pathMatch = raw.match(/^    path:\s*(.*)$/);
    if (pathMatch && current) {
      current.path = unquote(pathMatch[1]);
      continue;
    }
    const subMatch = raw.match(/^    subpath:\s*(.*)$/);
    if (subMatch && current) {
      current.subpath = unquote(subMatch[1]);
      continue;
    }
    const lastFormMatch = raw.match(/^    last_form_branch:\s*(.*)$/);
    if (lastFormMatch && current) {
      current.last_form_branch = unquote(lastFormMatch[1]);
      continue;
    }
    const lastModeMatch = raw.match(/^    last_from_mode:\s*(.*)$/);
    if (lastModeMatch && current) {
      current.last_from_mode = unquote(lastModeMatch[1]);
      continue;
    }
    const branchMatch = raw.match(/^    branch:\s*(.*)$/);
    if (branchMatch && current && !current.last_form_branch) {
      current.last_form_branch = unquote(branchMatch[1]);
    }
  }
  return { parent: fileParent || parent, base, repos: repos.filter((r) => r.path) };
}

function saveCatalog(parent, catalog) {
  fs.mkdirSync(parent, { recursive: true });
  const lines = [
    `parent: ${yamlQuote(parent)}`,
    `base: ${catalog.base || cfg().baseRef}`,
    "repos:",
  ];
  if (catalog.repos.length === 0) {
    lines[lines.length - 1] = "repos: {}";
  } else {
    for (const repo of catalog.repos) {
      lines.push(`  ${repo.alias}:`);
      lines.push(`    path: ${yamlQuote(repo.path)}`);
      if (repo.subpath) lines.push(`    subpath: ${yamlQuote(repo.subpath)}`);
      if (repo.last_form_branch) {
        lines.push(`    last_form_branch: ${yamlQuote(repo.last_form_branch)}`);
      }
      if (normalizeFromMode(repo.last_from_mode) === "checkout") {
        lines.push(`    last_from_mode: ${yamlQuote("checkout")}`);
      }
    }
  }
  fs.writeFileSync(catalogPath(parent), `${lines.join("\n")}\n`);
}

function resolveWorkspace(parent, slug) {
  const candidates = [
    { prefix: "cw-", dir: path.join(parent, `cw-${slug}`) },
    { prefix: "requirements-", dir: path.join(parent, `requirements-${slug}`) },
  ];
  for (const item of candidates) {
    const workspace = path.join(item.dir, `${item.prefix}${slug}.code-workspace`);
    if (fs.existsSync(workspace)) return { dir: item.dir, workspace, prefix: item.prefix };
  }
  const dir = path.join(parent, `cw-${slug}`);
  return { dir, workspace: path.join(dir, `cw-${slug}.code-workspace`), prefix: "cw-" };
}

function workspaceFolderNames(folders) {
  if (!Array.isArray(folders)) return [];
  const names = [];
  for (const folder of folders) {
    if (!folder || typeof folder !== "object") continue;
    const named = String(folder.name || "").trim();
    if (named) {
      names.push(named);
      continue;
    }
    const folderPath = String(folder.path || "").trim().replace(/[\\/]+$/, "");
    if (!folderPath) continue;
    names.push(path.basename(folderPath) || folderPath);
  }
  return names;
}

function listSlices(parent) {
  if (!fs.existsSync(parent)) return [];
  const slices = [];
  const seen = new Set();
  const names = fs.readdirSync(parent).sort((a, b) => {
    const rank = (name) => (name.startsWith("cw-") ? 0 : 1);
    return rank(a) - rank(b) || a.localeCompare(b);
  });
  for (const name of names) {
    const match = name.match(/^(cw-|requirements-)(.+)$/);
    if (!match) continue;
    const prefix = match[1];
    const slug = match[2];
    if (seen.has(slug)) continue;
    const dir = path.join(parent, name);
    if (!fs.statSync(dir).isDirectory()) continue;
    const workspace = path.join(dir, `${prefix}${slug}.code-workspace`);
    if (!fs.existsSync(workspace)) continue;
    let folderCount = 0;
    let folderNames = [];
    let description = "";
    try {
      const json = JSON.parse(fs.readFileSync(workspace, "utf8"));
      folderNames = workspaceFolderNames(json.folders);
      folderCount = Array.isArray(json.folders) ? json.folders.length : folderNames.length;
      const settings = (json.settings && typeof json.settings === "object") ? json.settings : {};
      description = String(settings["codeWorkspace.description"] || settings["reqSlice.description"] || "").trim();
    } catch {
      folderCount = 0;
      folderNames = [];
    }
    seen.add(slug);
    slices.push({
      slug,
      folderCount,
      folderNames,
      description,
      workspace,
      mtimeMs: fs.statSync(workspace).mtimeMs,
    });
  }
  slices.sort(compareSlicesByRecent);
  return slices;
}

function compareSlicesByRecent(a, b) {
  return (Number(b.mtimeMs) || 0) - (Number(a.mtimeMs) || 0) || String(a.slug || "").localeCompare(String(b.slug || ""));
}

function markActiveSlices(slices) {
  const ws = vscode.workspace.workspaceFile;
  const currentPath = ws && ws.scheme === "file" ? ws.fsPath : "";
  return (slices || []).map((s) =>
    Object.assign({}, s, {
      active: !!(currentPath && s.workspace && samePath(s.workspace, currentPath)),
    })
  );
}

function resolveWorkspaceFolderPath(reqDir, folderPath) {
  const raw = String(folderPath || "").trim();
  if (!raw) return "";
  if (path.isAbsolute(raw)) return raw;
  return path.resolve(reqDir, raw);
}

function samePath(a, b) {
  if (!a || !b) return false;
  try {
    if (fs.existsSync(a) && fs.existsSync(b)) return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    /* fall through */
  }
  return path.resolve(a) === path.resolve(b);
}

function mainGitRoot(repoPath) {
  if (!repoPath || !fs.existsSync(repoPath)) return "";
  let common = gitText(["rev-parse", "--path-format=absolute", "--git-common-dir"], repoPath);
  if (common.status !== 0 || !common.stdout) {
    common = gitText(["rev-parse", "--git-common-dir"], repoPath);
  }
  if (common.status !== 0 || !common.stdout) return "";
  let dir = common.stdout;
  if (!path.isAbsolute(dir)) dir = path.resolve(repoPath, dir);
  if (path.basename(dir) === ".git") return path.dirname(dir);
  if (dir.endsWith(".git")) return path.dirname(dir);
  const top = gitText(["rev-parse", "--show-toplevel"], repoPath);
  return top.status === 0 ? top.stdout : "";
}

function catalogTargetPath(repo) {
  return repo.subpath ? path.join(repo.path, repo.subpath) : repo.path;
}

function matchWorkspaceFolder(folder, repos, reqDir) {
  const name = String(folder.name || "").trim();
  if (name) {
    const byAlias = repos.find((r) => r.alias === name);
    if (byAlias) return byAlias;
  }
  const resolved = resolveWorkspaceFolderPath(reqDir, folder.path);
  if (!resolved) return null;
  const byPath = repos.find(
    (r) => samePath(catalogTargetPath(r), resolved) || samePath(r.path, resolved)
  );
  if (byPath) return byPath;
  const folderRoot = mainGitRoot(resolved);
  if (!folderRoot) return null;
  return repos.find((r) => {
    const root = mainGitRoot(r.path);
    return root && samePath(root, folderRoot);
  }) || null;
}

function entryFromResolved(resolved, preferredAlias) {
  if (!resolved || !fs.existsSync(resolved)) return null;
  const inside = gitText(["rev-parse", "--is-inside-work-tree"], resolved);
  if (inside.status !== 0 || inside.stdout !== "true") return null;
  const top = gitText(["rev-parse", "--show-toplevel"], resolved);
  if (top.status !== 0 || !top.stdout) return null;
  let subpath = path.relative(top.stdout, resolved);
  if (!subpath || subpath === ".") subpath = "";
  const aliasBase = String(preferredAlias || path.basename(top.stdout))
    .replace(/[^A-Za-z0-9._-]/g, "-") || "repo";
  return {
    alias: aliasBase,
    path: top.stdout,
    subpath,
    last_form_branch: currentBranch(resolved) || currentBranch(top.stdout),
  };
}

function currentBranch(repoPath) {
  const r = gitText(["rev-parse", "--abbrev-ref", "HEAD"], repoPath);
  if (r.status === 0 && r.stdout && r.stdout !== "HEAD") return r.stdout;
  return "";
}

function refShortNames(repoPath, prefix) {
  const r = gitText(["for-each-ref", "--format=%(refname:short)", prefix], repoPath);
  if (r.status !== 0 || !r.stdout) return [];
  return r.stdout.split(/\n/).map((s) => s.trim()).filter(Boolean);
}

function listRepoBranches(repoPath) {
  const local = refShortNames(repoPath, "refs/heads");
  const seen = new Set(local);
  const remote = [];
  for (const raw of refShortNames(repoPath, "refs/remotes")) {
    const name = raw.replace(/^origin\//, "");
    if (!name || name === "HEAD" || seen.has(name)) continue;
    seen.add(name);
    remote.push(name);
  }
  return { local, remote };
}

function branchFetchName(raw) {
  const name = String(raw || "")
    .trim()
    .replace(/^origin\//, "");
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(name)) return "";
  return name;
}

function hasOriginRemote(repoPath) {
  const r = gitText(["remote", "get-url", "origin"], repoPath);
  return r.status === 0 && !!r.stdout;
}

async function gitFetchOrigin(repoPath, branch) {
  if (!hasOriginRemote(repoPath)) {
    throw new Error("No origin remote.");
  }
  if (branch) {
    const spec = `refs/heads/${branch}:refs/remotes/origin/${branch}`;
    await runGitAsync(["fetch", "origin", spec], repoPath);
    return;
  }
  await runGitAsync(["fetch", "origin", "--prune"], repoPath);
}

function explainFetchError(raw, branch) {
  const text = String(raw || "").trim();
  const lower = text.toLowerCase();
  if (lower.includes("does not appear to be a git repository") || lower.includes("no origin remote")) {
    return "No origin remote.";
  }
  if (lower.includes("could not read from remote repository") || lower.includes("permission denied")) {
    return "Cannot access origin. Check remote URL and login.";
  }
  if (lower.includes("couldn't find remote ref")) {
    const name = String(branch || "").trim();
    return name ? `origin has no branch “${name}”.` : "Remote branch not found.";
  }
  const line = text
    .split(/\n/)
    .map((item) => item.trim())
    .find((item) => item && !/^please make sure/i.test(item));
  if (!line) return "Fetch failed.";
  return line.replace(/^fatal:\s*/i, "");
}

function workspaceRepoBranch(reqDir, repo, folderResolved) {
  const dest = repo && repo.alias ? path.join(reqDir, repo.alias) : "";
  return currentBranch(dest) || currentBranch(folderResolved) || "";
}

function workspaceRepoRecords(settings) {
  const raw = settings && settings["codeWorkspace.repos"];
  const map = {};
  if (!Array.isArray(raw)) return map;
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const alias = String(item.alias || "").trim();
    if (!alias) continue;
    map[alias] = {
      branch: String(item.branch || "").trim(),
      from_branch: String(item.from_branch || item.from || "").trim(),
      from_mode: normalizeFromMode(item.from_mode),
    };
  }
  return map;
}

function normalizeFromMode(mode) {
  return String(mode || "").trim() === "checkout" ? "checkout" : "worktree";
}

function repoLaunchSpec(repo) {
  const mode = normalizeFromMode(repo.from_mode);
  let spec = `${repo.path}=${repo.alias}`;
  if (repo.subpath) spec += `:${repo.subpath}`;
  if (mode === "checkout") spec = `checkout:${spec}`;
  if (repo.branch) {
    spec += `@${repo.branch}`;
    if (repo.from) spec += `%${repo.from}`;
    return spec;
  }
  if (mode === "checkout" && repo.from) spec += `@%${repo.from}`;
  return spec;
}

function shortError(message) {
  const lines = String(message || "").trim().split(/\n/);
  if (lines.length <= 10) return lines.join("\n");
  return lines.slice(-10).join("\n");
}

function uniqueAlias(base, existing) {
  const used = new Set(existing);
  if (!used.has(base)) return base;
  let i = 2;
  while (used.has(`${base}-${i}`)) i += 1;
  return `${base}-${i}`;
}

function gitText(args, cwd) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  return { status: r.status, stdout: (r.stdout || "").trim(), stderr: (r.stderr || "").trim() };
}

function runGitAsync(args, cwd) {
  return new Promise((resolve, reject) => {
    const env = Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: "0" });
    const child = spawn("git", args, { cwd: cwd || os.homedir(), env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error((stderr || stdout || `git ${args.join(" ")} failed (${code})`).trim()));
    });
  });
}

function repoNameFromUrl(url) {
  let s = String(url || "")
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
  const slash = s.lastIndexOf("/");
  const colon = s.lastIndexOf(":");
  const idx = Math.max(slash, colon);
  let name = idx >= 0 ? s.slice(idx + 1) : s;
  name = name.replace(/[^A-Za-z0-9._-]/g, "-") || "repo";
  return name;
}

function normalizeGitUrl(url) {
  return String(url || "")
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .toLowerCase()
    .replace(/^git\+/, "")
    .replace(/^ssh:\/\//, "")
    .replace(/^https:\/\//, "")
    .replace(/^http:\/\//, "")
    .replace(/^git@/, "")
    .replace(":", "/");
}

function originUrl(repoPath) {
  const r = gitText(["remote", "get-url", "origin"], repoPath);
  return r.status === 0 ? r.stdout : "";
}

function isEmptyDir(dir) {
  try {
    return fs.readdirSync(dir).length === 0;
  } catch {
    return false;
  }
}

function destForClone(url) {
  const { cloneFolder } = cfg();
  fs.mkdirSync(cloneFolder, { recursive: true });
  const name = repoNameFromUrl(url);
  let dest = path.join(cloneFolder, name);
  let i = 2;
  while (fs.existsSync(dest)) {
    const inside = gitText(["rev-parse", "--is-inside-work-tree"], dest);
    if (inside.status === 0 && inside.stdout === "true") {
      const existing = originUrl(dest);
      if (existing && normalizeGitUrl(existing) === normalizeGitUrl(url)) return dest;
    } else if (isEmptyDir(dest)) {
      fs.rmdirSync(dest);
      return dest;
    }
    dest = path.join(cloneFolder, `${name}-${i}`);
    i += 1;
  }
  return dest;
}

async function checkoutBranch(repoPath, branch) {
  const local = gitText(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], repoPath);
  if (local.status === 0) {
    await runGitAsync(["checkout", branch], repoPath);
  } else {
    await runGitAsync(["fetch", "origin", branch], repoPath);
    await runGitAsync(["checkout", "-B", branch, `origin/${branch}`], repoPath);
    return;
  }
  const remote = gitText(["rev-parse", "--verify", `origin/${branch}`], repoPath);
  if (remote.status === 0) {
    await runGitAsync(["merge", "--ff-only", `origin/${branch}`], repoPath);
  }
}

async function ensureRemoteClone(url, branch) {
  const dest = destForClone(url);
  if (!fs.existsSync(dest)) {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Cloning ${repoNameFromUrl(url)} (${branch})`,
        cancellable: false,
      },
      async () => runGitAsync(["clone", "--branch", branch, "--", url, dest], cfg().cloneFolder)
    );
  } else {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Fetching ${path.basename(dest)} (${branch})`,
        cancellable: false,
      },
      async () => {
        await runGitAsync(["fetch", "origin"], dest);
        await checkoutBranch(dest, branch);
      }
    );
  }
  const top = gitText(["rev-parse", "--show-toplevel"], dest);
  if (top.status !== 0 || !top.stdout) {
    throw new Error(`Clone finished but could not resolve repository root: ${dest}`);
  }
  return {
    alias: path.basename(top.stdout).replace(/[^A-Za-z0-9._-]/g, "-") || "repo",
    path: top.stdout,
    subpath: "",
    last_form_branch: branch,
  };
}

async function pickGitRepo() {
  const picked = await vscode.window.showOpenDialog({
    canSelectFiles: false,
    canSelectFolders: true,
    canSelectMany: false,
    openLabel: "Add Repository",
    title: "Select a git repository folder",
  });
  if (!picked || picked.length === 0) return null;
  const folder = picked[0].fsPath;
  const inside = gitText(["rev-parse", "--is-inside-work-tree"], folder);
  if (inside.status !== 0 || inside.stdout !== "true") {
    throw new Error(`Not a git repository: ${folder}`);
  }
  const top = gitText(["rev-parse", "--show-toplevel"], folder);
  if (top.status !== 0 || !top.stdout) {
    throw new Error(`Could not resolve repository root: ${folder}`);
  }
  const repoRoot = top.stdout;
  let subpath = path.relative(repoRoot, folder);
  if (!subpath || subpath === ".") subpath = "";
  const alias = uniqueAlias(
    path.basename(repoRoot).replace(/[^A-Za-z0-9._-]/g, "-") || "repo",
    []
  );
  const last_form_branch = currentBranch(repoRoot);
  return { alias, path: repoRoot, subpath, last_form_branch };
}

function runScript(scriptPath, args) {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", [scriptPath, ...args], {
      env: process.env,
      cwd: path.dirname(scriptPath),
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error((stderr || stdout || `exit ${code}`).trim()));
    });
  });
}

async function openWorkspace(workspaceFile, newWindow) {
  // Always open in the current host (VS Code / Cursor / etc.), never force Cursor CLI.
  const uri = vscode.Uri.file(workspaceFile);
  const options = newWindow === false ? { forceReuseWindow: true } : { forceNewWindow: true };
  await vscode.commands.executeCommand("vscode.openFolder", uri, options);
}

class SliceViewProvider {
  constructor(context) {
    this.context = context;
    this.view = undefined;
  }

  resolveWebviewView(webviewView) {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "media")],
    };
    webviewView.webview.html = this.html(webviewView.webview);
    webviewView.webview.onDidReceiveMessage((msg) => this.onMessage(msg));
    webviewView.onDidChangeVisibility(() => {
      if (webviewView.visible) this.pushState();
    });
    this.pushState();
  }

  html(webview) {
    const nonce = crypto.randomBytes(16).toString("hex");
    const css = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, "media", "panel.css"));
    const js = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, "media", "panel.js"));
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"/>
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';"/>
  <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
  <link rel="stylesheet" href="${css}"/>
  <title>Code Workspace Manager</title>
</head>
<body>
  <div id="app"></div>
  <script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
  }

  snapshot(extra) {
    const { parent } = cfg();
    const catalog = loadCatalog(parent);
    return Object.assign(
      {
        parent,
        repos: catalog.repos.map((repo) =>
          Object.assign({}, repo, { currentBranch: currentBranch(repo.path) })
        ),
        slices: markActiveSlices(listSlices(parent)),
        launching: false,
        error: "",
        info: "",
        focusSlug: false,
      },
      extra || {}
    );
  }

  pushState(extra) {
    if (!this.view) return;
    this.view.webview.postMessage({ type: "state", payload: this.snapshot(extra) });
  }

  async onMessage(msg) {
    if (!msg || !msg.type) return;
    try {
      if (msg.type === "ready") this.pushState();
      else if (msg.type === "addRepo") await this.addRepo();
      else if (msg.type === "addLocal") await this.addLocalRepo();
      else if (msg.type === "addRemote") await this.addRemoteRepo();
      else if (msg.type === "removeRepo") await this.removeRepo(msg.alias);
      else if (msg.type === "launch") {
        await this.launch(msg.slug, msg.repos || [], msg.desc, !!msg.update);
      }
      else if (msg.type === "openSlice") await this.openSlice(msg.slug);
      else if (msg.type === "loadSlice") await this.loadSlice(msg.slug);
      else if (msg.type === "listBranches") await this.listBranches(msg.alias);
      else if (msg.type === "fetchBranches") await this.fetchBranches(msg.alias, msg.name);
      else if (msg.type === "pickParent") await this.pickParent();
      else if (msg.type === "revealParent") await this.revealParent();
    } catch (err) {
      const message = shortError(err && err.message ? err.message : String(err));
      vscode.window.showErrorMessage(`Code Workspace Manager: ${message}`);
      this.pushState({ error: message, launching: false });
    }
  }

  async addPickedToCatalog(picked) {
    if (!picked) return;
    const { parent } = cfg();
    const catalog = loadCatalog(parent);
    const existing = catalog.repos.find((r) => r.path === picked.path && r.subpath === picked.subpath);
    if (existing) {
      if (picked.last_form_branch) existing.last_form_branch = picked.last_form_branch;
      saveCatalog(parent, catalog);
      this.pushState({ error: "" });
      return;
    }
    picked.alias = uniqueAlias(
      picked.alias,
      catalog.repos.map((r) => r.alias)
    );
    catalog.repos.push(picked);
    saveCatalog(parent, catalog);
    this.pushState({ error: "" });
  }

  async addRepo() {
    const choice = await vscode.window.showQuickPick(
      [
        {
          label: "Local folder",
          description: "Pick an existing git clone",
          action: "local",
        },
        {
          label: "Remote URL",
          description: "Clone a repository and check out a branch",
          action: "remote",
        },
      ],
      { title: "Add Repository", placeHolder: "Local folder or remote URL" }
    );
    if (!choice) return;
    if (choice.action === "remote") await this.addRemoteRepo();
    else await this.addLocalRepo();
  }

  async addLocalRepo() {
    await this.addPickedToCatalog(await pickGitRepo());
  }

  async addRemoteRepo() {
    const url = await vscode.window.showInputBox({
      title: "Add remote repository",
      prompt: "Git remote URL",
      placeHolder: "git@host:group/repo.git  or  https://host/group/repo.git",
      ignoreFocusOut: true,
      validateInput: (v) => {
        const s = (v || "").trim();
        if (!s) return "URL is required";
        if (!/(:|\/)/.test(s)) return "Enter an ssh or https git URL";
        return undefined;
      },
    });
    if (!url) return;
    const branch = await vscode.window.showInputBox({
      title: "Branch to clone / pull",
      prompt: "Remote branch to check out",
      placeHolder: "main",
      ignoreFocusOut: true,
      validateInput: (v) => {
        const s = (v || "").trim();
        if (!s) return "Branch is required";
        if (/\s/.test(s)) return "Branch name cannot contain spaces";
        return undefined;
      },
    });
    if (!branch) return;
    const picked = await ensureRemoteClone(url.trim(), branch.trim());
    await this.addPickedToCatalog(picked);
  }

  async removeRepo(alias) {
    const { parent } = cfg();
    const catalog = loadCatalog(parent);
    const next = catalog.repos.filter((r) => r.alias !== alias);
    if (next.length === catalog.repos.length) return;
    const ok = await vscode.window.showWarningMessage(
      `Remove ${alias} from the catalog? This does not delete code or existing workspaces.`,
      { modal: false },
      "Remove"
    );
    if (ok !== "Remove") return;
    catalog.repos = next;
    saveCatalog(parent, catalog);
    this.pushState({ error: "" });
  }

  async listBranches(alias) {
    const { parent } = cfg();
    const catalog = loadCatalog(parent);
    const repo = catalog.repos.find((r) => r.alias === alias);
    const lists = repo ? listRepoBranches(repo.path) : { local: [], remote: [] };
    this.postBranchList(alias, lists, { hasOrigin: !!(repo && hasOriginRemote(repo.path)) });
  }

  async fetchBranches(alias, name) {
    const { parent } = cfg();
    const catalog = loadCatalog(parent);
    const repo = catalog.repos.find((r) => r.alias === alias);
    if (!repo) {
      this.postBranchList(alias, { local: [], remote: [] }, { error: `Unknown repository: ${alias}`, hasOrigin: false });
      return;
    }
    const spec = branchFetchName(name);
    const origin = hasOriginRemote(repo.path);
    if (name && !spec) {
      this.postBranchList(alias, listRepoBranches(repo.path), { error: "Invalid branch name", hasOrigin: origin });
      return;
    }
    try {
      await gitFetchOrigin(repo.path, spec);
      this.postBranchList(alias, listRepoBranches(repo.path), spec ? { fetched: spec, hasOrigin: true } : { hasOrigin: true });
    } catch (err) {
      const message = explainFetchError(err && err.message ? err.message : String(err), spec);
      this.postBranchList(alias, listRepoBranches(repo.path), { error: message, hasOrigin: origin });
    }
  }

  postBranchList(alias, lists, extra) {
    if (!this.view) return;
    this.view.webview.postMessage(
      Object.assign(
        {
          type: "branchList",
          alias,
          local: lists.local || [],
          remote: lists.remote || [],
        },
        extra || {}
      )
    );
  }

  async launch(slug, repoPicks, desc, isUpdate) {
    const { parent, scriptPath, baseRef, openInNewWindow } = cfg();
    if (!fs.existsSync(scriptPath)) {
      throw new Error(`Launcher script not found: ${scriptPath}`);
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(slug || "")) {
      throw new Error("Workspace name may only use letters, digits, _, - and .");
    }
    const description = String(desc || "").trim();
    const catalog = loadCatalog(parent);
    const resolved = resolveWorkspace(parent, slug);
    const workspace = resolved.workspace;
    const existed = fs.existsSync(workspace);
    if (existed && !isUpdate) {
      throw new Error(`Workspace "${slug}" already exists. Use Recent → Edit.`);
    }
    const picks = Array.isArray(repoPicks) ? repoPicks : [];
    const picked = picks
      .map((item) => {
        const repo = catalog.repos.find((r) => r.alias === item.alias);
        if (!repo) return null;
        const fromMode = normalizeFromMode(item.from_mode);
        return Object.assign({}, repo, {
          branch: (item.branch || "").trim(),
          from: (item.from || "").trim() || (fromMode === "checkout" ? "" : "production"),
          from_mode: fromMode,
        });
      })
      .filter(Boolean);
    if (picked.length === 0) throw new Error("Select at least one repository");

    const args = ["--name", slug, "--parent", parent, "--base", baseRef, "--desc", description, "--no-open"];
    for (const repo of picked) {
      args.push("--repo", repoLaunchSpec(repo));
    }

    this.pushState({ launching: true, error: "" });
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `${existed ? "Updating" : "Creating"} workspace ${slug}`,
        cancellable: false,
      },
      async () => runScript(scriptPath, args)
    );

    catalog.repos = catalog.repos.map((repo) => {
      const hit = picked.find((p) => p.alias === repo.alias);
      if (!hit) return repo;
      const next = Object.assign({}, repo);
      if (hit.from) next.last_form_branch = hit.from;
      next.last_from_mode = hit.from_mode === "checkout" ? "checkout" : "";
      return next;
    });
    saveCatalog(parent, catalog);

    if (!fs.existsSync(workspace)) {
      throw new Error("Workspace finished but .code-workspace file was not found");
    }
    this.pushState({
      launching: false,
      error: "",
      resetForm: true,
      slug: "",
      desc: "",
      selected: [],
      branches: {},
      bases: {},
      modes: {},
      focusSlug: false,
    });
    await openWorkspace(workspace, openInNewWindow);
  }

  async loadSlice(slug) {
    const { parent } = cfg();
    const resolved = resolveWorkspace(parent, slug);
    const reqDir = resolved.dir;
    const workspace = resolved.workspace;
    if (!fs.existsSync(workspace)) {
      throw new Error(`Workspace not found: ${slug}`);
    }
    let folders;
    let description = "";
    let settings = {};
    try {
      const json = JSON.parse(fs.readFileSync(workspace, "utf8"));
      folders = Array.isArray(json.folders) ? json.folders.filter((f) => f && (f.path || f.name)) : [];
      settings = (json.settings && typeof json.settings === "object") ? json.settings : {};
      description = String(settings["codeWorkspace.description"] || settings["reqSlice.description"] || "").trim();
    } catch {
      throw new Error(`Could not read workspace: ${slug}`);
    }
    const catalog = loadCatalog(parent);
    const records = workspaceRepoRecords(settings);
    const selected = [];
    const branches = {};
    const bases = {};
    const modes = {};
    const unmatched = [];
    let catalogChanged = false;

    for (const folder of folders) {
      let repo = matchWorkspaceFolder(folder, catalog.repos, reqDir);
      const resolved = resolveWorkspaceFolderPath(reqDir, folder.path);
      if (!repo) {
        const entry = entryFromResolved(resolved, folder.name);
        if (entry) {
          const existing = catalog.repos.find((r) => r.path === entry.path && r.subpath === entry.subpath);
          if (existing) {
            repo = existing;
          } else {
            entry.alias = uniqueAlias(
              entry.alias,
              catalog.repos.map((r) => r.alias)
            );
            catalog.repos.push(entry);
            catalogChanged = true;
            repo = entry;
          }
        }
      }
      if (!repo) {
        unmatched.push(folder.name || folder.path || "?");
        continue;
      }
      if (!selected.includes(repo.alias)) selected.push(repo.alias);
      const rec = records[repo.alias] || {};
      branches[repo.alias] = rec.branch || workspaceRepoBranch(reqDir, repo, resolved);
      bases[repo.alias] = rec.from_branch;
      modes[repo.alias] = normalizeFromMode(rec.from_mode);
    }

    if (catalogChanged) saveCatalog(parent, catalog);
    if (selected.length === 0) {
      throw new Error(`No catalog repositories matched workspace ${slug}`);
    }

    this.pushState({
      slug,
      desc: description,
      selected,
      branches,
      bases,
      modes,
      focusSlug: true,
      resetForm: true,
      info: "",
      error: unmatched.length ? `Not in catalog: ${unmatched.join(", ")}` : "",
    });
  }

  async openSlice(slug) {
    const { parent, openInNewWindow } = cfg();
    const workspace = resolveWorkspace(parent, slug).workspace;
    if (!fs.existsSync(workspace)) {
      throw new Error(`Workspace not found: ${slug}`);
    }
    await openWorkspace(workspace, openInNewWindow);
  }

  async pickParent() {
    const picked = await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: "Use as workspaces folder",
      title: "Select Code Workspace Manager root folder",
    });
    if (!picked || picked.length === 0) return;
    await vscode.workspace
      .getConfiguration("codeWorkspace")
      .update("parentFolder", picked[0].fsPath, vscode.ConfigurationTarget.Global);
    fs.mkdirSync(picked[0].fsPath, { recursive: true });
    this.pushState({ error: "" });
  }

  async revealParent() {
    const { parent } = cfg();
    fs.mkdirSync(parent, { recursive: true });
    await vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(parent));
  }
}

async function runProviderAction(provider, fn) {
  try {
    await fn();
  } catch (err) {
    const message = shortError(err && err.message ? err.message : String(err));
    vscode.window.showErrorMessage(`Code Workspace Manager: ${message}`);
    provider.pushState({ error: message, launching: false });
  }
}

async function addRepoCommand(provider) {
  await runProviderAction(provider, () => provider.addRepo());
}

async function openSliceCommand(provider) {
  await runProviderAction(provider, async () => {
    const { parent } = cfg();
    const slices = listSlices(parent);
    if (slices.length === 0) {
      vscode.window.showInformationMessage("No workspaces yet. Launch one from the side panel first.");
      return;
    }
    const picked = await vscode.window.showQuickPick(
      slices.map((s) => ({
        label: s.slug,
        description: s.description || `${s.folderCount} repo${s.folderCount === 1 ? "" : "s"}`,
        detail: s.description ? `${s.folderCount} repo${s.folderCount === 1 ? "" : "s"}` : undefined,
        slug: s.slug,
      })),
      { title: "Open existing workspace", placeHolder: "Select a workspace" }
    );
    if (picked) await provider.openSlice(picked.slug);
  });
}

function activate(context) {
  const provider = new SliceViewProvider(context);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(VIEW_TYPE, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand("codeWorkspace.addRepo", () => addRepoCommand(provider)),
    vscode.commands.registerCommand("codeWorkspace.addRemoteRepo", () =>
      runProviderAction(provider, () => provider.addRemoteRepo())
    ),
    vscode.commands.registerCommand("codeWorkspace.openSlice", () => openSliceCommand(provider)),
    vscode.commands.registerCommand("codeWorkspace.focus", () =>
      vscode.commands.executeCommand("codeWorkspace.panel.focus")
    ),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("codeWorkspace")) provider.pushState();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => provider.pushState())
  );
}

function deactivate() {}

module.exports = { activate, deactivate };
