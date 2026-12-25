import type {
  FileRiskTag,
  GitDiffScope,
  GitFileStatusCode,
  GitSummaryCommit,
} from "../git/diff.ts";

export type PlanArtifactSource =
  | "antigravity"
  | "claude"
  | "cursor"
  | "codex"
  | "grok"
  | "opencode"
  | "managed_cli"
  | "orchestration"
  | "predev"
  | "handoff"
  | "pinned"
  | "workspace_doc";

export type PlanArtifactStatus = "draft" | "adopted" | "superseded";

export type PlanTodoSummary = {
  total: number;
  done: number;
  items: Array<{ text: string; status: string }>;
};

export type PlanReconciliation = {
  plannedFiles: string[];
  matchedChanged: string[];
  untouchedPlanned: string[];
  unplannedChanged: string[];
};

export type PlanArtifact = {
  id: string;
  title: string;
  source: PlanArtifactSource;
  toolLabel: string;
  agentTool?: string;
  role?: string;
  taskKey?: string;
  repositoryAlias?: string;
  status: PlanArtifactStatus;
  pinned: boolean;
  updatedAt: string;
  filePath?: string;
  relPath?: string;
  contentKey: string;
  sessionId?: string;
  dispatchId?: string;
  runId?: string;
  previewExcerpt: string;
  todoSummary?: PlanTodoSummary;
  reconciliation?: PlanReconciliation;
};

export type ArtifactAttribution = {
  tool: string;
  label: string;
  sessionId?: string;
  dispatchId?: string;
  runId?: string;
  action?: "created" | "edited";
};

export type DiffFileArtifact = {
  id: string;
  repositoryId?: string;
  repoAlias: string;
  path: string;
  status: GitFileStatusCode;
  insertions: number;
  deletions: number;
  binary: boolean;
  isNewFile: boolean;
  staged: boolean;
  unstaged: boolean;
  riskTags: FileRiskTag[];
  contentKey: string;
  attributedTo?: ArtifactAttribution;
};

export type ContainerFileKind = "markdown" | "image" | "code" | "text" | "binary";

export type ContainerFileCategory = "cwm_slot" | "workspace_root" | "agent_media";

export type ContainerFileArtifact = {
  id: string;
  name: string;
  relPath: string;
  absPath?: string;
  displayTitle?: string;
  kind: ContainerFileKind;
  category: ContainerFileCategory;
  sizeBytes: number;
  updatedAt: string;
  sourceTool?: string;
  sessionId?: string;
  dispatchId?: string;
  role?: string;
  taskKey?: string;
  repositoryAlias?: string;
  attributedTo?: ArtifactAttribution;
  contentKey: string;
};

export type VerificationStatus = "passed" | "failed" | "running" | "unknown";

export type VerificationArtifact = {
  id: string;
  command: string;
  status: VerificationStatus;
  sourceTool: string;
  toolLabel: string;
  dispatchId?: string;
  runId?: string;
  sessionId?: string;
  timestamp: string;
  outputExcerpt: string;
};

export type ArtifactTimelineKind =
  "plan" | "dispatch" | "decision" | "diff" | "verification" | "review";

export type ArtifactTimelineItem = {
  id: string;
  timestamp: string;
  kind: ArtifactTimelineKind;
  title: string;
  detail: string;
  tool?: string;
  toolLabel?: string;
  role?: string;
  repositoryAlias?: string;
  dispatchId?: string;
  sessionId?: string;
  artifactId?: string;
};

export type WorkspaceArtifactRepoSummary = {
  repositoryId?: string;
  alias: string;
  branch: string;
  baseRef: string;
  changedFiles: number;
  newFiles: number;
  insertions: number;
  deletions: number;
  aheadCommits: GitSummaryCommit[];
  available: boolean;
  unavailableReason?: string;
};

export type WorkspaceArtifactKpiSummary = {
  planCount: number;
  adoptedPlanTitle?: string;
  scannedRepos: number;
  changedRepos: number;
  changedFiles: number;
  newFiles: number;
  insertions: number;
  deletions: number;
  riskFilesCount: number;
  containerFilesCount: number;
  activeWorkersCount: number;
  pendingDecisionsCount: number;
  latestVerificationStatus: VerificationStatus | "none";
};

export type WorkspaceArtifactsSnapshot = {
  workspaceId: string;
  workspaceDirectory: string;
  scope: GitDiffScope;
  collectedAt: string;
  summary: WorkspaceArtifactKpiSummary;
  repos: WorkspaceArtifactRepoSummary[];
  plans: PlanArtifact[];
  diffs: DiffFileArtifact[];
  newFiles: DiffFileArtifact[];
  containerFiles: ContainerFileArtifact[];
  verifications: VerificationArtifact[];
  timeline: ArtifactTimelineItem[];
};

export type ArtifactContentResponse = {
  kind: "plan" | "diff" | "file" | "image";
  title: string;
  format: "markdown" | "diff" | "text" | "image" | "binary";
  content: string;
  truncated?: boolean;
  binary?: boolean;
  filePath?: string;
  relPath?: string;
  repoAlias?: string;
  mediaUrl?: string;
  sizeBytes?: number;
};

export type WorkspaceCwmPinnedEntry = {
  id: string;
  title: string;
  filename: string;
  relPath: string;
  source: PlanArtifactSource;
  sourceRef?: string;
  pinnedAt: string;
};

export type WorkspaceCwmManifest = {
  version: 1;
  adoptedPlanId?: string;
  pinnedPlans: WorkspaceCwmPinnedEntry[];
  updatedAt: string;
};
