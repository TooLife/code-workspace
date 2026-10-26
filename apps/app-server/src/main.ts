import { defaultWorkbenchSettingsFile } from "@code-workspace/runtime";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadWorkbenchSettings, saveWorkbenchSettings } from "./infrastructure/config-store.ts";
import { buildServer } from "./server.ts";

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function openBrowser(url: string): void {
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  const child = spawn(command, args, { detached: true, stdio: "ignore" });
  child.unref();
}

function list(value: string | undefined): string[] {
  return (value || "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

const currentFile = fileURLToPath(import.meta.url);
const projectRoot = path.resolve(path.dirname(currentFile), "../../..");
const settingsFile = path.resolve(argument("--settings-file") || defaultWorkbenchSettingsFile());
const fallbackParent = path.resolve(process.env.CWM_PARENT || process.cwd());
const savedSettings = loadWorkbenchSettings(settingsFile, fallbackParent);
const parent = path.resolve(
  argument("--parent") || process.env.CWM_PARENT || savedSettings.parentFolder,
);
if (!fs.existsSync(settingsFile)) {
  saveWorkbenchSettings(settingsFile, {
    ...savedSettings,
    parentFolder: parent,
    catalogFile: path.join(parent, "repos.yaml"),
  });
}
const port = Number(argument("--port") || process.env.CWM_PORT || 46321);
const token = randomBytes(24).toString("hex");
const server = await buildServer({
  parent,
  projectRoot,
  token,
  settingsFile,
  publicOrigin: process.env.CWM_PUBLIC_ORIGIN,
  trustedHosts: [
    ...list(process.env.CWM_TRUSTED_HOSTS),
    ...list(process.env.CWM_PUBLIC_ORIGIN ? new URL(process.env.CWM_PUBLIC_ORIGIN).host : ""),
  ],
});

await server.listen({ host: "0.0.0.0", port });
const url = `http://127.0.0.1:${port}/?bootstrap=${encodeURIComponent(token)}`;
const addresses = new Set<string>(["127.0.0.1"]);
for (const entries of Object.values(os.networkInterfaces())) {
  for (const entry of entries ?? []) {
    if (entry.family === "IPv4") addresses.add(entry.address);
  }
}
server.log.info(
  { url, pages: [...addresses].map((address) => `http://${address}:${port}/`), parent },
  "Code Workspace Web 工作台已启动",
);
if (process.argv.includes("--open")) openBrowser(url);

const shutdown = async () => {
  await server.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
