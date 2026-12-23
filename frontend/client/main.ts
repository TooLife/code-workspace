import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { formatListenBanner, resolveClientListenConfig } from "./listen-config.ts";
import { resolveDefaultRepoRoot, type ClientRestartRequest } from "./runtime/index.ts";
import { buildClient } from "./server.ts";

// 与 frontend/client/launcher.mjs 保持一致的托管重启退出码约定
const RESTART_EXIT_CODE = 75;
const OFFLINE_UPDATE_EXIT_CODE = 76;

const clientDir = path.dirname(fileURLToPath(import.meta.url));
const workerScriptPath = path.join(clientDir, "runtime", "updater", "apply-worker.mjs");
const repoRoot = resolveDefaultRepoRoot();
const forwardedArgs = process.argv.slice(2);

const { host, port } = resolveClientListenConfig();

let closing = false;
async function closeAndExit(exitCode: number) {
  if (closing) return;
  closing = true;
  const forceExit = setTimeout(() => process.exit(exitCode), 2000);
  forceExit.unref();
  try {
    await app.close();
  } catch (error) {
    console.error("关闭客户端失败:", error);
  } finally {
    process.exit(exitCode);
  }
}

async function handleRestartRequest(request: ClientRestartRequest) {
  if (request.mode === "launcher_restart") {
    void closeAndExit(RESTART_EXIT_CODE);
    return;
  }
  if (request.mode === "launcher_offline_update") {
    void closeAndExit(OFFLINE_UPDATE_EXIT_CODE);
    return;
  }
  if (request.mode === "launchd") {
    if (request.serviceLabel) {
      const helper = spawn(
        process.execPath,
        [
          workerScriptPath,
          "--mode",
          "launchd-fallback",
          "--wait-pid",
          String(process.pid),
          "--host",
          request.host,
          "--port",
          String(request.port),
          "--service-label",
          request.serviceLabel,
        ],
        { detached: true, shell: false, stdio: "ignore", windowsHide: true },
      );
      helper.unref();
    }
    void closeAndExit(0);
    return;
  }
  const workerMode = request.mode === "detached_offline_update" ? "offline-update" : "respawn-only";
  const helper = spawn(
    process.execPath,
    [
      workerScriptPath,
      "--mode",
      workerMode,
      "--wait-pid",
      String(process.pid),
      "--host",
      request.host,
      "--port",
      String(request.port),
      "--repo-root",
      repoRoot,
      "--job-file",
      request.jobFilePath,
      "--",
      ...forwardedArgs,
    ],
    { detached: true, shell: false, stdio: "ignore", windowsHide: true },
  );
  helper.unref();
  void closeAndExit(0);
}

const app = await buildClient({
  listenConfig: { host, port },
  onRequestRestart: handleRestartRequest,
});
await app.listen({ host, port });
for (const line of formatListenBanner({ host, port })) {
  console.log(line);
}

process.on("SIGINT", () => void closeAndExit(0));
process.on("SIGTERM", () => void closeAndExit(0));
