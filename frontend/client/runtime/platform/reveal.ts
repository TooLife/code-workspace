/**
 * 跨平台本机文件定位与编辑器打开封装（支持 macOS 与 Windows）。
 * 所有路径参数均以数组直传，严禁拼入 shell 字符串。
 */
import fs from "node:fs";
import path from "node:path";
import type { Ide } from "../contracts.ts";
import {
  appBundleBinary,
  commandOnPath,
  launchIntelliJIdea,
  macApplication,
  macBundleBinary,
} from "../tools/commands.ts";
import { spawnIdeCommand } from "../tools/process.ts";
import { windowsCliShim } from "../tools/windows.ts";
import { spawnPlatformCommand } from "./uri.ts";

export function revealInFileManagerInvocation(
  absPath: string,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[] } {
  if (platform === "darwin") {
    return { command: "/usr/bin/open", args: ["-R", absPath] };
  }
  if (platform === "win32") {
    const winTarget = path.win32.resolve(absPath);
    return { command: "explorer.exe", args: [`/select,${winTarget}`] };
  }
  return { command: "xdg-open", args: [path.dirname(absPath)] };
}

/** 在 Finder（macOS）或文件资源管理器（Windows）中高亮定位目标文件或目录。 */
export async function revealInFileManager(absPath: string): Promise<void> {
  const resolved = path.resolve(absPath);
  if (!path.isAbsolute(resolved) || !fs.existsSync(resolved)) {
    throw new Error("目标文件或目录不存在：" + resolved);
  }
  const invocation = revealInFileManagerInvocation(resolved);
  await spawnPlatformCommand(invocation.command, invocation.args, "文件管理器");
}

/** 在本机受支持的编辑器/IDE 中直接打开指定文件（不走 workspace 约束）。 */
export async function openFileInEditor(
  absPath: string,
  ide: Ide = "vscode",
  configuredCommand = "",
): Promise<void> {
  const resolved = path.resolve(absPath);
  if (!path.isAbsolute(resolved) || !fs.existsSync(resolved)) {
    throw new Error("目标文件不存在：" + resolved);
  }
  if (ide === "idea") {
    return launchIntelliJIdea(resolved, configuredCommand);
  }
  const cursorLike = ide === "cursor" || ide === "cursor-agent";
  const grokBuild = ide === "grok-build";
  let command =
    configuredCommand ||
    (grokBuild
      ? process.env.CWM_GROK_BUILD_PATH
      : cursorLike
        ? process.env.CWM_CURSOR_PATH
        : process.env.CWM_VSCODE_PATH) ||
    "";
  const bundleBinary = cursorLike ? "cursor" : "code";

  if (command) {
    command = grokBuild
      ? appBundleBinary(command, "grok-build") ||
        appBundleBinary(command, "cursor") ||
        appBundleBinary(command, "code") ||
        command
      : appBundleBinary(command, bundleBinary) || command;
  }

  if (!command && process.platform === "darwin") {
    command = grokBuild
      ? commandOnPath("grok-build") ||
        macBundleBinary("Grok Build.app", "grok-build") ||
        macBundleBinary("Cursor.app", "grok-build") ||
        macApplication("Grok Build.app")
      : macBundleBinary(cursorLike ? "Cursor.app" : "Visual Studio Code.app", bundleBinary);
  }

  if (!command && process.platform === "win32") {
    command = grokBuild
      ? windowsCliShim("grok-build") || commandOnPath("grok-build")
      : windowsCliShim(cursorLike ? "cursor" : "vscode") ||
        commandOnPath(cursorLike ? "cursor" : "code");
  }

  command ||= grokBuild ? "grok-build" : cursorLike ? "cursor" : "code";

  if (process.platform === "darwin" && command.endsWith(".app")) {
    return spawnIdeCommand(
      "/usr/bin/open",
      ["-a", command, resolved],
      grokBuild ? "Grok Build" : cursorLike ? "Cursor" : "VS Code",
    );
  }
  return spawnIdeCommand(
    command,
    [resolved],
    grokBuild ? "Grok Build" : cursorLike ? "Cursor" : "VS Code",
  );
}
