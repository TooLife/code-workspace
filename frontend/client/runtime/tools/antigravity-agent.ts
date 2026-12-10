/** 在已运行的 Antigravity Agent 里按目录创建 Project。同一目录已有 Project 时不重复创建。 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const service = "/exa.language_server_pb.LanguageServerService";

interface Hub {
  httpPort: number;
  csrfToken: string;
  mtimeMs: number;
}

interface ProjectResource {
  gitFolder?: { folderUri?: string };
  folderUri?: string;
}

interface ProjectRecord {
  id?: string;
  name?: string;
  projectResources?: { resources?: ProjectResource[] };
}

export function antigravityHubDirectory(): string {
  return path.join(os.homedir(), ".gemini", "antigravity", "daemon");
}

function readHubs(directory: string): Hub[] {
  if (!fs.existsSync(directory)) return [];
  return fs
    .readdirSync(directory)
    .filter((name) => /^hub_.*\.json$/.test(name))
    .map((name) => {
      const file = path.join(directory, name);
      try {
        const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as {
          httpPort?: number;
          csrfToken?: string;
        };
        if (!parsed.httpPort || !parsed.csrfToken) return undefined;
        return {
          httpPort: parsed.httpPort,
          csrfToken: parsed.csrfToken,
          mtimeMs: fs.statSync(file).mtimeMs,
        };
      } catch {
        return undefined;
      }
    })
    .filter((hub): hub is Hub => Boolean(hub))
    .sort((left, right) => right.mtimeMs - left.mtimeMs);
}

async function rpc(
  hub: Hub,
  method: string,
  body: unknown,
  fetchImpl: typeof fetch,
): Promise<Record<string, unknown>> {
  const response = await fetchImpl(`http://127.0.0.1:${hub.httpPort}${service}/${method}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Connect-Protocol-Version": "1",
      "x-codeium-csrf-token": hub.csrfToken,
    },
    body: JSON.stringify(body ?? {}),
  });
  const text = await response.text();
  const parsed = (text ? JSON.parse(text) : {}) as { message?: string };
  if (!response.ok) {
    throw new Error(
      parsed.message || `Antigravity Agent ${method} 失败（HTTP ${response.status}）`,
    );
  }
  return parsed;
}

async function liveHub(directory: string, fetchImpl: typeof fetch): Promise<Hub | undefined> {
  for (const hub of readHubs(directory)) {
    try {
      await rpc(hub, "ListProjects", {}, fetchImpl);
      return hub;
    } catch {
      // 旧的 hub 文件可能还在，进程已经退出。
    }
  }
  return undefined;
}

async function waitForHub(
  directory: string,
  fetchImpl: typeof fetch,
  deadlineMs: number,
): Promise<Hub> {
  for (;;) {
    const hub = await liveHub(directory, fetchImpl);
    if (hub) return hub;
    if (Date.now() >= deadlineMs) {
      throw new Error("Antigravity Agent 未就绪，无法创建 Project");
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

function resourceUri(resource: ProjectResource): string {
  return (resource.gitFolder?.folderUri || resource.folderUri || "").replace(/\/$/, "");
}

async function projects(hub: Hub, fetchImpl: typeof fetch): Promise<ProjectRecord[]> {
  const listed = (await rpc(hub, "ListProjects", {}, fetchImpl)) as { projectIds?: string[] };
  const ids = (listed.projectIds || []).filter((id) => id && id !== "outside-of-project");
  if (!ids.length) return [];
  const read = (await rpc(hub, "ReadProjects", { ids }, fetchImpl)) as {
    projects?: ProjectRecord[];
  };
  return read.projects || [];
}

function uniqueName(base: string, names: Set<string>): string {
  if (!names.has(base)) return base;
  for (let index = 2; index < 1000; index++) {
    const candidate = base + " (" + index + ")";
    if (!names.has(candidate)) return candidate;
  }
  return base;
}

export async function ensureAntigravityProject(
  directory: string,
  options: { hubDirectory?: string; fetch?: typeof fetch; deadlineMs?: number } = {},
): Promise<void> {
  const fetchImpl = options.fetch ?? fetch;
  const hub = await waitForHub(
    options.hubDirectory ?? antigravityHubDirectory(),
    fetchImpl,
    options.deadlineMs ?? Date.now() + 20_000,
  );
  const folderUri = pathToFileURL(directory).href;
  const current = await projects(hub, fetchImpl);
  const wanted = folderUri.replace(/\/$/, "");
  const exists = current.some((project) =>
    (project.projectResources?.resources || []).some(
      (resource) => resourceUri(resource) === wanted,
    ),
  );
  if (exists) return;
  const resolved = (await rpc(hub, "ResolveFolder", { folderUri }, fetchImpl)) as {
    resourceType?: string;
  };
  const resource =
    resolved.resourceType === "FOLDER_TYPE_GIT_FOLDER"
      ? { gitFolder: { folderUri, defaultBranch: "" } }
      : { folderUri };
  const name = uniqueName(
    path.basename(directory) || "workspace",
    new Set(current.map((project) => project.name || "")),
  );
  await rpc(
    hub,
    "CreateProject",
    {
      project: {
        id: randomUUID(),
        name,
        projectResources: { resources: [resource] },
        isWorkspaceOnly: false,
      },
    },
    fetchImpl,
  );
}
