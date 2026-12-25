import type {
  AiModelRole,
  AiSettings,
  ChatActionProposal,
  ChatAgentStep,
  FlightRecorder,
  HydratedImageAttachment,
  ResolvedAiRoute,
  UpdateManager,
} from "../runtime/index.ts";
import type { ClientState } from "../state.ts";

export type SkillMode = "isolated" | "inline";
export type SkillTargetEntity = "release" | "repository" | "workspace" | "requirement" | "none";

export type SkillBudgetConfig = {
  maxRounds?: number;
  maxTokens?: number;
  timeoutMs?: number;
};

export type SkillRunnerKind = "builtin" | "declarative";

export type SkillManifest = {
  id: string;
  name: string;
  description: string;
  mode: SkillMode;
  runner?: SkillRunnerKind;
  modelRole?: AiModelRole;
  longRunning: boolean;
  /** 为 true 时仅允许用户显式通过 `/skill-id` 或 Skills 菜单触发，禁止主 Agent 隐式调用 `run_skill`。 */
  explicitOnly?: boolean;
  targetEntity: SkillTargetEntity;
  tools: string[];
  triggers: string[];
  budget: SkillBudgetConfig;
};

export type LoadedSkillDocument = {
  manifest: SkillManifest;
  prompt: string;
  raw: string;
  source: "builtin" | "user";
  filePath: string;
  promptTokens: number;
};

export type SkillPublicSummary = SkillManifest & {
  source: "builtin" | "user";
  promptTokens: number;
};

export type SkillStepEmitter = {
  start: (step: ChatAgentStep) => void;
  update: (step: ChatAgentStep) => void;
  done: (step: ChatAgentStep) => void;
};

export type SkillChatInvocation = {
  home: string;
  apiOrigin: string;
  loadState: () => ClientState;
  settings: AiSettings;
  resolveSettingsForRole?: (role: AiModelRole) => ResolvedAiRoute;
  userMessage: string;
  mentions: Array<{ type: string; id: string; label: string }>;
  /** 可选，原生多模态模式下直传给隔离 Skill 协调器的已水合图片列表。 */
  attachments?: HydratedImageAttachment[];
  /** 可选，已由独立 `vision` 模型前置解析落库的图文描述块（纯文本注入协调器与子仓）。 */
  imageContextText?: string;
  params?: Record<string, unknown>;
  previousSkillReport?: string;
  ensureReleaseAudit?: (releaseId: string) => Promise<{
    runId: string;
    result: string;
    summary: string;
    reused: boolean;
  }>;
  updateManager?: UpdateManager;
  signal?: AbortSignal;
  recorder?: FlightRecorder;
  parentAgentId?: string;
  emitStep: SkillStepEmitter;
  emitProposal: (proposal: ChatActionProposal) => void;
  onTextDelta?: (delta: string) => void;
};

export type SkillChatOutcome = {
  markdown: string;
  proposals: ChatActionProposal[];
  usageTokens?: number;
  data?: unknown;
};

export type RegisteredSkillHandler = {
  id: string;
  executeFromChat: (
    ctx: SkillChatInvocation,
    doc: LoadedSkillDocument,
  ) => Promise<SkillChatOutcome>;
};

export type SkillJobState = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export type SkillJobRecord = {
  id: string;
  skillId: string;
  sessionId?: string;
  state: SkillJobState;
  steps: ChatAgentStep[];
  markdown: string;
  proposals: ChatActionProposal[];
  usageTokens: number;
  error: string;
  startedAt: string;
  finishedAt?: string;
};
