/**
 * Codex Worker Agent Driver（ACP-First）。
 * 探测优先级：
 * 1. `acp`：`codex-acp`（官方 Zed ACP 适配器，支持 macOS & Windows 原生二进制 + 双向审批与 MCP）
 * 2. `stream_json`：`codex exec [-s read-only | --full-auto] <prompt>`
 */
import { windowsCodexExecutable } from "../../tools/windows.ts";
import { capabilitiesForTransport, pickPreferredTransport, resolveExecutable } from "../probe.ts";
import { AcpSession } from "../transports/acp-session.ts";
import { StreamJsonSession } from "../transports/stream-json-session.ts";
import type {
  WorkerAgentAvailability,
  WorkerAgentDriver,
  WorkerAgentOverrides,
  WorkerSession,
  WorkerSessionInitOptions,
  WorkerTransportProbe,
} from "../types.ts";

export const codexWorkerDriver: WorkerAgentDriver = {
  id: "codex",
  displayName: "Codex",
  shortLabel: "Codex",
  installHint: "推荐安装 `@zed-industries/codex-acp`（ACP 双向协议）或 OpenAI `codex` CLI。",

  detect(overrides?: WorkerAgentOverrides["codex"]): WorkerAgentAvailability {
    const acpExe = resolveExecutable([
      overrides?.acpCommand,
      process.env.CWM_CODEX_ACP_PATH,
      "codex-acp",
    ]);
    const cliExe = resolveExecutable([
      overrides?.cliCommand,
      process.env.CWM_CODEX_PATH,
      process.platform === "win32" ? windowsCodexExecutable() : "",
      "codex",
    ]);

    const transports: WorkerTransportProbe[] = [
      {
        kind: "acp",
        available: Boolean(acpExe),
        ...(acpExe ? { executable: acpExe, args: [] } : {}),
        note: acpExe ? "官方 ACP 双向会话（codex-acp）" : "未检测到 codex-acp",
      },
      {
        kind: "stream_json",
        available: Boolean(cliExe),
        ...(cliExe ? { executable: cliExe } : {}),
        note: cliExe ? "非交互 CLI 通道（codex exec）" : "未检测到 codex CLI",
      },
    ];

    const chosen = pickPreferredTransport(transports, overrides?.preferredTransport);
    return {
      agentId: "codex",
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
    overrides?: WorkerAgentOverrides["codex"],
  ): Promise<WorkerSession> {
    const availability = this.detect(overrides);
    const chosen = availability.transports.find(
      (t) => t.kind === availability.activeTransport && t.available,
    );
    if (!chosen || !chosen.executable) {
      throw new Error(`本机未检测到 Codex（codex-acp 或 codex CLI）。${this.installHint}`);
    }

    if (chosen.kind === "acp") {
      return await AcpSession.connect(chosen.executable, chosen.args ?? [], options);
    }

    return new StreamJsonSession(
      chosen.executable,
      ({ executable, prompt, permissionMode }) => {
        const args = ["exec"];
        if (permissionMode === "plan") args.push("-s", "read-only");
        else if (permissionMode === "auto") args.push("--full-auto");
        args.push(prompt);
        return { command: executable, args };
      },
      options,
    );
  },
};
