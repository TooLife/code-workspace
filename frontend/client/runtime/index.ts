export {
  completeChat,
  streamChatCompletion,
  type AiSettings,
  type ChatCompletion,
  type ChatMessage,
  type ChatToolCall,
  type LlmWireRequest,
  type LlmWireResponse,
  type StreamChatOptions,
} from "./ai/llm-client.ts";
export {
  agentRunsDirectory,
  clearAgentXRayRuns,
  createFlightRecorder,
  INLINE_RUN_MAX_BYTES,
  isAgentXRayRunActive,
  listAgentXRayRuns,
  MAX_XRAY_RUNS,
  OVERSIZED_EVENT_BYTES,
  readAgentXRayEvent,
  readAgentXRayRawFile,
  readAgentXRayRun,
  subscribeAgentXRayRun,
  type AgentXRayEvent,
  type AgentXRayEventDraft,
  type AgentXRayEventEnvelope,
  type AgentXRayEventKind,
  type AgentXRayRunDetail,
  type AgentXRayRunKind,
  type AgentXRayRunStats,
  type AgentXRayRunStatus,
  type AgentXRayRunSummary,
  type AgentXRaySource,
  type AgentXRayStreamMessage,
  type FlightRecorder,
} from "./ai/flight-recorder.ts";
export {
  MAX_DURATION_MS,
  MAX_LOOP_TOOL_OUTPUT_CHARS,
  MAX_TOKENS,
  MAX_TOOL_FAILURES,
  MAX_TOOL_ROUNDS,
  runAgentLoop,
  serializeLoopToolOutput,
  type AgentLoopStepEvent,
  type AgentTool,
  type LoopBudget,
  type LoopStop,
} from "./ai/agent-loop.ts";
export {
  CHAT_HISTORY_WINDOW,
  estimateTokens,
  resolveModelContextLimit,
  type ContextLimitInfo,
} from "./ai/context-usage.ts";
export {
  runChatAgentTurn,
  type ChatActionIntent,
  type ChatActionProposal,
  type ChatAgentStep,
  type ChatAgentTool,
  type ChatAgentToolResult,
  type ChatAgentTurnUsage,
  type ChatStreamEvent,
} from "./ai/chat-agent.ts";
export { openTrace, type TraceDraft, type TraceStep } from "./ai/trace.ts";
export { runGit } from "./git/commands.ts";
export { auditLocalVersion, reviewCloneDirectory, type ReviewInput } from "./reviews/audit.ts";
export {
  loadCommitDetails,
  parseNameStatus,
  takeCommitDetails,
  type CommitDetail,
  type CommitFile,
} from "./reviews/commit-details.ts";
export { compareStagingRepository } from "./reviews/patch-equivalence.ts";
export {
  acceptScriptChanges,
  isScriptCandidatePath,
  MAX_SCRIPT_DIFF_CHARS,
  mergeScriptCandidates,
  safeRelativePath,
  scriptChangesText,
  splitScriptChangesOutput,
  type ScriptChanges,
} from "./reviews/script-changes.ts";
export {
  stagingCoverage,
  stagingCoverageText,
  type StagingCoverage,
} from "./reviews/staging-coverage.ts";
export {
  directoryPickerCommand,
  openDirectoryPicker,
  type DirectoryPickerCommand,
} from "./platform/directory-picker.ts";
export { isForeignAbsolutePath, resolvePortablePath } from "./platform/paths.ts";
export { cloneRepository } from "./repositories/clone.ts";
export {
  loadCatalog,
  saveCatalog,
  type Catalog,
  type CatalogRepository,
} from "./repositories/catalog.ts";
export {
  defaultWorkbenchSettingsFile,
  loadWorkbenchSettings,
  saveWorkbenchSettings,
  type WorkbenchSettings,
} from "./settings/workbench-settings.ts";
export {
  agentCommand,
  detectToolCommands,
  isValidIde,
  resolveToolCommandForIde,
} from "./tools/commands.ts";
export type { Ide } from "./contracts.ts";
export { resolveGrokCli } from "./tools/grok-cli.ts";
export { launchIde } from "./tools/launch.ts";
export { readRemoteBranchCommits, readWorkspaceCommits } from "./git/commits.ts";
export { mergeMountedBranch } from "./git/merge-branch.ts";
export {
  agentSessionTarget,
  listAgentSessions,
  openAgentSession,
  type AgentSessionRecord,
} from "./agent-sessions/service.ts";
export type { SessionScope } from "./agent-sessions/types.ts";
export { createWorkspace, type WorkspaceInput, type WorkspaceResult } from "./workspaces/create.ts";
export { editLocalWorkspace } from "./workspaces/edit.ts";
export { removeLocalWorkspace } from "./workspaces/delete.ts";
export { parseWorkspaceFile, scanWorkspacePaths, scanWorkspaces } from "./workspaces/indexing.ts";
export { localWorkspaceMounted, workspaceLocalFile } from "./workspaces/paths.ts";
export {
  CODE_SEARCH_BINARY_EXTENSIONS,
  CODE_SEARCH_IGNORE_DIRS,
  isBinaryExtension,
  isPathInside,
  locateSearchableRepos,
  normalizeRelPath,
  parseRepoProfileDigest,
  resolveSafeRepoFile,
  runWithConcurrency,
  shouldSkipSearchDir,
  validateGitRef,
} from "./code-search/repo-locator.ts";
export { searchCodeAcrossRepos, selectTargetRepos } from "./code-search/grep.ts";
export { findContractsAcrossRepos } from "./code-search/contracts.ts";
export { findFilesAcrossRepos, readCodeSlice } from "./code-search/slice.ts";
export { EvidenceLedger } from "./code-search/evidence.ts";
export type {
  AbbreviatedRef,
  CodeMatch,
  CodeSearchOptions,
  CodeSearchResult,
  CodeSliceOptions,
  CodeSliceResult,
  ContractDirection,
  ContractEntry,
  ContractKind,
  ContractSearchOptions,
  ContractSearchResult,
  EvidenceRecord,
  EvidenceVerificationReport,
  FindRepoFilesOptions,
  MissingRepo,
  RepoCatalogEntry,
  RepoFilesResult,
  RepoProfileDigest,
  SearchableRepo,
  UnverifiedRef,
  WorkspaceRepoMount,
} from "./code-search/types.ts";
