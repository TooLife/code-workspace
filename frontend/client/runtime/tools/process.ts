import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";

// Windows 不解析 shebang。显式配置的 Node 模块统一交给当前 Node，参数保持原样，不经过命令解释器。
export function resolveToolInvocation(command: string, args: string[]) {
  if (path.isAbsolute(command) && /\.[cm]js$/i.test(command)) {
    return { command: process.execPath, args: [command, ...args] };
  }
  return { command, args };
}

// 沿用托管 CLI 的 3 秒退出宽限期，再留 2 秒等待系统回收管道和工作目录句柄。
const TERMINATE_GRACE_MS = 3000;
const PROCESS_CLOSE_TIMEOUT_MS = TERMINATE_GRACE_MS + 2000;

export function terminateProcessTree(child: ChildProcess): void {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const forceStop = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  };
  if (process.platform === "win32") {
    const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    killer.once("error", forceStop);
    killer.once("exit", (code) => {
      if (code !== 0) forceStop();
    });
    killer.unref();
  } else {
    child.kill("SIGTERM");
  }
  const timer = setTimeout(forceStop, TERMINATE_GRACE_MS);
  timer.unref();
  child.once("close", () => clearTimeout(timer));
}

// 关闭标准流后进程才彻底释放 Windows 工作目录。启动时订阅，避免错过快速退出。
export function trackProcessClose(child: ChildProcess) {
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  return () => waitForProcessRelease(closed);
}

export function waitForProcessRelease(closed: Promise<void>) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("等待 Agent 进程释放资源超时")),
      PROCESS_CLOSE_TIMEOUT_MS,
    );
    closed.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export function quoteWindows(value: string): string {
  if (!/[\s"&|<>^]/.test(value)) return value;
  return '"' + value.replace(/"/g, '""') + '"';
}
export function spawnIdeCommand(command: string, args: string[], label: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.VSCODE_IPC_HOOK_CLI;
    const windowsShim = process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
    const file = windowsShim ? process.env.ComSpec || "cmd.exe" : command;
    const argv = windowsShim
      ? ["/d", "/s", "/c", [quoteWindows(command), ...args.map(quoteWindows)].join(" ")]
      : args;
    const invocation = resolveToolInvocation(file, argv);
    const child = spawn(invocation.command, invocation.args, {
      env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error(label + " 启动命令超时，请检查应用窗口或设置中的 CLI 路径"));
    }, 20_000);
    child.stderr?.on("data", (data: Buffer) => {
      stderr = (stderr + data.toString()).slice(-8000);
    });
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(new Error("无法启动 " + label + "：" + error.message));
    });
    child.once("close", (code) => {
      clearTimeout(timeout);
      if (code === 0) resolve();
      else
        reject(
          new Error(
            label +
              " 启动失败（退出码 " +
              code +
              "）：" +
              (stderr.trim() || "请检查 IDE 安装及 CLI 路径"),
          ),
        );
    });
  });
}
