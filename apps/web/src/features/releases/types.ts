export type Requirement = {
  id: string;
  key: string;
  title: string;
  workspaceSlug?: string | null;
  workspaceRepositories?: string[];
  versions?: Array<{ id: string; name: string; releaseDate?: string | null }>;
};

export type Batch = {
  id: string;
  name: string;
  releaseDate?: string | null;
  scheduleOrder?: number;
  publishedAt?: string | null;
  archivedAt?: string | null;
  notesMd: string;
  requirementCount?: number;
  requirements?: Requirement[];
  auditResult?: string;
};

export type Numbering = { baseline: string; latest: string; publishedCount: number };

export type Preview = {
  token: string;
  id?: string;
  name?: string;
  latest: string;
  changes: Array<{ id: string; from: string; to: string; releaseDate: string | null }>;
  merged?: {
    fromId: string;
    fromName: string;
    toId: string;
    toName?: string;
    requirementCount: number;
  };
};

export type Operation = "create" | "edit" | "split" | "baseline" | "publish";
