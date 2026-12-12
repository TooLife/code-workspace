export const VALID_IDES = [
  "vscode",
  "cursor",
  "cursor-agent",
  "grok-build",
  "grok-cli",
  "idea",
  "codex",
  "claude",
  "opencode",
  "antigravity",
  "codex-cli",
  "cursor-cli",
  "opencode-cli",
  "claudecode-cli",
] as const;

export type Ide = (typeof VALID_IDES)[number];

export type Agent = "none" | "claude" | "codex";

export type RepositoryMode = "worktree" | "checkout";

export interface RepositoryRecord {
  id: string;
  alias: string;
  path: string;
  subpath: string;
  remoteUrl?: string;
}

export interface WorkspaceRepository {
  alias: string;
  branch: string;
  fromBranch: string;
  fromMode: RepositoryMode;
  folderPath: string;
  pathExists: boolean;
}

export interface WorkspaceRecord {
  id: string;
  slug: string;
  filePath: string;
  description: string;
  mtimeMs: number;
  requirementId?: string | null;
  repositories: WorkspaceRepository[];
}

export interface WorkspaceDefinition {
  id: string;
  slug: string;
  description: string;
  revision: number;
  repositories: Array<{
    repositoryId: string;
    alias: string;
    remoteUrl: string;
    branch: string;
    branchAction?: "existing" | "create";
    fromRef: string;
    mode: RepositoryMode;
    subpath: string;
  }>;
}
