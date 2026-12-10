export type Requirement = {
  id: string;
  key: string;
  title: string;
  content_md: string;
  cancelled_at: string | null;
  updated_at?: string | null;
  acceptance_items?: Array<{ id: string; content: string; checked_at: string | null }>;
  repositories?: Array<{ repository_id: string; branch: string; mode: string }>;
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

export type VersionNumbering = {
  baseline: string;
  latest: string;
  published_count: number;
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
};

export type Review = {
  id: string;
  release_id: string;
  result: string;
  summary: string;
};

export type NotificationChannel = {
  id: string;
  platform: string;
  purpose?: string;
  webhook: string;
  secret_set: boolean;
};

export type WorkspaceDefinition = {
  id: string;
  slug: string;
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
