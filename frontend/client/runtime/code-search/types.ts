export type RepoProfileDigest = {
  domain: string;
  role: string;
  summary: string;
  matchTerms: string[];
  matchHints: {
    strong: string[];
    weak: string[];
  };
  techStack: string[];
  entities: string[];
};

export type RepoCatalogEntry = {
  id: string;
  alias: string;
  remoteUrl?: string | null;
  subpath?: string;
  commitCompareBranch?: string;
  aiSummaryJson?: string;
};

export type WorkspaceRepoMount = {
  repositoryId: string;
  alias: string;
  directory: string;
  branch?: string;
};

export type SearchableRepo = {
  id: string;
  alias: string;
  rootPath: string;
  subpath: string;
  source: "workspace" | "repository";
  branch: string;
  headSha: string;
  compareBranch: string;
  defaultRef?: string;
  isShallow?: boolean;
  isGitRepo: boolean;
  profile: RepoProfileDigest | null;
};

export type MissingRepo = {
  id: string;
  alias: string;
  reason: string;
  profile: RepoProfileDigest | null;
};

export type CodeMatch = {
  repo: string;
  path: string;
  line: number;
  text: string;
  contextBefore?: string[];
  contextAfter?: string[];
};

export type CodeSearchOptions = {
  query: string;
  repos?: string[];
  pathPrefix?: string;
  extensions?: string[];
  caseSensitive?: boolean;
  fixedString?: boolean;
  contextLines?: number;
  ref?: string;
  maxMatches?: number;
  maxPerFile?: number;
};

export type CodeSearchResult = {
  matches: CodeMatch[];
  totalReturned: number;
  matchedFileCount: number;
  searchedRepos: string[];
  truncated: boolean;
  timedOutRepos: string[];
  fallbackRepos: string[];
  missingRefRepos?: string[];
  hint?: string;
};

export type ContractKind = "http" | "rpc" | "mq" | "db" | "symbol";

export type ContractDirection = "provider" | "consumer" | "reference";

export type ContractEntry = {
  repo: string;
  path: string;
  line: number;
  kind: ContractKind;
  direction: ContractDirection;
  target: string;
  detail: string;
};

export type ContractSearchOptions = {
  query: string;
  kind?: ContractKind | "all";
  repos?: string[];
  pathPrefix?: string;
  ref?: string;
  maxItems?: number;
};

export type ContractSearchResult = {
  items: ContractEntry[];
  truncated: boolean;
  searchedRepos: string[];
  timedOutRepos: string[];
  hint?: string;
};

export type CodeSliceOptions = {
  path: string;
  startLine?: number;
  endLine?: number;
  ref?: string;
};

export type CodeSliceResult = {
  repo: string;
  path: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  hasMore: boolean;
  content: string;
  truncated: boolean;
  ref?: string;
};

export type FindRepoFilesOptions = {
  query?: string;
  extensions?: string[];
  pathPrefix?: string;
  repos?: string[];
  ref?: string;
  maxFiles?: number;
};

export type RepoFilesResult = {
  files: Array<{ repo: string; path: string }>;
  truncated: boolean;
  searchedRepos: string[];
  hint?: string;
};

export type EvidenceRecord = {
  repo: string;
  path: string;
  lineStart?: number;
  lineEnd?: number;
  source: "search" | "contract" | "slice" | "file";
};

export type UnverifiedRef = {
  raw: string;
  repo: string;
  path: string;
  reason: string;
};

export type AbbreviatedRef = {
  raw: string;
  repo: string;
  abbreviatedPath: string;
  resolvedPath: string;
};

export type EvidenceVerificationReport = {
  totalRefsChecked: number;
  verifiedCount: number;
  abbreviatedRefs: AbbreviatedRef[];
  unverifiedRefs: UnverifiedRef[];
  touchedRepos: string[];
  touchedFilesCount: number;
};
