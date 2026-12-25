/**
 * Antigravity Worker Agent Driver（ACP-First 标杆实现）。
 * 探测优先级：
 * 1. `acp`：`agy acp`（官方标准 ACP JSON-RPC 2.0 双向会话 + 原生 MCP 注入 + 实时 Plan + 权限交互）
 * 2. `stream_json`：`agy -p <prompt> --output-format stream-json --mode <plan|accept-edits>`
 * 3. `desktop_handoff`：本机仅装 `Antigravity.app` / `Antigravity.exe` 时透明交接打开并注入简报与 Project
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { launchAntigravity, resolveAntigravityAgent } from "../../tools/commands.ts";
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

export function resolveAntigravityCliExecutable(configured = ""): string {
  const home = os.homedir();
  const platformCandidates =
    process.platform === "win32"
      ? [
          configured,
          process.env.CWM_ANTIGRAVITY_CLI_PATH,
          path.join(home, ".gemini", "antigravity-cli", "bin", "agy.exe"),
          path.join(home, ".gemini", "antigravity-cli", "bin", "agy.cmd"),
          path.join(process.env.LOCALAPPDATA || "", "Programs", "antigravity-cli", "agy.exe"),
          "agy",
        ]
      : [
          configured,
          process.env.CWM_ANTIGRAVITY_CLI_PATH,
          path.join(home, ".gemini", "antigravity-cli", "bin", "agy"),
          path.join(home, ".local", "bin", "agy"),
          "/opt/homebrew/bin/agy",
          "/usr/local/bin/agy",
          "agy",
        ];
  return resolveExecutable(platformCandidates);
}

export const antigravityWorkerDriver: WorkerAgentDriver = {
  id: "antigravity",
  displayName: "Antigravity",
  shortLabel: "Antigravity",
  installHint:
    "安装 Antigravity CLI（`agy`）解锁 ACP 后台流式与双向权限审批，或安装 Antigravity App 使用桌面交接。",

  detect(overrides?: WorkerAgentOverrides["antigravity"]): WorkerAgentAvailability {
    const customAcp = resolveExecutable([overrides?.acpCommand]);
    const agyCli = resolveAntigravityCliExecutable(overrides?.cliCommand || "");
    const desktopApp = resolveAntigravityAgent(overrides?.appCommand || "");
    const desktopAvailable = Boolean(desktopApp && fs.existsSync(desktopApp));

    const acpExe = customAcp || agyCli;
    const acpArgs = customAcp ? [] : ["acp"];

    const transports: WorkerTransportProbe[] = [
      {
        kind: "acp",
        available: Boolean(acpExe),
        ...(acpExe ? { executable: acpExe, args: acpArgs } : {}),
        note: acpExe ? "官方 ACP 双向会话（agy acp）" : "未检测到 agy CLI",
      },
      {
        kind: "stream_json",
        available: Boolean(agyCli),
        ...(agyCli ? { executable: agyCli } : {}),
        note: agyCli ? "无头 Stream-JSON 通道（agy -p）" : "未检测到 agy CLI",
      },
      {
        kind: "desktop_handoff",
        available: desktopAvailable,
        ...(desktopAvailable ? { executable: desktopApp } : {}),
        note: desktopAvailable
          ? "已检测到 Antigravity App（交接简报 + 剪贴板 + brain 产物自动回流）"
          : "未检测到 Antigravity App",
      },
    ];

    const chosen = pickPreferredTransport(transports, overrides?.preferredTransport);
    return {
      agentId: "antigravity",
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
    overrides?: WorkerAgentOverrides["antigravity"],
  ): Promise<WorkerSession> {
    const availability = this.detect(overrides);
    const chosen = availability.transports.find(
      (t) => t.kind === availability.activeTransport && t.available,
    );
    if (!chosen) {
      throw new Error(
        `本机未检测到 Antigravity（agy CLI 或 Antigravity App）。${this.installHint}`,
      );
    }

    if (chosen.kind === "acp" && chosen.executable) {
      return await AcpSession.connect(chosen.executable, chosen.args ?? ["acp"], options);
    }

    if (chosen.kind === "stream_json" && chosen.executable) {
      return new StreamJsonSession(
        chosen.executable,
        ({ executable, prompt, permissionMode, resumeSessionId }) => {
          const args = ["-p", prompt, "--output-format", "stream-json"];
          if (permissionMode === "plan") args.push("--mode", "plan");
          else if (permissionMode === "auto") args.push("--dangerously-skip-permissions");
          else args.push("--mode", "accept-edits");
          if (resumeSessionId) args.push("--conversation", resumeSessionId);
          return { command: executable, args };
        },
        options,
      );
    }

    return new DesktopHandoffSession(
      "Antigravity App",
      (cwd) => launchAntigravity(cwd, overrides?.appCommand || ""),
      options,
    );
  },
};
