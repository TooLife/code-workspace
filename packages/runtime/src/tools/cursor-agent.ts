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
