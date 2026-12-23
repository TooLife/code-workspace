/**
 * 跨平台客户端托管启动器（纯 Node 内置模块，零 node_modules 依赖）。
 * - 常规启动 `tsx client/main.ts` 并透传命令行参数（如 `--lan`）与 SIGINT/SIGTERM；
 * - 收到子进程退出码 75：原地拉起新版客户端；
 * - 收到子进程退出码 76：释放全部 node_modules 文件句柄后，调用纯 Node apply-worker 完成离线更新再拉起新版。
 */
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runOfflineUpdateJob } from "./runtime/updater/apply-worker.mjs";

export const RESTART_EXIT_CODE = 75;
export const OFFLINE_UPDATE_EXIT_CODE = 76;

const clientDir = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(clientDir, "..");
const repoRoot = path.resolve(frontendDir, "..");

function resolveUpdateJobFile() {
  const home = process.env.CWM_CLIENT_HOME || path.join(os.homedir(), ".cwm-client");
  return path.join(home, "update-job.json");
}

function runSupervisedLoop(forwardedArgs) {
  const tsxCli = path.join(repoRoot, "node_modules", "tsx", "dist", "cli.mjs");
  const mainTs = path.join(clientDir, "main.ts");
  const jobFile = resolveUpdateJobFile();
  let shuttingDown = false;
  let currentChild = null;

  const forwardSignal = (signal) => {
    shuttingDown = true;
    if (currentChild && !currentChild.killed) {
      currentChild.kill(signal);
    }
  };
  process.on("SIGINT", () => forwardSignal("SIGINT"));
  process.on("SIGTERM", () => forwardSignal("SIGTERM"));

  const launchOnce = () => {
    currentChild = spawn(process.execPath, [tsxCli, mainTs, ...forwardedArgs], {
      cwd: frontendDir,
      shell: false,
      stdio: "inherit",
      env: {
        ...process.env,
        CWM_SUPERVISED: "1",
        CWM_UPDATE_JOB_FILE: jobFile,
      },
    });

    currentChild.once("exit", async (code, signal) => {
      currentChild = null;
      if (shuttingDown) {
        process.exit(code ?? 0);
      }
      if (code === RESTART_EXIT_CODE) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        launchOnce();
        return;
      }
      if (code === OFFLINE_UPDATE_EXIT_CODE) {
        await runOfflineUpdateJob(jobFile);
        await new Promise((resolve) => setTimeout(resolve, 200));
        launchOnce();
        return;
      }
      if (signal) {
        process.kill(process.pid, signal);
        return;
      }
      process.exit(code ?? 0);
    });
  };

  launchOnce();
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  runSupervisedLoop(process.argv.slice(2));
}
