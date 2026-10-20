import path from "node:path";
import { buildServer as buildApplicationServer } from "../../apps/app-server/src/server.ts";

// Every test owns its settings pointer; never inherit the developer's live workbench.
export function buildServer(options) {
  return buildApplicationServer({
    ...options,
    settingsFile: options.settingsFile ?? path.join(options.parent, "settings.json"),
  });
}
