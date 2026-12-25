/**
 * Claude Worker Agent Driver（ACP-First）。
 * 探测优先级：
 * 1. `acp`：`claude-agent-acp` / `claude-code-acp`（官方 Claude Agent SDK 驱动的标准 ACP 双向会话）
 * 2. `stream_json`：`claude -p <prompt> --output-format stream-json --verbose --permission-mode ...`
 */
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

export const claudeWorkerDriver: WorkerAgentDriver = {
  id: "claude",
  displayName: "Claude Code",
  shortLabel: "Claude",
  installHint: "推荐安装 `@agentclientprotocol/claude-agent-acp`（ACP 双向协议）或 `claude` CLI。",

  detect(overrides?: WorkerAgentOverrides["claude"]): WorkerAgentAvailability {
    const acpExe = resolveExecutable([
      overrides?.acpCommand,
      process.env.CWM_CLAUDE_ACP_PATH,
      "claude-agent-acp",
      "claude-code-acp",
    ]);
    const cliExe = resolveExecutable([
      overrides?.cliCommand,
      process.env.CWM_CLAUDE_CLI_PATH,
      "claude",
    ]);

    const transports: WorkerTransportProbe[] = [
      {
        kind: "acp",
        available: Boolean(acpExe),
        ...(acpExe ? { executable: acpExe, args: [] } : {}),
        note: acpExe ? "官方 ACP 双向会话（claude-agent-acp）" : "未检测到 claude-agent-acp",
      },
      {
        kind: "stream_json",
        available: Boolean(cliExe),
        ...(cliExe ? { executable: cliExe } : {}),
        note: cliExe ? "Stream-JSON 通道（claude -p）" : "未检测到 claude CLI",
      },
    ];

    const chosen = pickPreferredTransport(transports, overrides?.preferredTransport);
    return {
      agentId: "claude",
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
    overrides?: WorkerAgentOverrides["claude"],
  ): Promise<WorkerSession> {
    const availability = this.detect(overrides);
    const chosen = availability.transports.find(
      (t) => t.kind === availability.activeTransport && t.available,
    );
    if (!chosen || !chosen.executable) {
      throw new Error(
        `本机未检测到 Claude Code（claude-agent-acp 或 claude CLI）。${this.installHint}`,
      );
    }

    if (chosen.kind === "acp") {
      return await AcpSession.connect(chosen.executable, chosen.args ?? [], options);
    }

    return new StreamJsonSession(
      chosen.executable,
      ({ executable, prompt, permissionMode, resumeSessionId, additionalDirectories }) => {
        const claudePerm =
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
          "--verbose",
          "--permission-mode",
          claudePerm,
        ];
        if (resumeSessionId) args.push("--resume", resumeSessionId);
        for (const dir of additionalDirectories ?? []) {
          args.push("--add-dir", dir);
        }
        return { command: executable, args };
      },
      options,
    );
  },
};
