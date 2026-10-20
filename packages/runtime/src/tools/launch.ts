import type { Ide } from "@code-workspace/contracts";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openPlatformUri } from "../platform/uri.ts";
import { launchIntelliJIdea } from "./commands.ts";
import { resolveCursorAgent } from "./cursor-agent.ts";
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
  const cursorLike = ide === "cursor" || ide === "cursor-agent";
  let command =
    configuredCommand ||
    (ide === "codex"
      ? process.env.CWM_CODEX_PATH
      : cursorLike
        ? process.env.CWM_CURSOR_PATH
        : process.env.CWM_VSCODE_PATH) ||
    "";
  if (!command && ide !== "codex" && process.platform === "darwin") {
    const app = cursorLike ? "Cursor.app" : "Visual Studio Code.app";
    const binary = cursorLike ? "cursor" : "code";
    const candidates = [
      path.join("/Applications", app, "Contents/Resources/app/bin", binary),
      path.join(os.homedir(), "Applications", app, "Contents/Resources/app/bin", binary),
    ];
    command = candidates.find((candidate) => fs.existsSync(candidate)) || "";
  }
  if (
    !command &&
    process.platform === "win32" &&
    (cursorLike || ide === "vscode" || ide === "codex")
  ) {
    command =
      ide === "codex" ? windowsCodexExecutable() : windowsCliShim(cursorLike ? "cursor" : "vscode");
    if (!command)
      return Promise.reject(
        new Error(
          "未找到 " +
            (ide === "codex" ? "Codex" : cursorLike ? "Cursor" : "VS Code") +
            "。请安装，或在设置中填写启动命令的完整路径",
        ),
      );
  }
  command ||= ide === "codex" ? "codex" : cursorLike ? "cursor" : "code";
  const args =
    ide === "codex"
      ? ["app", workingDirectory]
      : ide === "cursor-agent"
        ? [workingDirectory]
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
