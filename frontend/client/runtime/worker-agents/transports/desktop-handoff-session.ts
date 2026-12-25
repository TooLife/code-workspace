/**
 * 桌面 App 交接传输层（`desktop_handoff`）。
 * 当某引擎在本机未安装无头 ACP/CLI（如仅安装了 Antigravity.app 或 Grok Build.app）时使用：
 * - 显式写入任务简报 + 系统剪贴板开局指令；
 * - 唤起对应本机桌面应用（Antigravity 自动注册 Project）；
 * - 返回透明诚实的交接回执，绝不伪装成后台无头流式执行，并提示通过 Workspace 产出聚合页自动追踪产物。
 */
import { writeSystemClipboard } from "../../platform/clipboard.ts";
import type {
  CanonicalAgentEvent,
  WorkerAgentId,
  WorkerSession,
  WorkerSessionInitOptions,
  WorkerTurnResult,
} from "../types.ts";

export class DesktopHandoffSession implements WorkerSession {
  readonly agentId: WorkerAgentId;
  readonly transport = "desktop_handoff" as const;
  readonly isPersistent = false;

  private seq = 0;

  constructor(
    private readonly appDisplayName: string,
    private readonly launchApp: (cwd: string) => Promise<void>,
    private readonly options: WorkerSessionInitOptions,
  ) {
    this.agentId = options.agentId;
  }

  private emit(event: Record<string, unknown>): void {
    this.seq += 1;
    this.options.onEvent({
      ...event,
      seq: this.seq,
      timestamp: new Date().toISOString(),
    } as CanonicalAgentEvent);
  }

  async sendTurn(prompt: string): Promise<WorkerTurnResult> {
    this.emit({
      kind: "session_ready",
      transport: "desktop_handoff",
    });

    const clipboardText = this.options.briefPath
      ? `请先阅读任务简报 ${this.options.briefPath} 并按以下目标执行：\n\n${prompt}`
      : prompt;

    let copied = false;
    try {
      await writeSystemClipboard(clipboardText);
      copied = true;
    } catch {
      copied = false;
    }

    try {
      await this.launchApp(this.options.cwd);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.emit({ kind: "error", message });
      return {
        status: "failed",
        stopReason: "error",
        summary: "",
        error: `打开 ${this.appDisplayName} 失败：${message}`,
      };
    }

    const summary = [
      `本机尚未安装 ${this.agentId} 无头 ACP/CLI，已改为打开 **${this.appDisplayName}** 进行桌面交接。`,
      this.options.briefPath ? `- 任务简报已写入：\`${this.options.briefPath}\`` : "",
      copied
        ? "- 任务指令已写入系统剪贴板，切到桌面窗口后按 `⌘V` / `Ctrl+V` 即可发送执行。"
        : "- 请在桌面窗口中直接阅读任务简报文件开始执行。",
      "- 执行产生的 Plan、截图与多仓 Git Diff 会自动汇聚到当前 Workspace 的「产出聚合」标签页。",
    ]
      .filter(Boolean)
      .join("\n");

    this.emit({ kind: "message_delta", text: summary });
    this.emit({ kind: "turn_completed", stopReason: "desktop_handoff", summary });
    return {
      status: "succeeded",
      stopReason: "desktop_handoff",
      summary,
    };
  }

  async cancelTurn(): Promise<void> {
    // desktop app handoff is already delegated
  }

  async close(): Promise<void> {
    // nothing to tear down
  }
}
