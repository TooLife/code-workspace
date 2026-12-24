export type PredevRepoHint = {
  alias: string;
  reason: string;
};

export type PredevCollisionItem = {
  requirement_id: string;
  requirement_key: string;
  requirement_title: string;
  owner?: string;
  shared_repository_ids?: string[];
  shared_repository_aliases: string[];
  workspace_slugs?: string[];
  release_id?: string | null;
  release_name?: string | null;
  release_date?: string | null;
  has_predev_analysis?: boolean;
  overlapping_code_anchors?: string[];
};

export type RequirementCollisionsResponse = {
  repository_ids: string[];
  repository_aliases: string[];
  items: PredevCollisionItem[];
};

export type PredevAnalysisStructured = {
  version: 1;
  mode: "anchored" | "discovery";
  specified_repos: string[];
  impacted_repos: string[];
  suggested_extra_repos: PredevRepoHint[];
  unneeded_repos: PredevRepoHint[];
  clarification_questions: string[];
  acceptance_drafts: string[];
  code_anchors: string[];
  contracts_and_order: string[];
  risk_alerts: string[];
  collision_warnings: PredevCollisionItem[];
  verification?: {
    touched_repos: number;
    touched_files: number;
    verified_refs: number;
    total_refs: number;
  };
};

export type Requirement = {
  id: string;
  key: string;
  title: string;
  owner?: string;
  content_md: string;
  predev_analysis_md?: string;
  predev_analysis_json?: string;
  predev_analysis_updated_at?: string | null;
  cancelled_at: string | null;
  updated_at?: string | null;
  acceptance_items?: Array<{ id: string; content: string; checked_at: string | null }>;
};

export type Page<T> = {
  items: T[];
  total: number;
  page: number;
  page_size: number;
};

export type PushPlanSettings = {
  project_name: string;
  version_type: string;
};

export type PushPlanDraft = {
  version_name: string;
  release_date: string | null;
  project_name: string;
  version_type: string;
  wiki: string;
  scripts: string;
  configs: string;
  requirements: Array<{ key: string; title: string; content_md?: string }>;
  repositories: Array<{
    repository_id: string;
    alias: string;
    branches: string[];
    commit_compare_branch: string;
  }>;
};

export type VersionNumberingItemPreview = {
  id: string;
  release_date: string | null;
  current_name: string;
  next_name: string;
  status: "archived" | "published" | "planned" | "undated";
  frozen: boolean;
  changed: boolean;
};

export type VersionNumbering = {
  enabled: boolean;
  baseline: string;
  start_version: string;
  latest: string;
  published_count: number;
  items?: VersionNumberingItemPreview[];
};

export type VersionNumberingPreview = {
  enabled: boolean;
  start_version: string;
  summary: string;
  token: string;
  merged?: boolean;
  items: VersionNumberingItemPreview[];
};

export type Release = {
  id: string;
  name: string;
  notes_md: string;
  release_date?: string | null;
  published_at?: string | null;
  archived_at: string | null;
  requirement_ids?: string[];
};

export type RepositoryGroupBrief = {
  id: string;
  name: string;
  is_primary: boolean;
};

export type RepositoryGroupMember = {
  repository_id: string;
  alias: string;
  remote_url: string | null;
  subpath?: string;
  commit_compare_branch: string;
  review_enabled: boolean;
  ai_summary_enabled?: boolean;
  is_primary: boolean;
  sort_order: number;
};

export type RepositoryGroup = {
  id: string;
  name: string;
  description: string;
  sort_order: number;
  primary_count: number;
  total_count: number;
  members: RepositoryGroupMember[];
  created_at?: string;
  updated_at?: string;
};

export type RepositoryPipelineConfig = {
  ci_project_key?: string;
  argocd_app_test?: string;
  argocd_app_staging?: string;
  wiki_url?: string;
};

export type Repository = {
  id: string;
  alias: string;
  remote_url: string | null;
  subpath?: string;
  commit_compare_branch: string;
  review_enabled?: boolean;
  ai_summary_enabled?: boolean;
  ai_summary_json?: string;
  ai_summary_head?: string;
  ai_summary_error?: string;
  ai_summary_updated_at?: string | null;
  pipeline_config?: RepositoryPipelineConfig;
  groups?: RepositoryGroupBrief[];
};

export type Review = {
  id: string;
  release_id: string;
  result: string;
  reviewer?: string;
  summary: string;
};

export type MemberImHandles = {
  wecom_userid?: string;
  mobile?: string;
  feishu_open_id?: string;
};

export type TeamMember = {
  slug: string;
  display_name: string;
  aliases: string[];
  im_handles?: MemberImHandles;
  active_requirement_count: number;
  active_workspace_count: number;
  last_seen_at?: string | null;
};

export type ClaimUnownedResult = {
  member: string;
  requirements: number;
  workspaces: number;
  chat_sessions: number;
  chat_attachments: number;
};

export type NotificationPurpose = "plan" | "review" | "team";

export type NotificationChannel = {
  id: string;
  platform: string;
  purpose?: NotificationPurpose;
  webhook: string;
  secret_set: boolean;
};

export type WorkspaceDefinition = {
  id: string;
  slug: string;
  owner?: string;
  description: string;
  kind: string;
  requirement_id?: string | null;
  local_state: string;
  archived_at: string | null;
  created_at?: string;
  updated_at?: string;
  repositories?: Array<{
    repository_id: string;
    branch?: string;
    from_ref?: string;
    mode?: string;
    subpath?: string;
  }>;
};
