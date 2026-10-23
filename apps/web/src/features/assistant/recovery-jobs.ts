export interface AssistantJob {
  id: string;
  state: string;
  error?: string;
  updatedAt?: string;
  input: { workspaceId?: string; slug?: string };
}

/** A copy that already exists needs no prompt; only unfinished work does. */
const RESOLVED = new Set(["succeeded", "cancelled"]);

/** Latest job per workspace: a stale failure must not outlive the retry that replaced it. */
export function latestPerWorkspace(jobs: AssistantJob[]) {
  const latest = new Map<string, AssistantJob>();
  for (const job of jobs) {
    const workspaceId = job.input?.workspaceId;
    if (!workspaceId) continue;
    const current = latest.get(workspaceId);
    if (!current || (job.updatedAt || "") >= (current.updatedAt || "")) {
      latest.set(workspaceId, job);
    }
  }
  return [...latest.entries()].filter(([, job]) => !RESOLVED.has(job.state));
}
