import type { Ide } from "../contracts.ts";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openPlatformUri } from "../platform/uri.ts";
import {
  appBundleBinary,
  commandOnPath,
  launchAntigravity,
  launchIntelliJIdea,
  macApplication,
  macBundleBinary,
} from "./commands.ts";
import { resolveCursorAgent } from "./cursor-agent.ts";
import { resolveGrokCli } from "./grok-cli.ts";
import { spawnIdeCommand } from "./process.ts";
import {
  launchWindowsCli,
  launchWindowsDesktopApp,
  windowsCliShim,
  windowsCodexExecutable,
} from "./windows.ts";

export function launchIde(
  workspaceFile: string,
  ide: Ide,
  configuredCommand = "",
  targetKind: "workspace" | "directory" = "workspace",
): Promise<void> {
  if (
    !path.isAbsolute(workspaceFile) ||
    (targetKind === "workspace" && !workspaceFile.endsWith(".code-workspace")) ||
    !fs.existsSync(workspaceFile)
  ) {
    return Promise.reject(new Error("Workspace 文件不存在或路径无效：" + workspaceFile));
  }
  if (targetKind === "directory" && !fs.statSync(workspaceFile).isDirectory())
    return Promise.reject(new Error("仓库目录不存在"));
  const workingDirectory = targetKind === "directory" ? workspaceFile : path.dirname(workspaceFile);
  const cliCommands: Partial<Record<Ide, string>> = {
    "grok-cli": "grok",
    "codex-cli": "codex",
    "cursor-cli": "cursor-agent",
    "opencode-cli": "opencode",
    "claudecode-cli": "claude",
  };
  if (cliCommands[ide]) {
    if (process.platform === "win32")
      return launchWindowsCli(ide, configuredCommand, cliCommands[ide]!, workingDirectory);
    if (process.platform !== "darwin")
      return Promise.reject(new Error("系统默认终端启动目前仅接入 macOS 和 Windows"));
    const command =
      ide === "cursor-cli"
        ? resolveCursorAgent(configuredCommand)
        : ide === "grok-cli"
          ? resolveGrokCli(configuredCommand)
          : configuredCommand || cliCommands[ide]!;
    const quote = (value: string) => "'" + value.replace(/'/g, "'\"'\"'") + "'";
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-launch-"));
    const script = path.join(directory, ide + ".command");
    const shell =
      process.env.SHELL && path.isAbsolute(process.env.SHELL) ? process.env.SHELL : "/bin/zsh";
    const invocation =
      "if command -v " +
      quote(command) +
      " >/dev/null 2>&1; then exec " +
      quote(command) +
      "; else printf '%s\\n' " +
      quote("Command not found: " + command + ". Configure its path in Workbench settings.") +
      "; read reply; fi";
    fs.writeFileSync(
      script,
      [
        "#!/bin/sh",
        "rm -f -- " + quote(script),
        "rmdir -- " + quote(directory),
        "unset ELECTRON_RUN_AS_NODE VSCODE_IPC_HOOK_CLI",
        "cd " + quote(workingDirectory) + " || exit 1",
        "exec " + quote(shell) + " -ilc " + quote(invocation),
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
    return new Promise((resolve, reject) => {
      const child = spawn("/usr/bin/open", [script], { stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      const cleanup = () => {
        fs.rmSync(script, { force: true });
        try {
          fs.rmdirSync(directory);
        } catch {}
      };
      const timer = setTimeout(() => {
        child.kill();
        cleanup();
        reject(new Error("启动默认终端超时"));
      }, 20_000);
      child.stderr?.on("data", (data: Buffer) => {
        stderr = (stderr + data.toString()).slice(-8000);
      });
      child.once("error", (error) => {
        clearTimeout(timer);
        cleanup();
        reject(error);
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else {
          cleanup();
          reject(new Error("无法启动系统默认终端：" + stderr.trim()));
        }
      });
    });
  }
  if (ide === "claude" || ide === "opencode") {
    if (process.platform === "win32") return launchWindowsDesktopApp(ide, workingDirectory);
    if (process.platform !== "darwin") {
      return openPlatformUri(
        (ide === "opencode" ? "opencode://open-project?directory=" : "claude://code/new?folder=") +
          encodeURIComponent(workingDirectory),
      );
    }
    const url =
      (ide === "opencode" ? "opencode://open-project?directory=" : "claude://code/new?folder=") +
      encodeURIComponent(workingDirectory);
    return new Promise((resolve, reject) => {
      const child = spawn("/usr/bin/open", [url], { stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      const timeout = setTimeout(() => {
        child.kill();
        reject(new Error("打开桌面应用超时，请检查应用安装"));
      }, 20_000);
      child.stderr?.on("data", (data: Buffer) => {
        stderr = (stderr + data.toString()).slice(-8000);
      });
      child.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      child.once("close", (code) => {
        clearTimeout(timeout);
        if (code === 0) resolve();
        else
          reject(new Error("无法打开 " + ide + "，请确认已安装最新版桌面应用：" + stderr.trim()));
      });
    });
  }
  if (ide === "idea") return launchIntelliJIdea(workingDirectory, configuredCommand);
  if (ide === "antigravity") return launchAntigravity(workingDirectory, configuredCommand);
  const cursorLike = ide === "cursor" || ide === "cursor-agent";
  const grokBuild = ide === "grok-build";
  let command =
    configuredCommand ||
    (ide === "codex"
      ? process.env.CWM_CODEX_PATH
      : grokBuild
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
  if (!command && ide !== "codex" && process.platform === "darwin") {
    command = grokBuild
      ? commandOnPath("grok-build") ||
        macBundleBinary("Grok Build.app", "grok-build") ||
        macBundleBinary("Cursor.app", "grok-build") ||
        macApplication("Grok Build.app")
      : macBundleBinary(cursorLike ? "Cursor.app" : "Visual Studio Code.app", bundleBinary);
  }
  if (
    !command &&
    process.platform === "win32" &&
    (cursorLike || grokBuild || ide === "vscode" || ide === "codex")
  ) {
    command =
      ide === "codex"
        ? windowsCodexExecutable()
        : grokBuild
          ? windowsCliShim("grok-build") || commandOnPath("grok-build")
          : windowsCliShim(cursorLike ? "cursor" : "vscode") ||
            commandOnPath(cursorLike ? "cursor" : "code");
    if (!command)
      return Promise.reject(
        new Error(
          "未找到 " +
            (ide === "codex"
              ? "Codex"
              : grokBuild
                ? "Grok Build"
                : cursorLike
                  ? "Cursor"
                  : "VS Code") +
            "。请安装，或在设置中填写启动命令的完整路径",
        ),
      );
  }
  command ||= ide === "codex" ? "codex" : grokBuild ? "grok-build" : cursorLike ? "cursor" : "code";
  if (process.platform === "darwin" && command.endsWith(".app")) {
    const openArgs =
      ide === "cursor-agent" || ide === "grok-build"
        ? ["-a", command, "--args", "--classic", workingDirectory]
        : ["-a", command, workingDirectory];
    return spawnIdeCommand("/usr/bin/open", openArgs, grokBuild ? "Grok Build" : ide);
  }
  const args =
    ide === "codex"
      ? ["app", workingDirectory]
      : ide === "cursor-agent" || ide === "grok-build"
        ? ["--classic", workingDirectory]
        : ["--new-window", workspaceFile];
  if (process.platform === "win32") return spawnIdeCommand(command, args, ide);
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.VSCODE_IPC_HOOK_CLI;
    const child = spawn(command, args, { env, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error("IDE 启动命令超时，请检查应用窗口或设置中的 CLI 路径"));
    }, 20_000);
    child.stderr?.on("data", (data: Buffer) => {
      stderr = (stderr + data.toString()).slice(-8000);
    });
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(new Error("无法启动 " + ide + "：" + error.message));
    });
    child.once("close", (code) => {
      clearTimeout(timeout);
      if (code === 0) resolve();
      else
        reject(
          new Error(
            ide +
              " 启动失败（退出码 " +
              code +
              "）：" +
              (stderr.trim() || "请检查 IDE 安装及 CLI 路径"),
          ),
        );
    });
  });
}
