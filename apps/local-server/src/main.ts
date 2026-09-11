import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultWorkbenchSettingsFile } from "@code-workspace/runtime";
import { loadWorkbenchSettings, saveWorkbenchSettings } from "./config-store.ts";
import { buildServer } from "./server.ts";

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function openBrowser(url: string): void {
  const [command, args] = process.platform === "darwin"
    ? ["open", [url]]
    : process.platform === "win32"
      ? ["cmd", ["/c", "start", "", url]]
      : ["xdg-open", [url]];
  const child = spawn(command, args, { detached: true, stdio: "ignore" });
  child.unref();
}

const currentFile = fileURLToPath(import.meta.url);
const projectRoot = path.resolve(path.dirname(currentFile), "../../..");
const settingsFile = path.resolve(argument("--settings-file") || defaultWorkbenchSettingsFile());
const fallbackParent = path.resolve(process.env.CWM_PARENT || process.cwd());
const savedSettings = loadWorkbenchSettings(settingsFile, fallbackParent);
const parent = path.resolve(argument("--parent") || process.env.CWM_PARENT || savedSettings.parentFolder);
if (!fs.existsSync(settingsFile)) {
  saveWorkbenchSettings(settingsFile, {
    ...savedSettings,
    parentFolder: parent,
    catalogFile: path.join(parent, "repos.yaml"),
  });
}
const port = Number(argument("--port") || process.env.CWM_PORT || 46321);
const token = randomBytes(24).toString("hex");
const server = await buildServer({ parent, projectRoot, token, settingsFile });

await server.listen({ host: "127.0.0.1", port });
const url = `http://127.0.0.1:${port}/?bootstrap=${encodeURIComponent(token)}`;
server.log.info({ url, parent }, "Code Workspace Web 工作台已启动");
if (process.argv.includes("--open")) openBrowser(url);

const shutdown = async () => {
  await server.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
