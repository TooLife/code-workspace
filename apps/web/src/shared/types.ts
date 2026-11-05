export type RepoRef = {
  commitCompareBranch?: string;
  repositoryId?: string;
  alias: string;
  branch: string;
  fromBranch?: string;
  fromRef?: string;
  fromMode?: string;
  mode?: string;
  folderPath?: string;
  pathExists?: boolean;
};

export type Workspace = {
  definitionRevision?: number;
  localRevision?: number;
  needsSync?: boolean;
  creatorName?: string | null;
  archivedAt?: string | null;
  kind?: "local" | "virtual";
  id: string;
  slug: string;
  filePath: string;
  storedPath?: string;
  description: string;
  mtimeMs: number;
  requirementKey?: string | null;
  requirementTitle?: string | null;
  requirementId?: string;
  repositories: RepoRef[];
  requirement?: Requirement | null;
};

export type RepositoryAiSummary = {
  domain?: string;
  role?: string;
  matchTerms?: string[];
  matchHints?: { strong?: string[]; weak?: string[] };
  structured?: boolean;
  entities?: {
    language?: string;
    scanned?: boolean;
    items?: Array<{ name: string; path: string; package?: string }>;
    truncated?: boolean;
    note?: string;
  };
  techStack?: { items?: string[]; evidence?: string[] };
  summary?: string;
  model?: string;
  finishedAt?: string;
  rounds?: number;
  status?: string;
  error?: string;
  source?: { kind?: string; headSha?: string };
  /** 用户手工保存过；重新生成时会作为参考底稿。 */
  userRevised?: boolean;
  userRevisedAt?: string;
};

export type Repository = {
  commitCompareBranch?: string;
  id: string;
  alias: string;
  path: string;
  subpath: string;
  remoteUrl?: string;
  reviewEnabled?: number | boolean;
  aiSummaryEnabled?: number | boolean;
  aiSummary?: RepositoryAiSummary | null;
  aiSummaryHead?: string | null;
  aiSummaryUpdatedAt?: string | null;
  aiSummaryError?: string | null;
  branches?: string[];
  hasUnknownBranch?: boolean;
  requirements?: Requirement[];
};

export type Acceptance = {
  id: string;
  content: string;
  checkedAt: string | null;
  checkedBy?: string;
};

export type RequirementWorkspaceLink = {
  creatorName?: string | null;
  id: string;
  slug: string;
  description?: string;
  kind?: "local" | "virtual";
  filePath?: string;
  storedPath?: string;
  repositories?: RepoRef[];
};

export type Requirement = {
  archivedAt?: string | null;
  cancelledAt?: string | null;
  versions?: Array<{
    id: string;
    name: string;
    releaseDate?: string | null;
    publishedAt?: string | null;
  }>;
  id: string;
  key: string;
  title: string;
  contentMd: string;
  updatedAt: string;
  workspaceId?: string;
  workspaceSlug?: string;
  workspaceKind?: "local" | "virtual";
  workspace?: Workspace | null;
  workspaces?: RequirementWorkspaceLink[];
  repositoryCount?: number;
  acceptanceCount?: number;
  repositories: Array<RepoRef & { repositoryId: string }>;
  acceptanceItems: Acceptance[];
};

export type Version = {
  publishedAt?: string | null;
  scheduleOrder?: number;
  archivedAt?: string | null;
  releaseDate?: string | null;
  id: string;
  name: string;
  notesMd: string;
  updatedAt: string;
  requirementCount?: number;
  auditResult?: string;
  requirements?: Requirement[];
  repositories?: Repository[];
  latestAudit?: { result: string; created_at: string } | null;
};

export type Job = {
  id: string;
  state: string;
  logs: string[];
  result?: unknown;
  error?: string;
  input?: { slug?: string };
};

export type Settings = {
  hostPlatform?: string;
  parentFolder: string;
  activeParent: string;
  catalogFile: string;
  restartRequired: boolean;
  tools: {
    vscode: string;
    cursor: string;
    idea: string;
    claude: string;
    codex: string;
    cursorCli: string;
    opencode: string;
  };
  paths: { database: string; reports: string; backups: string; workspaces: string };
};
