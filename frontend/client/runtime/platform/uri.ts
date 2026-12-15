import { spawn } from "node:child_process";
export function uriInvocation(target: string, platform: NodeJS.Platform = process.platform) {
  if (platform === "darwin") return { command: "/usr/bin/open", args: [target] };
  if (platform === "win32")
    return { command: "rundll32.exe", args: ["url.dll,FileProtocolHandler", target] };
  return { command: "xdg-open", args: [target] };
}
export function windowsInvocation(command: string, args: string[]) {
  const quote = (s: string) => "'" + s.replaceAll("'", "''") + "'";
  const script = "& " + [command, ...args].map(quote).join(" ") + "; exit $LASTEXITCODE";
  return {
    command: "powershell.exe",
    args: [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64"),
    ],
  };
}
export function spawnPlatformCommand(
  command: string,
  args: string[],
  label: string,
): Promise<void> {
  const invocation =
    process.platform === "win32" ? windowsInvocation(command, args) : { command, args };
  return new Promise((resolve, reject) => {
    const child = spawn(invocation.command, invocation.args, {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(label + "启动超时"));
    }, 20000);
    child.stderr?.on("data", (data) => {
      stderr = (stderr + String(data)).slice(-2000);
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(label + "启动失败：" + stderr.trim()));
    });
  });
}
export async function openPlatformUri(target: string) {
  const invocation = uriInvocation(target);
  await spawnPlatformCommand(invocation.command, invocation.args, "应用");
}
