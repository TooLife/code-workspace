/**
 * 跨平台本机剪贴板写入工具（macOS `pbcopy` / Windows PowerShell `Set-Clipboard`）。
 * 通过 stdin 传 UTF-8 原文，不经 shell 字符串插值；失败或测试禁用时静默返回 false，不阻断工具启动。
 */
import { spawn } from "node:child_process";

export function clipboardInvocation(
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[] } | null {
  if (platform === "darwin") {
    return { command: "/usr/bin/pbcopy", args: [] };
  }
  if (platform === "win32") {
    const script =
      "[Console]::InputEncoding = [System.Text.Encoding]::UTF8; " +
      "Set-Clipboard -Value ([Console]::In.ReadToEnd())";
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
  return null;
}

export function writeSystemClipboard(
  text: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  const clean = text.trim();
  if (!clean || process.env.CWM_DISABLE_CLIPBOARD === "1") {
    return Promise.resolve(false);
  }
  const invocation = clipboardInvocation(platform);
  if (!invocation) return Promise.resolve(false);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const child = spawn(invocation.command, invocation.args, {
      stdio: ["pipe", "ignore", "ignore"],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish(false);
    }, 4000);
    timer.unref();
    child.once("error", () => finish(false));
    child.once("close", (code) => finish(code === 0));
    try {
      child.stdin?.end(clean, "utf8");
    } catch {
      finish(false);
    }
  });
}
