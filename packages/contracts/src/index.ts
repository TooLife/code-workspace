import { Type, type Static } from "@sinclair/typebox";
export * from "./assistant.ts";

export const IdeSchema = Type.Union([
  Type.Literal("vscode"),
  Type.Literal("cursor"),
  Type.Literal("cursor-agent"),
  Type.Literal("idea"),
  Type.Literal("codex"),
  Type.Literal("claude"),
  Type.Literal("opencode"),
  Type.Literal("codex-cli"),
  Type.Literal("cursor-cli"),
  Type.Literal("opencode-cli"),
  Type.Literal("claudecode-cli"),
]);
export const AgentSchema = Type.Union([
  Type.Literal("none"),
  Type.Literal("claude"),
  Type.Literal("codex"),
]);
export const RepositoryModeSchema = Type.Union([
  Type.Literal("worktree"),
  Type.Literal("checkout"),
]);
export const AuditResultSchema = Type.Union([
  Type.Literal("PASS"),
  Type.Literal("WARN"),
  Type.Literal("FAIL"),
]);
export const EntityIdParamsSchema = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 128 }),
});
export const ErrorSchema = Type.Object({
  error: Type.String(),
  code: Type.Optional(Type.String()),
  details: Type.Optional(Type.Unknown()),
});

export type Ide = Static<typeof IdeSchema>;
export type Agent = Static<typeof AgentSchema>;
export type RepositoryMode = Static<typeof RepositoryModeSchema>;
export type AuditResult = Static<typeof AuditResultSchema>;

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

export interface AuditFinding {
  kind: string;
  severity: "WARN" | "FAIL";
  message: string;
  evidence: Record<string, unknown>;
}
