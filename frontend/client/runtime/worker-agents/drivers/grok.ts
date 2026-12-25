/**
 * Grok Worker Agent Driver（ACP-First + Stream-JSON 过渡 + Grok Build 桌面交接）。
 * 探测优先级：
 * 1. `acp`：自定义 ACP 命令或 `grok-acp`（待官方发布 ACP 适配器后零改自动升级）
 * 2. `stream_json`：`grok -p <prompt> --output-format stream-json --permission-mode ...`
 * 3. `desktop_handoff`：本机已装 Grok Build 桌面应用时的透明交接回退
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { launchIde } from "../../tools/launch.ts";
import { macApplication, macBundleBinary } from "../../tools/commands.ts";
import { windowsCliShim } from "../../tools/windows.ts";
import { capabilitiesForTransport, pickPreferredTransport, resolveExecutable } from "../probe.ts";
import { AcpSession } from "../transports/acp-session.ts";
import { DesktopHandoffSession } from "../transports/desktop-handoff-session.ts";
import { StreamJsonSession } from "../transports/stream-json-session.ts";
import type {
  WorkerAgentAvailability,
  WorkerAgentDriver,
  WorkerAgentOverrides,
  WorkerSession,
  WorkerSessionInitOptions,
  WorkerTransportProbe,
} from "../types.ts";

function resolveGrokDesktopApp(configured = ""): string {
  if (configured && fs.existsSync(configured)) return configured;
  if (process.platform === "darwin") {
    return (
      resolveExecutable(["grok-build"]) ||
      macBundleBinary("Grok Build.app", "grok-build") ||
      macApplication("Grok Build.app")
    );
  }
  if (process.platform === "win32") {
    return windowsCliShim("grok-build") || resolveExecutable(["grok-build"]);
  }
  return resolveExecutable(["grok-build"]);
}

export const grokWorkerDriver: WorkerAgentDriver = {
  id: "grok",
  displayName: "Grok",
  shortLabel: "Grok",
  installHint:
    "推荐安装 `grok` CLI（或 `grok-acp`）启用无头流式执行，或安装 Grok Build App 使用桌面交接。",

  detect(overrides?: WorkerAgentOverrides["grok"]): WorkerAgentAvailability {
    const home = os.homedir();
    const acpExe = resolveExecutable([
      overrides?.acpCommand,
      process.env.CWM_GROK_ACP_PATH,
      "grok-acp",
    ]);
    const cliExe = resolveExecutable([
      overrides?.cliCommand,
      process.env.CWM_GROK_CLI_PATH,
      process.platform === "win32"
        ? path.join(home, ".grok", "bin", "grok.exe")
        : path.join(home, ".grok", "bin", "grok"),
      "grok",
    ]);
    const desktopApp = resolveGrokDesktopApp(overrides?.appCommand || "");
    const desktopAvailable = Boolean(desktopApp && fs.existsSync(desktopApp));

    const transports: WorkerTransportProbe[] = [
      {
        kind: "acp",
        available: Boolean(acpExe),
        ...(acpExe ? { executable: acpExe, args: [] } : {}),
        note: acpExe ? "ACP 双向会话（grok-acp）" : "未检测到 grok-acp",
      },
      {
        kind: "stream_json",
        available: Boolean(cliExe),
        ...(cliExe ? { executable: cliExe } : {}),
        note: cliExe ? "Stream-JSON 通道（grok -p）" : "未检测到 grok CLI",
      },
      {
        kind: "desktop_handoff",
        available: desktopAvailable,
        ...(desktopAvailable ? { executable: desktopApp } : {}),
        note: desktopAvailable
          ? "已检测到 Grok Build App（交接简报 + 剪贴板 + 会话产物回流）"
          : "未检测到 Grok Build App",
      },
    ];

    const chosen = pickPreferredTransport(transports, overrides?.preferredTransport);
    return {
      agentId: "grok",
      displayName: this.displayName,
      shortLabel: this.shortLabel,
      available: Boolean(chosen),
      activeTransport: chosen?.kind ?? null,
      transports,
      capabilities: capabilitiesForTransport(chosen?.kind ?? null),
      installHint: this.installHint,
    };
  },

  async createSession(
    options: WorkerSessionInitOptions,
    overrides?: WorkerAgentOverrides["grok"],
  ): Promise<WorkerSession> {
    const availability = this.detect(overrides);
    const chosen = availability.transports.find(
      (t) => t.kind === availability.activeTransport && t.available,
    );
    if (!chosen) {
      throw new Error(
        `本机未检测到 Grok（grok-acp、grok CLI 或 Grok Build App）。${this.installHint}`,
      );
    }

    if (chosen.kind === "acp" && chosen.executable) {
      return await AcpSession.connect(chosen.executable, chosen.args ?? [], options);
    }

    if (chosen.kind === "stream_json" && chosen.executable) {
      return new StreamJsonSession(
        chosen.executable,
        ({ executable, prompt, permissionMode, resumeSessionId, additionalDirectories }) => {
          const grokPerm =
            permissionMode === "plan"
              ? "plan"
              : permissionMode === "auto"
                ? "bypassPermissions"
                : "acceptEdits";
          const args = [
            "-p",
            prompt,
            "--output-format",
            "stream-json",
            "--permission-mode",
            grokPerm,
          ];
          if (permissionMode === "auto") args.push("--always-approve");
          if (resumeSessionId) args.push("--resume", resumeSessionId);
          for (const dir of additionalDirectories ?? []) {
            args.push("--add-dir", dir);
          }
          return { command: executable, args };
        },
        options,
      );
    }

    return new DesktopHandoffSession(
      "Grok Build App",
      (cwd) => launchIde(cwd, "grok-build", overrides?.appCommand || "", "directory"),
      options,
    );
  },
};
