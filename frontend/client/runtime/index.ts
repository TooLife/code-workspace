export {
  completeChat,
  extractChatMessageText,
  isVisionUnsupportedError,
  listAvailableModels,
  streamChatCompletion,
  VisionNotSupportedError,
  type AiSettings,
  type AvailableAiModel,
  type ChatCompletion,
  type ChatImageDetail,
  type ChatMessage,
  type ChatMessageContent,
  type ChatMessageContentPart,
  type ChatToolCall,
  type LlmWireRequest,
  type LlmWireResponse,
  type StreamChatOptions,
} from "./ai/llm-client.ts";
export {
  ATTACHMENT_URL_PREFIX,
  buildUserMultimodalContent,
  DEFAULT_IMAGE_ONLY_PROMPT,
  extractFoldedAttachmentId,
  foldMessagesImagesForPersistence,
  formatAttachmentPlaceholder,
  formatAttachmentVisionText,
  hydrateFoldedMessages,
  isLikelyTextOnlyModel,
  lookupImageMetaByUrl,
  MAX_VISION_SUMMARY_CHARS,
  registerImageMetaForDataUrl,
  type ChatAttachmentMeta,
  type FoldedImageMeta,
  type HydratedImageAttachment,
} from "./ai/attachments.ts";
export { analyzeImageAttachment } from "./ai/vision-analyzer.ts";
export {
  extractTaskDependencies,
  hasTaskExpression,
  resolveTaskExpressions,
  validateTaskDependencyGraph,
  type TaskOutputBindingSource,
} from "./ai/task-plan-expressions.ts";
export {
  refineSessionTitleFromProposals,
  summarizeSessionTitle,
  type SessionTitleMention,
} from "./ai/session-title.ts";
export {
  formatSchemaValidationError,
  validateToolArgsAgainstSchema,
  type SchemaValidationError,
  type SchemaValidationResult,
} from "./ai/schema-validator.ts";
export {
  classifyTransientError,
  computeExponentialBackoffDelayMs,
  executeWithBackoffRetry,
  isRetryableHttpStatus,
  parseRetryAfterMs,
  RetryableHttpError,
  type RetryContext,
  type RetryDecision,
  type RetryPolicy,
} from "./ai/retry.ts";
export {
  DoomLoopDetector,
  isToolOutputEmpty,
  normalizeToolArgsKey,
  type DoomLoopDetection,
  type DoomLoopPattern,
  type DoomLoopSnapshot,
} from "./ai/doom-loop.ts";
export {
  agentCheckpointsDirectory,
  FileCheckpointer,
  GRAPH_END,
  GRAPH_START,
  LazyInterruptFileCheckpointer,
  MAX_CHECKPOINT_STRING_CHARS,
  MAX_CHECKPOINT_THREADS,
  MemoryCheckpointer,
  StateGraph,
  type GraphCheckpoint,
  type GraphCheckpointer,
  type GraphCheckpointStatus,
  type GraphEdgeKind,
  type GraphNodeContext,
  type GraphNodeMeta,
  type GraphNodeRole,
  type GraphThreadSummary,
  type GraphTopology,
  type StateGraphInvokeOptions,
  type StateGraphInvokeResult,
} from "./ai/state-graph.ts";
export {
  runGroundedReflection,
  type GroundedReflectionResult,
  type ReflectionIssue,
} from "./ai/reflection.ts";
export {
  deleteLongTermMemory,
  extractDurableMemoriesFromCompaction,
  formatLongTermMemoryBlock,
  loadLongTermMemories,
  longTermMemoryFilePath,
  MAX_LONG_TERM_MEMORIES,
  recallLongTermMemories,
  saveLongTermMemory,
  tokenizeForMemorySearch,
  type LongTermMemoryEntry,
  type LongTermMemoryKind,
  type RecalledLongTermMemory,
} from "./ai/long-term-memory.ts";
export {
  agentRunsDirectory,
  clearAgentXRayRuns,
  createFlightRecorder,
  INLINE_RUN_MAX_BYTES,
  isAgentXRayRunActive,
  listActiveAgentRuns,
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
  buildExtractiveFallbackSummary,
  compactConversationHistory,
  COMPACTION_KEEP_RECENT,
  COMPACTION_MANUAL_KEEP_RECENT,
  COMPACTION_MIN_OVERFLOW,
  COMPACTION_TRIGGER_RATIO,
  evaluateCompactionNeed,
  formatCompactedMemoryBlock,
  type CompactableMessage,
  type CompactionDecision,
  type CompactionResult,
} from "./ai/compaction.ts";
export {
  buildDeterministicTopicDigest,
  generateTopicDigest,
  type TopicDigestResult,
  type TopicEntityType,
  type TopicSourceSession,
} from "./ai/topic-digest.ts";
export {
  CHAT_HISTORY_WINDOW,
  estimateChatMessageContentTokens,
  estimateChatRequestBodyTokens,
  estimateImageTokens,
  estimateTokens,
  resolveModelContextLimit,
  type ContextLimitInfo,
} from "./ai/context-usage.ts";
export {
  CHAT_AGENT_GRAPH_ID,
  isAutonomousActionAllowed,
  runChatAgentTurn,
  type ChatActionIntent,
  type ChatActionProposal,
  type ChatAgentGraphState,
  type ChatAgentStep,
  type ChatAgentTool,
  type ChatAgentToolResult,
  type ChatAgentTurnResult,
  type ChatAgentTurnUsage,
  type ChatStreamEvent,
  type ChatSubAgentMeta,
  type ChatToolApprovalRequest,
  type ClientUiEffect,
  type PendingToolApproval,
  type ToolActionMeta,
  type ToolApprovalResolution,
} from "./ai/chat-agent.ts";
export {
  AI_MODEL_ROLES,
  createRoleSettingsResolver,
  formatPrimaryModelRoute,
  isValidAiModelRole,
  parsePrimaryModelRoute,
  PRIMARY_MODEL_ROUTE_PREFIX,
  resolveAiSettingsForRole,
  type AiModelProfile,
  type AiModelRole,
  type AiModelRouting,
  type AiRoutingSourceState,
  type ResolvedAiRoute,
} from "./ai/model-router.ts";
export {
  defaultMcpManager,
  discoverMcpServerTools,
  invokeMcpServerTool,
  McpClientManager,
  validateMcpServerConfig,
} from "./mcp/client.ts";
export {
  extractSqlFromMcpArgs,
  getMcpToolApprovalMode,
  isMcpToolReadOnly,
  isSensitiveConfigKey,
  isSqlMcpTool,
  mcpToolCallRequiresApproval,
  qualifyMcpToolName,
  sanitizeMcpServerForPublic,
  sqlRequiresConfirmation,
  stripSqlCommentsAndLiterals,
  type McpApprovalPolicy,
  type McpCallToolResult,
  type McpServerConfig,
  type McpServerDiscoveryResult,
  type McpToolAnnotations,
  type McpToolApprovalMode,
  type McpToolDefinition,
  type McpTransport,
  type PublicMcpServerConfig,
} from "./mcp/types.ts";
export { openTrace, type TraceDraft, type TraceStep } from "./ai/trace.ts";
export { runGit, tryGit } from "./git/commands.ts";
export { gitExecution } from "./git/context.ts";
export {
  buildUntrackedFileDiff,
  classifyFileRiskTags,
  collectWorkspaceGitSummary,
  isIgnoredWorkbenchMetaPath,
  isLikelyBinary,
  normalizeGitPath,
  parseNameStatusOutput,
  parseNumstat,
  parsePorcelainStatus,
  readWorkspaceFileDiff,
  resolveRepoBaseRef,
  safeReadGit,
  type FileDiffContentResult,
  type FileRiskTag,
  type GitDiffScope,
  type GitFileStatusCode,
  type GitSummaryCommit,
  type GitSummaryFile,
  type GitSummaryRepo,
  type GitSummaryRepoTarget,
  type PorcelainEntry,
  type WorkspaceGitSummaryReport,
} from "./git/diff.ts";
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
export { clipboardInvocation, writeSystemClipboard } from "./platform/clipboard.ts";
export { openPlatformUri, uriInvocation } from "./platform/uri.ts";
export {
  openFileInEditor,
  revealInFileManager,
  revealInFileManagerInvocation,
} from "./platform/reveal.ts";
export {
  directoryPickerCommand,
  openDirectoryPicker,
  type DirectoryPickerCommand,
} from "./platform/directory-picker.ts";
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
  detectIdeAvailability,
  detectToolCommands,
  isValidIde,
  resolveToolCommandForIde,
} from "./tools/commands.ts";
export type { Ide } from "./contracts.ts";
export { resolveGrokCli } from "./tools/grok-cli.ts";
export { launchIde, type LaunchIdeOptions } from "./tools/launch.ts";
export {
  buildInteractiveCliArgs,
  buildManagedCliInvocation,
  cliToolTier,
  defaultManagedCliRunner,
  isManagedCliTool,
  isTier1CliTool,
  MANAGED_CLI_PERMISSION_MODES,
  MANAGED_CLI_TOOLS,
  ManagedCliRunner,
  normalizePermissionMode,
  parseTier1StreamLine,
  resolveCliExecutable,
  TIER1_CLI_TOOLS,
  type ManagedCliEventKind,
  type ManagedCliInvocationOptions,
  type ManagedCliPermissionMode,
  type ManagedCliResumeMode,
  type ManagedCliRunRecord,
  type ManagedCliRunStatus,
  type ManagedCliStreamMessage,
  type ManagedCliStructuredEvent,
  type ManagedCliTier,
  type ManagedCliTool,
  type ManagedCliUsage,
  type StartManagedCliOptions,
  type Tier1CliTool,
} from "./tools/managed-cli.ts";
export {
  captureWorkspaceGitBaseline,
  collectWorkspaceGitAcceptance,
  resolveAcceptanceRepoTargets,
  type AcceptanceCommitEntry,
  type AcceptanceFileChange,
  type AcceptanceRepoReport,
  type AcceptanceRepoTarget,
  type AcceptanceRequirementItem,
  type ManagedCliAcceptanceReport,
  type WorkspaceGitBaseline,
  type WorkspaceGitRepoBaseline,
} from "./tools/cli-acceptance.ts";
export {
  fetchOriginBranchCommit,
  readRemoteBranchCommits,
  readWorkspaceCommits,
} from "./git/commits.ts";
export { mergeMountedBranch } from "./git/merge-branch.ts";
export {
  agentSessionTarget,
  listAgentSessions,
  openAgentSession,
  type AgentSessionRecord,
} from "./agent-sessions/service.ts";
export {
  listAgentSessionDigests,
  type AgentSessionDigest,
  type AgentSessionMediaRef,
  type AgentSessionPlanRef,
  type AgentSessionVerification,
} from "./agent-sessions/digest.ts";
export {
  collectAllowedExternalArtifactFiles,
  collectWorkspaceArtifacts,
  readWorkspaceArtifactContent,
  type CollectWorkspaceArtifactsInput,
  type ReadArtifactContentInput,
} from "./workspace-artifacts/service.ts";
export {
  CWM_SLOT_DIRNAME,
  cwmSlotDir,
  isSameOrInsideDir,
  isStrictlyInsideDir,
  pinPlanToWorkspaceCwm,
  readWorkspaceCwmManifest,
  resolveWhitelistedArtifactPath,
  safeSlugFilename,
  writeWorkspaceCwmFile,
  writeWorkspaceCwmManifest,
} from "./workspace-artifacts/storage.ts";
export {
  extractPlannedFilesFromMarkdown,
  reconcilePlanAgainstDiffs,
} from "./workspace-artifacts/reconcile.ts";
export type {
  ArtifactAttribution,
  ArtifactContentResponse,
  ArtifactTimelineItem,
  ArtifactTimelineKind,
  ContainerFileArtifact,
  ContainerFileCategory,
  ContainerFileKind,
  DiffFileArtifact,
  PlanArtifact,
  PlanArtifactSource,
  PlanArtifactStatus,
  PlanReconciliation,
  PlanTodoSummary,
  VerificationArtifact,
  VerificationStatus,
  WorkspaceArtifactKpiSummary,
  WorkspaceArtifactRepoSummary,
  WorkspaceArtifactsSnapshot,
  WorkspaceCwmManifest,
  WorkspaceCwmPinnedEntry,
} from "./workspace-artifacts/types.ts";
export {
  CALLBACK_MCP_PROTOCOL_VERSION,
  handleOrchestrationMcpRequest,
  isLoopbackAddress,
  ORCHESTRATION_MCP_TOOLS,
  verifyCallbackToken,
  writeTempMcpConfigFile,
  type OrchestrationCallbackHandlers,
} from "./orchestration/callback-mcp.ts";
export {
  healStaleBatchOnLoad,
  loadAllDiskBatches,
  loadBatchIndex,
  loadBatchRecord,
  orchestrationRootDir,
  saveBatchRecord,
  summarizeBatch,
} from "./orchestration/store.ts";
export {
  OrchestrationManager,
  type CreateOrchestrationBatchInput,
  type CreateOrchestrationWorkerInput,
  type OrchestrationManagerOptions,
  type WorkerReviewEvaluatorInput,
  type WorkerReviewEvaluatorResult,
} from "./orchestration/scheduler.ts";
export {
  sanitizeBatchForPublic,
  type AutoReviewPolicy,
  type OrchestrationBatchRecord,
  type OrchestrationBatchStatus,
  type OrchestrationBatchSummary,
  type OrchestrationStreamEvent,
  type PublicOrchestrationBatch,
  type PublicWorkerDispatch,
  type WorkerCompletionSummary,
  type WorkerDecisionRequest,
  type WorkerDecisionStatus,
  type WorkerDispatchRecord,
  type WorkerDispatchStatus,
  type WorkerIsolationMode,
  type WorkerReportedPlan,
  type WorkerReviewRecord,
  type WorkerTargetScope,
} from "./orchestration/types.ts";
export {
  isWorkerAgentId,
  normalizeWorkerPermissionMode,
  resolveWorkerAgentId,
  WORKER_AGENT_IDS,
  workerAgentIdToLegacyCliTool,
  type CanonicalAgentEvent,
  type ManagedWorkerSessionRecord,
  type ManagedWorkerSessionStatus,
  type StartWorkerTurnInput,
  type WorkerAgentAvailability,
  type WorkerAgentCapabilities,
  type WorkerAgentDriver,
  type WorkerAgentId,
  type WorkerAgentOverrides,
  type WorkerCallbackEndpoint,
  type WorkerPermissionDecision,
  type WorkerPermissionMode,
  type WorkerPermissionOption,
  type WorkerPermissionOptionKind,
  type WorkerPermissionPrompt,
  type WorkerPlanEntry,
  type WorkerPlanEntryPriority,
  type WorkerPlanEntryStatus,
  type WorkerSession,
  type WorkerSessionInitOptions,
  type WorkerTransportKind,
  type WorkerTransportProbe,
  type WorkerTurnResult,
  type WorkerUsageTelemetry,
} from "./worker-agents/types.ts";
export {
  capabilitiesForTransport,
  pickPreferredTransport,
  resolveExecutable,
} from "./worker-agents/probe.ts";
export {
  JsonRpcStdioTransport,
  terminateProcessTree,
  type JsonRpcId,
  type JsonRpcNotificationHandler,
  type JsonRpcRequestHandler,
  type JsonRpcStdioOptions,
} from "./worker-agents/transports/jsonrpc-stdio.ts";
export { ACP_PROTOCOL_VERSION, AcpSession } from "./worker-agents/transports/acp-session.ts";
export {
  StreamJsonSession,
  type StreamJsonCommandBuilder,
} from "./worker-agents/transports/stream-json-session.ts";
export { DesktopHandoffSession } from "./worker-agents/transports/desktop-handoff-session.ts";
export {
  antigravityWorkerDriver,
  resolveAntigravityCliExecutable,
} from "./worker-agents/drivers/antigravity.ts";
export { claudeWorkerDriver } from "./worker-agents/drivers/claude.ts";
export { codexWorkerDriver } from "./worker-agents/drivers/codex.ts";
export { grokWorkerDriver } from "./worker-agents/drivers/grok.ts";
export {
  createDefaultWorkerDriverRegistry,
  defaultWorkerDriverRegistry,
  WorkerDriverRegistry,
} from "./worker-agents/driver.ts";
export {
  defaultWorkerSessionManager,
  WorkerSessionManager,
  type WorkerSessionStreamMessage,
} from "./worker-agents/runtime.ts";
export type { SessionScope } from "./agent-sessions/types.ts";
export { createWorkspace, type WorkspaceInput, type WorkspaceResult } from "./workspaces/create.ts";
export { editLocalWorkspace } from "./workspaces/edit.ts";
export { removeLocalWorkspace } from "./workspaces/delete.ts";
export {
  buildWorkspaceHandoffBrief,
  HANDOFF_BRIEF_FILENAME,
  writeWorkspaceHandoffBrief,
  type HandoffRepoContext,
  type HandoffRequirementContext,
  type UpstreamAgentHandoff,
  type WorkspaceHandoffInput,
  type WorkspaceHandoffResult,
} from "./workspaces/handoff.ts";
export {
  deriveFallbackDraftTitle,
  extractCodeAnchorsFromMarkdown,
  extractPredevAnalysisFromMarkdown,
  extractRequirementDraftFromMarkdown,
  normalizeCollisionWarnings,
  parsePredevAnalysisJson,
  type PredevAnalysisStructured,
  type PredevCollisionWarning,
  type PredevRepoHint,
  type PredevVerificationSummary,
  type RequirementDraftExtracted,
} from "./workspaces/predev-analysis.ts";
export { parseWorkspaceFile, scanWorkspacePaths, scanWorkspaces } from "./workspaces/indexing.ts";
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
export {
  compareSemver,
  isNewerVersion,
  isValidReleaseTag,
  normalizeVersionString,
  parseSemver,
} from "./updater/semver.ts";
export {
  DEFAULT_UPDATE_REPO,
  fetchLatestGitHubRelease,
  resolveUpdateRepo,
} from "./updater/github.ts";
export { inspectTargetDiff, parseMigrationContent } from "./updater/schema-inspect.ts";
export {
  detectRestartMode,
  normalizeGitHubSlugFromUrl,
  readInstalledVersion,
  resolveDefaultRepoRoot,
  resolveGitHubRemote,
  resolveLaunchdServiceLabel,
  runUpdatePreflight,
} from "./updater/preflight.ts";
export {
  backupPostgresBeforeMigration,
  isLoopbackOrigin,
  normalizeComparablePath,
  probeBackendTopology,
  resolvePostgresDsn,
  startLocalSourceBackend,
  stopLocalSourceBackend,
  waitForBackendHealthy,
} from "./updater/backend-topology.ts";
export {
  executeUpdatePipeline,
  fetchAndInspectTag,
  resolveNpmInvocation,
  runSubprocess,
  type CommandRunner,
  type ExecuteUpdatePipelineOptions,
  type ExecuteUpdatePipelineResult,
  type SubprocessSpec,
} from "./updater/apply.ts";
export {
  createUpdateManager,
  DEFAULT_UPDATER_PREFERENCES,
  normalizeUpdaterPreferences,
  UpdateConflictError,
  type StartInstallInput,
  type UpdateManager,
  type UpdateManagerOptions,
} from "./updater/service.ts";
export type {
  ActiveTasksSummary,
  BackendSchemaStatus,
  BackendTopologyMode,
  BackendVersionStatus,
  ClientRestartRequest,
  GitHubReleaseFetchResult,
  GitHubReleaseInfo,
  ParsedSemver,
  RestartMode,
  SchemaMigrationPreviewItem,
  UpdateCheckState,
  UpdateDiffSummary,
  UpdateIssue,
  UpdateJobLogEntry,
  UpdateJobSnapshot,
  UpdatePlanSnapshot,
  UpdatePreflightResult,
  UpdaterPreferences,
  UpdateStage,
  UpdateStatusSnapshot,
} from "./updater/types.ts";
