import { spawn } from "node:child_process";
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
    const child = spawn(file, argv, { env, stdio: ["ignore", "ignore", "pipe"] });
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
