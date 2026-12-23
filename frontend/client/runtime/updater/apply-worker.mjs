/**
 * 纯 Node.js 内置模块离线更新与重启执行器（严禁导入任何 node_modules 依赖）。
 * 目的：在 Windows 下执行 `npm ci` 重建 `node_modules` 前先退出 `tsx` 客户端进程释放 esbuild.exe 等文件句柄，
 * 同时在原端口临时提供 `/local/update/job` 与 `/local/update/status` 进度查询，保证浏览器进度不中断。
 */
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error && error.code === "EPERM";
  }
}

async function waitForPidExit(pid, timeoutMs = 10_000) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && isPidAlive(pid)) {
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

function canConnectPort(host, port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: host === "0.0.0.0" ? "127.0.0.1" : host, port });
    const done = (ok) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(500);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

function resolveNpmCommand(args) {
  const npmExec = (process.env.npm_execpath || "").trim();
  if (npmExec && /\.(?:m?js|cjs)$/i.test(npmExec) && fs.existsSync(npmExec)) {
    return { command: process.execPath, args: [npmExec, ...args] };
  }
  const execDir = path.dirname(process.execPath);
  const candidates =
    process.platform === "win32"
      ? [path.join(execDir, "node_modules", "npm", "bin", "npm-cli.js")]
      : [
          path.resolve(execDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
          path.join(execDir, "node_modules", "npm", "bin", "npm-cli.js"),
        ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return { command: process.execPath, args: [candidate, ...args] };
    }
  }
  if (process.platform === "win32") {
    return { command: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", "npm", ...args] };
  }
  return { command: "npm", args };
}

function runCommand(command, args, cwd, onLine, timeoutMs = 300_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    let output = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
      reject(new Error(`命令超时：${command} ${args.join(" ")}`));
    }, timeoutMs);
    timer.unref?.();

    const feed = (chunk) => {
      output += chunk;
      if (output.length > 512 * 1024) output = output.slice(-256 * 1024);
      for (const raw of chunk.split(/[\r\n]+/)) {
        const line = raw.trim();
        if (line) onLine(line);
      }
    };
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", feed);
    child.stderr?.on("data", feed);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (timedOut) return;
      if (code !== 0) {
        const tail = output
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .slice(-5)
          .join(" | ");
        reject(new Error(`退出码 ${code}：${command}${tail ? ` — ${tail}` : ""}`));
        return;
      }
      resolve(output);
    });
  });
}

function readJob(jobFilePath) {
  if (!jobFilePath || !fs.existsSync(jobFilePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(jobFilePath, "utf8"));
  } catch {
    return null;
  }
}

function writeJob(jobFilePath, job) {
  fs.mkdirSync(path.dirname(jobFilePath), { recursive: true });
  fs.writeFileSync(jobFilePath, JSON.stringify(job, null, 2), "utf8");
}

function appendLog(jobFilePath, job, level, message) {
  const logs = Array.isArray(job.logs) ? job.logs : [];
  logs.push({ at: new Date().toISOString(), stage: job.stage, level, message });
  job.logs = logs.slice(-200);
  writeJob(jobFilePath, job);
}

function startProgressServer(jobFilePath, host, port) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = req.url || "/";
      const current = readJob(jobFilePath);
      if (url.startsWith("/local/update/job")) {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ job: current }));
        return;
      }
      if (url.startsWith("/local/update/status")) {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            bootId: "offline-updater",
            currentVersion: current?.fromVersion || "",
            hasUpdate: true,
            job: current,
          }),
        );
        return;
      }
      res.writeHead(503, {
        "Content-Type": "text/html; charset=utf-8",
        "Retry-After": "2",
      });
      res.end(
        `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="refresh" content="2"><title>正在更新 Code Workspace…</title></head><body style="font-family:system-ui,sans-serif;padding:40px;color:#111827"><h2>正在安装系统更新（${current?.targetTag || ""}）…</h2><p>当前阶段：${current?.stage || "installing_deps"}</p><p>安装完成后服务将自动重启并刷新此页面。</p></body></html>`,
      );
    });
    server.once("error", () => resolve(null));
    server.listen(port, host, () => resolve(server));
  });
}

async function stopBackendIfNeeded(job, jobFilePath) {
  const pid = job.backendPid;
  if (!Number.isInteger(pid) || pid <= 0) return { wasLaunchd: false };
  if (process.platform === "darwin") {
    try {
      const { stdout } = await execFileAsync("launchctl", ["list"], { timeout: 3000 });
      for (const line of stdout.split(/\r?\n/)) {
        const match = /^(\d+)\s+\S+\s+(\S+)$/.exec(line.trim());
        if (match && Number(match[1]) === pid) {
          appendLog(jobFilePath, job, "info", `检测到本机后端由 launchd 托管（${match[2]}）`);
          return { wasLaunchd: true, launchdLabel: match[2] };
        }
      }
    } catch {
      // ignore
    }
  }
  appendLog(jobFilePath, job, "info", `正在停止旧版同机后端（PID ${pid}）…`);
  if (process.platform === "win32") {
    await execFileAsync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      timeout: 10_000,
      windowsHide: true,
    }).catch(() => undefined);
  } else {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // ignore
    }
  }
  await waitForPidExit(pid, 6000);
  return { wasLaunchd: false };
}

async function startBackend(job, jobFilePath, launchdLabel) {
  const customCmd = (process.env.CWM_BACKEND_RESTART_CMD || "").trim();
  if (customCmd) {
    const shellExe = process.platform === "win32" ? process.env.ComSpec || "cmd.exe" : "/bin/sh";
    const shellArgs =
      process.platform === "win32" ? ["/d", "/s", "/c", customCmd] : ["-lc", customCmd];
    await execFileAsync(shellExe, shellArgs, {
      cwd: job.repoRoot,
      timeout: 30_000,
      windowsHide: true,
    });
    return;
  }
  if (process.platform === "darwin" && launchdLabel) {
    const uid = typeof process.getuid === "function" ? process.getuid() : 501;
    await execFileAsync("launchctl", ["kickstart", "-k", `gui/${uid}/${launchdLabel}`], {
      timeout: 15_000,
    });
    return;
  }
  let host = "0.0.0.0";
  let port = "8000";
  try {
    const parsed = new URL(job.apiOrigin || "http://127.0.0.1:8000");
    if (parsed.port) port = parsed.port;
    if (parsed.hostname && parsed.hostname !== "localhost") host = parsed.hostname;
  } catch {
    // defaults
  }
  const backendDir = path.join(job.repoRoot, "backend");
  const logsDir = path.join(path.dirname(jobFilePath), "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const outFd = fs.openSync(path.join(logsDir, "backend-updater.log"), "a");
  try {
    const child = spawn("uv", ["run", "uvicorn", "app.main:app", "--host", host, "--port", port], {
      cwd: backendDir,
      detached: true,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", outFd, outFd],
      env: process.env,
    });
    child.unref();
  } finally {
    fs.closeSync(outFd);
  }
  appendLog(jobFilePath, job, "info", `已拉起新版同机后端（${host}:${port}）`);
}

export async function runOfflineUpdateJob(jobFilePath) {
  const job = readJob(jobFilePath);
  if (!job || !job.repoRoot || !job.targetTag) return false;

  const host = job.host || "127.0.0.1";
  const port = Number(job.port) || 4317;
  const gitExe = job.gitExe || "git";
  const server = await startProgressServer(jobFilePath, host, port);
  let headChanged = false;
  let stoppedBackend = null;

  try {
    job.stage = "updating_code";
    appendLog(jobFilePath, job, "info", `离线更新执行器已接管，正在切换代码至 ${job.targetTag}…`);
    const gitArgs = job.previousBranch
      ? ["merge", "--ff-only", job.targetCommit]
      : ["checkout", "--detach", `refs/tags/${job.targetTag}`];
    await runCommand(gitExe, gitArgs, job.repoRoot, (line) =>
      appendLog(jobFilePath, job, "info", line),
    );
    headChanged = true;

    if (job.diffSummary?.lockfileChanged) {
      job.stage = "installing_deps";
      appendLog(jobFilePath, job, "info", "主客户端句柄已释放，正在执行 npm ci…");
      const npmCi = resolveNpmCommand(["ci", "--no-audit", "--no-fund"]);
      await runCommand(npmCi.command, npmCi.args, job.repoRoot, (line) =>
        appendLog(jobFilePath, job, "info", line),
      );
    }

    job.stage = "building_frontend";
    appendLog(jobFilePath, job, "info", "正在重新构建前端产物（npm run build）…");
    const npmBuild = resolveNpmCommand(["run", "build"]);
    await runCommand(npmBuild.command, npmBuild.args, job.repoRoot, (line) =>
      appendLog(jobFilePath, job, "info", line),
    );

    if (job.syncBackend && job.backendMode === "local_source" && job.diffSummary?.backendChanged) {
      job.stage = "syncing_backend";
      const backendDir = path.join(job.repoRoot, "backend");
      if (job.diffSummary.uvLockChanged) {
        appendLog(jobFilePath, job, "info", "正在同步后端依赖（uv sync --frozen）…");
        await runCommand("uv", ["sync", "--frozen"], backendDir, (line) =>
          appendLog(jobFilePath, job, "info", line),
        );
      }
      stoppedBackend = await stopBackendIfNeeded(job, jobFilePath);
      if (Array.isArray(job.diffSummary.migrations) && job.diffSummary.migrations.length > 0) {
        appendLog(
          jobFilePath,
          job,
          "info",
          "正在执行数据库表结构迁移（uv run alembic upgrade head）…",
        );
        await runCommand("uv", ["run", "alembic", "upgrade", "head"], backendDir, (line) =>
          appendLog(jobFilePath, job, "info", line),
        );
        job.appliedMigrations = job.diffSummary.migrations.map((m) => m.revision);
        writeJob(jobFilePath, job);
      }
      await startBackend(job, jobFilePath, stoppedBackend.launchdLabel);
      stoppedBackend = null;
    }

    job.stage = "restarting";
    job.offlineApplied = true;
    appendLog(jobFilePath, job, "info", "离线更新完成，正在拉起新版客户端…");
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    job.error = message;
    appendLog(jobFilePath, job, "error", `离线更新失败：${message}`);
    if (headChanged && job.previousHead) {
      try {
        const rbArgs = job.previousBranch
          ? ["reset", "--hard", job.previousHead]
          : ["checkout", "--detach", job.previousHead];
        await runCommand(gitExe, rbArgs, job.repoRoot, (line) =>
          appendLog(jobFilePath, job, "info", line),
        );
        if (job.diffSummary?.lockfileChanged) {
          const npmCi = resolveNpmCommand(["ci", "--no-audit", "--no-fund"]);
          await runCommand(npmCi.command, npmCi.args, job.repoRoot, () => undefined).catch(
            () => undefined,
          );
        }
        const npmBuild = resolveNpmCommand(["run", "build"]);
        await runCommand(npmBuild.command, npmBuild.args, job.repoRoot, () => undefined).catch(
          () => undefined,
        );
        if (stoppedBackend && !stoppedBackend.wasLaunchd) {
          await startBackend(job, jobFilePath).catch(() => undefined);
        }
        job.rolledBack = true;
        job.stage = "rolled_back";
        job.finishedAt = new Date().toISOString();
        appendLog(jobFilePath, job, "warn", "已自动回滚至更新前版本，正在恢复客户端…");
      } catch (rbError) {
        job.rollbackError = rbError instanceof Error ? rbError.message : String(rbError);
        job.stage = "failed";
        job.finishedAt = new Date().toISOString();
        appendLog(jobFilePath, job, "error", `回滚失败：${job.rollbackError}`);
      }
    } else {
      job.stage = "failed";
      job.finishedAt = new Date().toISOString();
      writeJob(jobFilePath, job);
    }
    return false;
  } finally {
    if (server) {
      await new Promise((resolve) => server.close(() => resolve(undefined)));
    }
  }
}

export function spawnClientProcess(repoRoot, forwardedArgs = []) {
  const frontendDir = path.join(repoRoot, "frontend");
  const tsxCli = path.join(repoRoot, "node_modules", "tsx", "dist", "cli.mjs");
  const mainTs = path.join(frontendDir, "client", "main.ts");
  const child = spawn(process.execPath, [tsxCli, mainTs, ...forwardedArgs], {
    cwd: frontendDir,
    detached: true,
    shell: false,
    windowsHide: true,
    stdio: "ignore",
    env: process.env,
  });
  child.unref();
}

async function runLaunchdFallback(serviceLabel, host, port, waitPid) {
  await waitForPidExit(waitPid, 8000);
  const deadline = Date.now() + 1800;
  while (Date.now() < deadline) {
    if (await canConnectPort(host, port)) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : 501;
  // 幂等 kickstart（不加 -k）：若 KeepAlive 刚好拉起则为空操作，绝不误杀新进程
  await execFileAsync("launchctl", ["kickstart", `gui/${uid}/${serviceLabel}`], {
    timeout: 10_000,
  }).catch(() => undefined);
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  const args = process.argv.slice(2);
  const getArg = (flag) => {
    const idx = args.indexOf(flag);
    return idx >= 0 ? args[idx + 1] || "" : "";
  };
  const mode = getArg("--mode");
  const waitPid = Number(getArg("--wait-pid") || "0");
  const host = getArg("--host") || "127.0.0.1";
  const port = Number(getArg("--port") || "4317");
  const repoRoot = getArg("--repo-root");
  const jobFile = getArg("--job-file");
  const serviceLabel = getArg("--service-label");
  const extraIdx = args.indexOf("--");
  const forwardedArgs = extraIdx >= 0 ? args.slice(extraIdx + 1) : [];

  (async () => {
    await waitForPidExit(waitPid, 10_000);
    if (mode === "launchd-fallback" && serviceLabel) {
      await runLaunchdFallback(serviceLabel, host, port, waitPid);
      return;
    }
    if (mode === "offline-update" && jobFile) {
      await runOfflineUpdateJob(jobFile);
      if (repoRoot) spawnClientProcess(repoRoot, forwardedArgs);
      return;
    }
    if (mode === "respawn-only" && repoRoot) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      spawnClientProcess(repoRoot, forwardedArgs);
    }
  })().catch(() => process.exit(1));
}
