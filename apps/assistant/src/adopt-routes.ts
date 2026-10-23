import type { FastifyInstance } from "fastify";
import fs from "node:fs";
import path from "node:path";
import type { LocalJobs } from "./jobs.ts";
import { queueMountReceipt, syncMountReceipts } from "./mount-receipts.ts";
import { requestGrant } from "./routes.ts";
import { StateStore, scopeKey } from "./state.ts";

interface AdoptItem {
  workspaceId: string;
  slug: string;
  definitionRevision: number;
  aliases?: string[];
}
type AdoptResult = {
  workspaceId: string;
  status: "ready" | "adopted" | "not-found" | "pending";
  directory?: string;
  foldersMissing?: number;
};

/** Candidate directories are limited to the managed names under the configured root. */
function adoptDirectories(root: string): Map<string, string> {
  const found = new Map<string, string>();
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return found;
  }
  const realRoot = fs.realpathSync(root);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const prefix = entry.name.startsWith("cw-")
      ? "cw-"
      : entry.name.startsWith("requirements-")
        ? "requirements-"
        : "";
    const slug = prefix ? entry.name.slice(prefix.length) : "";
    if (!slug || found.has(slug)) continue;
    const directory = path.join(root, entry.name);
    try {
      if (fs.lstatSync(directory).isSymbolicLink()) continue;
      if (fs.realpathSync(path.dirname(fs.realpathSync(directory))) !== realRoot) continue;
    } catch {
      continue;
    }
    found.set(slug, directory);
  }
  return found;
}

export function registerAdoptRoutes(app: FastifyInstance, store: StateStore, jobs: LocalJobs) {
  app.post("/v1/workspaces/adopt", async (request) => {
    const grant = requestGrant(request);
    const items = ((request.body as { items?: AdoptItem[] })?.items ?? []).slice(0, 50);
    return jobs.exclusive(async () => {
      const root = store.state.root;
      const directories = adoptDirectories(root);
      const results: AdoptResult[] = [];
      let changed = false;
      for (const item of items) {
        if (
          !item?.workspaceId ||
          !item.slug ||
          !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(item.slug) ||
          !Number.isSafeInteger(item.definitionRevision) ||
          item.definitionRevision < 1
        ) {
          results.push({ workspaceId: String(item?.workspaceId || ""), status: "not-found" });
          continue;
        }
        const key = scopeKey(grant.workbenchId, grant.userId, item.workspaceId);
        const existing = store.state.mounts[key];
        if (existing && fs.existsSync(existing.directory)) {
          results.push({
            workspaceId: item.workspaceId,
            status: "ready",
            directory: existing.directory,
          });
          continue;
        }
        if (
          Object.values(store.state.jobs).some(
            (job) =>
              job.input.workspaceId === item.workspaceId &&
              job.userId === grant.userId &&
              job.workbenchId === grant.workbenchId &&
              ["queued", "running"].includes(job.state),
          )
        ) {
          results.push({ workspaceId: item.workspaceId, status: "pending" });
          continue;
        }
        const directory = directories.get(item.slug);
        if (!directory) {
          results.push({ workspaceId: item.workspaceId, status: "not-found" });
          continue;
        }
        const aliases = (item.aliases ?? []).filter((alias) => typeof alias === "string");
        const mount = {
          workspaceId: item.workspaceId,
          workbenchId: grant.workbenchId,
          userId: grant.userId,
          revision: item.definitionRevision,
          managedRoot: root,
          workspaceFile: path.join(directory, path.basename(directory) + ".code-workspace"),
          directory,
          aliases,
          verifiedAt: new Date().toISOString(),
        };
        store.state.mounts[key] = mount;
        queueMountReceipt(store, mount, "ready");
        changed = true;
        results.push({
          workspaceId: item.workspaceId,
          status: "adopted",
          directory,
          foldersMissing: aliases.filter((alias) => !fs.existsSync(path.join(directory, alias)))
            .length,
        });
      }
      if (changed) store.save();
      if (changed) await syncMountReceipts(store);
      return { results };
    });
  });
}
