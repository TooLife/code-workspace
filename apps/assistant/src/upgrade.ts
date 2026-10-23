import type { FastifyInstance } from "fastify";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ASSISTANT_VERSION } from "@code-workspace/contracts";
import { configureAutostart } from "./autostart.ts";
import { StateStore } from "./state.ts";

/**
 * Where this copy of the package lives, so an upgrade can target the same install.
 *
 * `dist/main.js` sits one level under the package root; a source run (`tsx src/main.ts`) is two,
 * and `package.json` one more. Resolving by walking up avoids hard-coding the layout.
 */
export function packageRoot(entry: string): string {
  let directory = path.dirname(path.resolve(entry));
  for (let depth = 0; depth < 4; depth++) {
    if (fs.existsSync(path.join(directory, "package.json"))) return directory;
    directory = path.dirname(directory);
  }
  return path.dirname(path.dirname(path.resolve(entry)));
}

/** A source checkout must not be "upgraded": npm would overwrite the working tree. */
export function isGlobalInstall(root: string, prefix: string | undefined): boolean {
  if (!prefix) return false;
  const relative = path.relative(path.resolve(prefix), path.resolve(root));
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/**
 * Whether this package sits in a global npm tree.
 *
 * The recorded prefix is authoritative when present. Older installs predate that record, so fall
 * back to the layout: a package directly under a `node_modules` whose own parent is not a project
 * (a project has a package.json next to its node_modules; a global prefix does not).
 */
export function looksGlobal(root: string): boolean {
  const modules = path.dirname(path.resolve(root));
  if (path.basename(modules) !== "node_modules") return false;
  return !fs.existsSync(path.join(path.dirname(modules), "package.json"));
}

/** Compare dot-separated numeric versions; prerelease tags sort below their release. */
export function isNewer(candidate: string, current: string): boolean {
  const parse = (value: string) =>
    value
      .split("-")[0]
      .split(".")
      .map((part) => Number(part) || 0);
  const [a, b] = [parse(candidate), parse(current)];
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const [left, right] = [a[index] ?? 0, b[index] ?? 0];
    if (left !== right) return left > right;
  }
  // Same numbers: a plain release outranks a prerelease of it.
  return !candidate.includes("-") && current.includes("-");
}

/**
 * Ask npm for the latest published version.
 *
 * The assistant checks the registry itself rather than trusting the workbench: a remote center
 * must not be able to talk this machine into running an arbitrary `npm install`.
 */
export async function latestPublished(): Promise<string> {
  // The registry answers 406 to the abbreviated-metadata Accept type on the /latest endpoint;
  // plain JSON is what npm itself falls back to. Ask for that and let it pick the encoding.
  const response = await fetch("https://registry.npmjs.org/cwm-assistant/latest", {
    signal: AbortSignal.timeout(8000),
    headers: { Accept: "application/json" },
  });
  if (!response.ok) throw new Error(`无法查询 npm 上的最新版本（HTTP ${response.status}）`);
  const data = (await response.json()) as { version?: string };
  if (!data.version) throw new Error("npm 返回的版本信息无效");
  return data.version;
}

interface UpgradeStatus {
  target: string;
  state: "running" | "ok" | "failed";
  error?: string;
  startedAt: string;
}
const statusFile = (store: StateStore) => path.join(store.directory, "upgrade.json");

function readStatus(store: StateStore): UpgradeStatus | undefined {
  try {
    return JSON.parse(fs.readFileSync(statusFile(store), "utf8")) as UpgradeStatus;
  } catch {
    return undefined;
  }
}

export function registerUpgradeRoutes(
  app: FastifyInstance,
  store: StateStore,
  entry: string,
  options: { latest?: () => Promise<string> } = {},
) {
  const latestVersion = options.latest || latestPublished;
  const root = packageRoot(entry);
  const prefix = () => store.state.installPrefix || process.env.npm_config_prefix;
  const global = isGlobalInstall(root, prefix()) || looksGlobal(root);

  app.get("/v1/upgrade", async () => {
    let latest = "";
    let error = "";
    try {
      latest = await latestVersion();
    } catch (cause) {
      error = (cause as Error).message;
    }
    const status = readStatus(store);
    const busy = Object.values(store.state.jobs).some((job) => job.state === "running");
    return {
      version: ASSISTANT_VERSION,
      latest,
      available: Boolean(latest) && isNewer(latest, ASSISTANT_VERSION),
      // A source run (or an install we cannot locate) is not replaced from the page.
      upgradeable: global,
      reason: global ? "" : "当前不是全局 npm 安装，请在终端升级",
      error,
      busy,
      // A previous attempt that never reached the new version left this behind.
      previous: status && status.target !== ASSISTANT_VERSION ? status : undefined,
    };
  });

  app.post("/v1/upgrade", async (_request, reply) => {
    if (!global) return reply.code(409).send({ error: "当前不是全局 npm 安装，请在终端升级" });
    if (Object.values(store.state.jobs).some((job) => job.state === "running"))
      return reply.code(409).send({ error: "本地任务运行中，请等待完成后再升级" });
    let latest: string;
    try {
      latest = await latestVersion();
    } catch (cause) {
      return reply.code(502).send({ error: (cause as Error).message });
    }
    if (!isNewer(latest, ASSISTANT_VERSION)) return { latest, started: false };

    fs.writeFileSync(
      statusFile(store),
      JSON.stringify({ target: latest, state: "running", startedAt: new Date().toISOString() }),
      { mode: 0o600 },
    );
    // Spawn before touching the login item: on macOS disabling it boots this very job out, which
    // would take the helper down with us were it still in our process group.
    const child = spawn(
      process.execPath,
      [
        path.join(root, "scripts", "upgrade.mjs"),
        "--version",
        latest,
        "--state-dir",
        store.directory,
      ],
      // Away from the package directory: on Windows a live cwd there blocks npm's rename.
      { detached: true, stdio: "ignore", windowsHide: true, cwd: store.directory },
    );
    child.unref();
    // KeepAlive would otherwise restart the old build mid-install. postinstall re-registers it.
    if (store.state.autostart)
      await configureAutostart(false, store.directory, entry).catch(() => {});
    // Let the response flush before the daemon goes away.
    setTimeout(() => process.exit(0), 300);
    return { latest, started: true };
  });
}
