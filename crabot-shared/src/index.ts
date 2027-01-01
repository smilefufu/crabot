export type { ConversationRequestSource } from './conversation-request-source.js'
export type { VerifyExecutionReadyParams, VerifyExecutionReadyResult } from './execution-safety.js'
export { parseAgentMcpRequest, parseAgentMcpResult, decodeAgentMcpBytes, type AgentMcpRequest, type AgentMcpResult, type AgentMcpOutputChunk } from './agent-mcp.js'
export { isAgentScheduleScriptDomain, isAgentScheduleScriptOutcome, parseAgentScheduleScriptRequest, type AgentScheduleScriptDomain,
  type AgentScheduleScriptOutcome, type AgentScheduleScriptRequest, type AgentScheduleScriptResult } from './agent-schedule-script.js'
export { isAgentBuiltinShellDomain, isExecutionTaskWorkspaceBinding, parseAgentBuiltinShellRequest,
  type AgentBuiltinShellDomain, type AgentBuiltinShellOutput, type AgentBuiltinShellRequest, type AgentBuiltinShellResult,
  type ExecutionTaskWorkspaceBinding } from './agent-builtin-shell.js'
export { BUILTIN_FILE_INPUT_BYTES, BUILTIN_FILE_OUTPUT_BYTES, WORKSPACE_GIT_OUTPUT_BYTES, parseAgentBuiltinFileRequest, parseWorkspaceGitInput,
  BUILTIN_FILE_DOMAIN_CALLS, type AgentBuiltinFileOutput, type AgentBuiltinFileRequest, type AgentBuiltinFileResult } from './agent-builtin-file.js'
// crabot-shared/src/index.ts
export type { ExecutionObservation, ExecutionResources } from './execution-observation.js'
export { MEMORY_DATA_RPC_METHODS, type MemoryAccessContext, type MemoryRequestContext, type VerifyMemoryAccessParams, type VerifyMemoryAccessResult, type VerifyMemoryRequestAccessResult, type MemoryDataRpcMethod } from './memory-access.js'
export {
  // Types
  type ModuleId,
  type ModelFormat,
  type FriendId,
  type SessionId,
  type TaskId,
  type MemoryId,
  type ScheduleId,
  type AgentCliExecutionRef,
  type ModuleStatus,
  type HealthStatus,
  type Request,
  type Response,
  type AcceptedResponse,
  type CallbackPayload,
  type ErrorDetail,
  type Event,
  type SubscribeParams,
  type PublishEventParams,
  type ResolveParams,
  type ResolvedModule,
  type ResolveResult,
  type HealthResult,
  type ModuleDefinition,
  type ModuleInfo,
  type RegisterParams,
  type PaginationParams,
  type PaginatedResult,
  type ProxyConfig,
  // Constants
  GlobalErrorCode,
  // Functions
  generateId,
  generateTimestamp,
  createSuccessResponse,
  createErrorResponse,
  createAcceptedResponse,
  createEvent,
} from './base-protocol.js'

export { canonicalizeJson, sha256CanonicalJson } from './canonical-json.js'
export { EFFECTIVE_TOOL_CATEGORIES, RETIRED_TOOL_CATEGORIES, TOOL_ENTRY_EXPLANATIONS, effectiveToolAccess, normalizeToolAccessUpdate,
  type EffectiveToolCategory, type RetiredToolCategory, type EffectiveToolAccessConfig, type ToolAccessUpdate } from './permission-entries.js'

export {
  ModuleBase,
  RpcClient,
  RpcError,
  RpcCallError,
  type ModuleConfig,
  type ModuleMetadata,
  type RpcTraceContext,
  type RpcHandlerContext,
  type SensitiveRpcTransportOptions,
  type SensitiveRpcMethod,
  isSensitiveRpcCall,
  type TraceStoreInterface,
} from './module-base.js'

export { ProxyManager, proxyManager } from './proxy-manager.js'

export { SYSTEM_SESSION, SYSTEM_SESSION_ID, SYSTEM_CHANNEL_ID } from './system-session.js'

export { CLI_WRITE_SUBCOMMANDS, CLI_MUST_CONFIRM_SUBCOMMANDS } from './cli-write-commands.js'

export {
  CLI_DOMAINS,
  classifyCliSubcommand,
  REQUIRES_CONTENT_REVIEW,
  type CliKind,
  type CliClassification,
  type CliDomain,
} from './cli-domains.js'

export {
  NON_AGENT_CRABOT_SKILL_NAMES,
  IRREVERSIBLE_CONFIRM_OPERATIONS,
  MCP_RELOAD_SCOPE_DESCRIPTION,
  type IrreversibleConfirmOperation,
  type McpServerRuntimeConnectionState,
  type McpServerLiveStatus,
  type MaskedMCPServerView,
  type MaskedSkillView,
  type MaskedSkillDetailView,
  type AdminUndoEntryView,
  type UndoExecutionResult,
  type ConfirmationSideEffect,
  type ConfirmationRequiredResult,
  type AgentMcpCallStatusResult,
  type McpCallStatusResult,
  type McpRestartResult,
  type ReconnectMcpServerParams,
  type ReconnectMcpServerResult,
  type SystemHealthSummary,
} from './self-management.js'

export {
  CLAIM_COMMANDS,
  CLAIM_PAIR_COMMANDS,
  UNCLAIMED_HINT_TEXT,
  ALREADY_CLAIMED_HINT_TEXT,
  UNCLAIMED_HINT_TEXT_EN,
  ALREADY_CLAIMED_HINT_TEXT_EN,
  LEGACY_UNCLAIMED_HINT_TEXT,
  LEGACY_ALREADY_CLAIMED_HINT_TEXT,
  GOAL_SHOW_PREFIX,
  GOAL_CLEAR_PREFIX,
  GOAL_LIST_EXACT,
  GOAL_SHOW_BARE,
  GOAL_CLEAR_BARE,
  GOAL_SHOW_PREFIX_EN,
  GOAL_CLEAR_PREFIX_EN,
  GOAL_LIST_EXACT_EN,
  GOAL_SHOW_BARE_EN,
  GOAL_CLEAR_BARE_EN,
  type ParsedGoalSlashCommand,
  normalizeSlash,
  parseGoalSlashCommand,
  getSlashCommandLocale,
  getUnclaimedHintText,
  getAlreadyClaimedHintText,
  isClaimCommand,
  isClaimSystemHint,
  isSlashSystemResponse,
  isLegacyUnclaimedHint,
  isLegacyAlreadyClaimedHint,
} from './slash-commands.js'

export {
  type Onboarder,
  type OnboarderEvent,
  type OnboarderBeginResult,
  type OnboarderFinishResult,
  type OnboarderFactory,
} from './onboarder.js'

export {
  type MarkdownFormat,
  type TelegramParseMode,
  MARKDOWN_FORMAT_VALUES,
  parseMarkdownFormat,
  decideMarkdownEnabled,
  hasMarkdownMarkers,
  markdownToTelegramHtml,
} from './markdown.js'

export * from './media-fetch/index.js'

export { INSTANCE_ID_REGEX, validateInstanceId, type InstanceIdResult } from './instance-id.js'

export type { ImageQuality, FetchImageParams, FetchImageResult } from './image-fetch.js'

export * from './voice.js'
export { validateVoiceAgentContext } from './voice-wire.js'
export * from './channel-protocol.js'
export { VoiceProtocolVersionError, VOICE_MAX_SAMPLES, assertVoiceUuid, validateVoiceSegments, validateVoiceManagementRequest, validateVoiceDeviceOwner, validateVoiceOwnerActivation, validateVoiceOwnerSaved, parseVoiceClientControl, validateSubmitVoiceTurn, encodeVoiceFrame, VoiceInputBuffer } from './voice-wire.js'
export { pcm16Wave, speechWaveToPcm, transcribeAudio, synthesizeAudio } from './audio-client.js'
export { voiceSessionId } from './voice-wire.js'
export { VOICE_MODEL_VERSIONS } from './voice-models.js'
export { testAudioService } from './audio-client.js'

export { parseVoiceConnection, voiceTerminalEntry, voiceSetupStatus } from './voice-connection.js'
export * from './computer-use.js'
export * from './execution-protection-status.js'
export * from './managed-desktop.js'

export { parseWorkspaceRelocationJobQuery } from './workspace-job-query.js'
export type { WorkspaceRecord, WorkspaceUsage, WorkspaceExecution, WorkspaceExecutionInventory, WorkspaceSummary, WorkspaceMaintenanceStatus, WorkspaceListResult,
  WorkspaceRelocationJobQuery, VerifyWorkspaceRelocationJobQueryResult, WorkspaceRelocationJobStage, WorkspaceRelocationJobStatus, WorkspaceRelocationStatusResult,
  WorkspaceRelocationAccepted, WorkspaceRelocationUnchanged, WorkspaceRelocationStartResult,
  VerifyWorkspaceRelocationStartParams, VerifyWorkspaceRelocationStartResult,
  WorkspaceRelocationPreviewRequest, WorkspaceRelocationPreviewResult, WorkspaceRelocationIssue,
  WorkspaceCreateRequest, WorkspaceUpdateRequest, WorkspaceRecordResult, WorkspaceGetResult, WorkspaceScanResult,
  WorkspaceRecoveryRuntimeStart, WorkspaceRecoveryRuntimeRegistration, WorkspaceRecoveryRuntimeInvocation,
  WorkspaceRecoveryRuntimePlan, WorkspaceRelocationRecoveryOffer, WorkspaceRelocationRecoveryPreviewResult, StartWorkspaceRelocationRecoveryParams, WorkspaceRelocationRecoveryAccepted, VerifyWorkspaceRelocationRecoveryRequestParams, VerifyWorkspaceRelocationRecoveryRequestResult,
  WorkspaceArchivedRelocationRecoveryOffer, WorkspaceInterruptedRelocationRecoveryOffer, StartWorkspaceArchivedRelocationRecoveryParams, StartWorkspaceInterruptedRelocationRecoveryParams,
  VerifyWorkspaceRelocationRecoveryAdmissionParams, VerifyWorkspaceRelocationRecoveryAdmissionResult,
  VerifyWorkspaceRelocationRecoveryRuntimeParams, VerifyWorkspaceRelocationRecoveryRuntimeResult,
  VerifyWorkspaceRelocationRecoveryRootParams, VerifyWorkspaceRelocationRecoveryRootResult,
  VerifyWorkspaceRelocationRecoveryFinalizationParams, VerifyWorkspaceRelocationRecoveryFinalizationResult,
  PrepareWorkspaceRelocationRecoveryCompletionParams, PrepareWorkspaceRelocationRecoveryCompletionResult,
  VerifyWorkspaceRelocationRecoveryReleaseParams, VerifyWorkspaceRelocationRecoveryReleaseResult, ReleaseWorkspaceRelocationRecoveryCompletionResult,
  ResumeWorkspaceRelocationRecoveryWebParams, ResumeWorkspaceRelocationRecoveryWebResult,
  VerifyWorkspaceRelocationRequestParams, VerifyWorkspaceRelocationRequestResult,
  QuiesceWorkspaceRelocationWebParams, QuiesceWorkspaceRelocationWebResult,
  WorkspaceRelocationFinalizationAction, WorkspaceRelocationFinalizationRequest,
  VerifyWorkspaceRelocationFinalizationParams, VerifyWorkspaceRelocationFinalizationResult,
  PrepareWorkspaceRelocationCompletionParams, PrepareWorkspaceRelocationCompletionResult, ResumeWorkspaceRelocationWebParams, ResumeWorkspaceRelocationWebResult,
  WorkspaceRelocationCoordinatorAction, VerifyWorkspaceRelocationCoordinatorParams, VerifyWorkspaceRelocationCoordinatorResult,
  VerifyWorkspaceRelocationRuntimeParams, VerifyWorkspaceRelocationRuntimeResult, VerifyWorkspaceRelocationRootParams, VerifyWorkspaceRelocationRootResult,
  WorkspaceRelocationImplementation, WorkspaceRelocationIncarnation, WorkspaceRelocationWorker,
  WorkerProcessIdentity, CaptureWorkspaceRelocationProcessesParams, CaptureWorkspaceRelocationProcessesResult,
  CaptureWorkspaceRelocationWorkersParams, CaptureWorkspaceRelocationWorkersResult,
  WorkspaceRelocationStopDispatch, WorkspaceRelocationStopStatus, WorkspaceRelocationStopResult,
  PrepareWorkspaceRelocationWorkerStopsParams, PrepareWorkspaceRelocationWorkerStopsResult,
  CompleteWorkspaceRelocationWorkerStopsParams, CompleteWorkspaceRelocationWorkerStopsResult,
  StopWorkspaceRelocationWorkersParams, StopWorkspaceRelocationWorkersResult } from './workspace-types.js'

export { isStoragePermission, type StoragePermission, type DirectoryStoragePermission, type AllDirectoriesStoragePermission } from './storage-permission.js'

export { workspaceMaintenancePending, assertWorkspaceExecutionAllowed } from './workspace-maintenance.js'

export { parseWorkspaceRelocationStartRequest } from './workspace-start-request.js'

export { parseWorkspaceRelocationRecoveryStartRequest } from './workspace-recovery-start-request.js'
export { geminiApiUrl, geminiApiHeaders, geminiModelId } from './gemini-api.js'

export type { WorkspaceInterruptedRecoveryRequest, WorkspaceInterruptedRecoveryRuntimeResult, WorkspaceInterruptedRecoveryWebVerificationParams, WorkspaceInterruptedRecoveryWebJob, WorkspaceInterruptedRecoveryWebVerificationResult, WorkspaceInterruptedRecoveryWebPrepared, WorkspaceInterruptedRecoveryWebResumed } from './workspace-types.js'
export type { WorkspaceInterruptedExecutionAuthorityParams, WorkspaceInterruptedExecutionAuthorityResult, WorkspaceInterruptedExecutionCaptureResult, CompleteWorkspaceInterruptedWorkerStopsParams } from './workspace-types.js'

export { RuntimeRpcPeer, RuntimeRpcError, getProcessRpcPeer, type RuntimeRpcCall } from './runtime-rpc.js'

export { mountChannel, type ChannelService, type ChannelPluginContext } from './channel-plugin.js'

export const CODEX_ADMIN_PROVIDER_KEY_ENV = 'CRABOT_WORKER_ADMIN_PROVIDER_KEY'

export {
  SUPPORTED_LOCALES,
  LOCALE_PREFERENCES,
  isSupportedLocale,
  isLocalePreference,
  resolveLocale,
  detectSystemLocale,
  type SupportedLocale,
  type LocalePreference,
} from './locale.js'

export {
  DurableStorageCorruptionError,
  StorageWarningCollector,
  renameWithRetry,
  renameSyncWithRetry,
  syncDirectory,
  syncDirectorySync,
  writeFileDurable,
  writeFileDurableSync,
  writeJsonDurable,
  writeJsonDurableSync,
  durableRename,
  durableRemovePath,
  durableRemoveFile,
  readJsonDurable,
  readJsonDurableSync,
  sanitizeRelativeStoragePath,
  isStorageCorruptionWarning,
  type StorageCorruptionKind,
  type StorageCorruptionAction,
  type StorageCorruptionWarning,
  type DurableReadCorruptionEvent,
  type DurableWriteOptions,
  type DurableJsonWriteOptions,
  type DurableReadJsonOptions,
  type RenameRetryOptions,
  type RenameSyncRetryOptions,
} from './durable-storage.js'
