/**
 * 从各工具最新一轮日志判断状态。已完成只表示这一轮回复结束。
 * 没有结束标记、且文件超过活动窗口未更新时记为未知，不用时间猜测已完成。
 */
import { readTailRecords } from "./storage.ts";
import { type AgentSessionStatus } from "./types.ts";

/** 未结束活动仍算处理中的窗口。超过这个时间不再把旧日志当成进行中。 */
export const ACTIVITY_WINDOW_MS = 5 * 60 * 1000;

export function activeStatus(updatedMs: number): AgentSessionStatus {
  const age = Date.now() - updatedMs;
  // Filesystem timestamps can have sub-millisecond precision beyond Date.now().
  return age >= -1000 && age <= ACTIVITY_WINDOW_MS ? "processing" : "unknown";
}

/**
 * 按文件尾部的事件重放最新一轮。Claude 看用户打断和回复结束原因；
 * Codex 看 turn 的开始、完成和中断，并忽略上一轮迟到的结束事件。
 */
export function transcriptStatus(
  file: string,
  tool: "claude" | "codex",
  updatedMs: number,
): AgentSessionStatus {
  let status: AgentSessionStatus = "unknown";
  let activeTurn: string | undefined;
  for (const record of readTailRecords(file)) {
    if (record.isSidechain) continue;
    const timestamp = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : NaN;
    const activityTime = Number.isFinite(timestamp) ? timestamp : updatedMs;
    if (tool === "codex") {
      if (record.type !== "event_msg") continue;
      const type = record.payload?.type;
      const turn = typeof record.payload?.turn_id === "string" ? record.payload.turn_id : undefined;
      if (type === "task_started") {
        activeTurn = turn;
        status = activeStatus(activityTime);
        continue;
      }
      if (type === "user_message") {
        // Legacy user events may not carry a turn ID. A new prompt supersedes
        // the interrupted/completed turn while its task_started event is pending.
        if (turn) activeTurn = turn;
        else if (status === "interrupted" || status === "completed") activeTurn = undefined;
        status = activeStatus(activityTime);
        continue;
      }
      // Late events from an older turn must not end the resumed turn.
      if (activeTurn && turn && activeTurn !== turn) continue;
      if (type === "task_complete") status = "completed";
      else if (type === "turn_aborted") status = "interrupted";
      else if (
        [
          "agent_message",
          "agent_reasoning",
          "exec_command_begin",
          "exec_command_end",
          "mcp_tool_call_begin",
          "mcp_tool_call_end",
          "item_started",
          "item_completed",
        ].includes(type) &&
        status !== "completed" &&
        status !== "interrupted"
      )
        status = activeStatus(activityTime);
    } else {
      if (record.type === "user") {
        const content = record.message?.content;
        const text =
          typeof content === "string"
            ? content
            : Array.isArray(content)
              ? content
                  .filter((part) => part?.type === "text" && typeof part.text === "string")
                  .map((part) => part.text)
                  .join("\n")
              : "";
        if (text.startsWith("[Request interrupted by user")) status = "interrupted";
        else status = activeStatus(activityTime);
      } else if (record.type === "assistant") {
        const stop = record.message?.stop_reason;
        if (record.isApiErrorMessage) status = "failed";
        else if (stop === "end_turn" || stop === "stop_sequence") status = "completed";
        else if (stop === "max_tokens" || stop === "refusal") status = "failed";
        else status = activeStatus(activityTime);
      } else if (record.type === "result") {
        status = record.is_error
          ? "failed"
          : record.subtype === "success"
            ? "completed"
            : "unknown";
      }
    }
  }
  return status;
}
