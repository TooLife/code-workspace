import { type FastifyInstance } from "fastify";
import { WorkbenchContextManager } from "../../infrastructure/context.ts";
import { registerRequirementCrudRoutes } from "./crud-routes.ts";
import { registerRequirementImportRoutes } from "./import-routes.ts";
import { registerRequirementVersionsRoutes } from "./versions-routes.ts";
import { registerRequirementWorkspacesRoutes } from "./workspaces-routes.ts";

export function registerRequirementRoutes(app: FastifyInstance, contexts: WorkbenchContextManager) {
  registerRequirementCrudRoutes(app, contexts);
  registerRequirementImportRoutes(app, contexts);
  registerRequirementWorkspacesRoutes(app, contexts);
  registerRequirementVersionsRoutes(app, contexts);
}
