/** 启动 Grok Build 终端（grok TUI）。用户配置优先，否则在常见安装位置查找可执行文件。 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function resolveGrokCli(configuredCommand = ""): string {
  if (configuredCommand) return configuredCommand;
  const home = os.homedir();
  const candidates =
    process.platform === "win32"
      ? [
          process.env.CWM_GROK_CLI_PATH,
          path.join(home, ".grok", "bin", "grok.exe"),
          path.join(home, ".grok", "bin", "grok.cmd"),
          path.join(process.env.LOCALAPPDATA || "", "Programs", "grok", "grok.exe"),
          path.join(process.env.LOCALAPPDATA || "", "grok", "bin", "grok.exe"),
        ]
      : [
          process.env.CWM_GROK_CLI_PATH,
          path.join(home, ".grok/bin/grok"),
          path.join(home, ".local/bin/grok"),
          "/opt/homebrew/bin/grok",
          "/usr/local/bin/grok",
        ];
  return (
    candidates.filter((value): value is string => Boolean(value)).find((c) => fs.existsSync(c)) ||
    "grok"
  );
}
