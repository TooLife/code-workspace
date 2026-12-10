/** 启动 Cursor Agent CLI。用户配置优先，否则在常见安装位置查找可执行文件。 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
export function resolveCursorAgent(configuredCommand: string): string {
  if (configuredCommand) return configuredCommand;
  const candidates = [
    process.env.CWM_CURSOR_AGENT_PATH,
    path.join(os.homedir(), ".local/bin/cursor-agent"),
    "/usr/local/bin/cursor-agent",
    "/opt/homebrew/bin/cursor-agent",
  ].filter((value): value is string => Boolean(value));
  return candidates.find((candidate) => fs.existsSync(candidate)) || "cursor-agent";
}
