import type { FastifyInstance } from "fastify";
import type {
  WorkbenchContext,
  WorkbenchContextManager,
  WorkbenchContextSettings,
} from "../../infrastructure/context.ts";
import type { ServerOptions } from "../../server-options.ts";

/** Device paths and executables are never read from the center's machine. */
export function registerSettingsRoutes(
  app: FastifyInstance,
  _contexts: WorkbenchContextManager,
  _settingsFile: string,
  _options: ServerOptions,
  _contextSettings: WeakMap<WorkbenchContext, WorkbenchContextSettings>,
) {
  app.get("/api/settings", async () => ({
    parentFolder: "",
    activeParent: "",
    workspaceSources: [],
    tools: { vscode: "", cursor: "", idea: "", claude: "", codex: "", cursorCli: "", opencode: "" },
    restartRequired: false,
    paths: { database: "", reports: "", backups: "", workspaces: "" },
    storage: { managedBy: "center", database: "SQLite", reports: "center" },
  }));
}
