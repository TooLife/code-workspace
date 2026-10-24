import type { RepositoryMode } from "./index.ts";

export const ASSISTANT_PROTOCOL = 1;
export const ASSISTANT_VERSION = "0.3.10";
export const ASSISTANT_PORT = 46322;

export type AssistantConnectionState =
  "checking" | "disconnected" | "unpaired" | "unconfigured" | "connected" | "incompatible";

export interface DeviceIdentity {
  id: string;
  name: string;
  platform: string;
  publicKey: string;
  version: string;
}

export interface AssistantGrant {
  kind: "session" | "operation";
  workbenchId: string;
  userId: string;
  origin: string;
  browserId: string;
  deviceId: string;
  bindingId?: string;
  operationId?: string;
  inputHash?: string;
  exp: number;
  nonce: string;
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

export interface LocalOperationIntent {
  id: string;
  deviceId: string;
  workbenchId: string;
  userId: string;
  definition: WorkspaceDefinition;
  token: string;
}

export interface WorkspaceMount {
  workspaceId: string;
  workbenchId: string;
  userId: string;
  revision: number;
  managedRoot?: string;
  workspaceFile: string;
  directory: string;
  /** Repository aliases from the shared definition; used when no .code-workspace exists. */
  aliases?: string[];
  verifiedAt: string;
}

export interface LocalJob {
  id: string;
  workbenchId: string;
  userId: string;
  state: "queued" | "running" | "succeeded" | "failed" | "cancelled" | "interrupted";
  input: { slug: string; workspaceId: string };
  intent: LocalOperationIntent;
  logs: string[];
  logOffset?: number;
  error?: string;
  result?: { workspaceId: string; deviceId: string };
  pendingSync: boolean;
  updatedAt: string;
}

export interface AssistantError {
  code: string;
  error: string;
  recovery: "connect" | "pair" | "configure" | "retry" | "update" | "login";
}
