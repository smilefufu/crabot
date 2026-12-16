import { verifyWorkspaceRecoveryAdmin } from './workspace-recovery-auth.js'
import { assertWorkspaceExecutionAllowed, isExecutionProtectionStatus, workspaceMaintenancePending } from 'crabot-shared'
import { createWorkspaceFinalizationWeb } from './workspace-finalization-web.js'
import { createWorkspaceRecoveryFinalizationWeb } from './workspace-recovery-finalization-web.js'
import { createWorkspaceInterruptedFinalizationWeb } from './workspace-interrupted-finalization-web.js'
import { parseFriendPermissionRecords, serializeFriendPermissionRecords } from './friend-permission-store.js'
import { WorkspaceRelocationRecoveryAcceptedSchema, WorkspaceRelocationRecoveryPreviewResultSchema, WorkspaceExecutionInventorySchema, WorkspaceIdSchema, WorkspaceRelocationStatusResultSchema, WorkspaceRelocationStartResultSchema } from 'crabot-client'
import { WorkspaceService } from './workspaces.js'
import { WorkspaceWebAdmissions, requiresWorkspaceWebAdmission } from './workspace-web-admissions.js'
import { parseWorkspaceRelocationRecoveryStartRequest, parseWorkspaceRelocationStartRequest, parseWorkspaceRelocationJobQuery } from 'crabot-shared'
import type { WorkspaceRelocationJobQuery, VerifyWorkspaceRelocationJobQueryResult, VerifyWorkspaceRelocationStartParams, VerifyWorkspaceRelocationStartResult, VerifyWorkspaceRelocationRecoveryRequestParams, VerifyWorkspaceRelocationRecoveryRequestResult, VerifyWorkspaceRelocationRequestParams, VerifyWorkspaceRelocationRequestResult, QuiesceWorkspaceRelocationWebParams, QuiesceWorkspaceRelocationWebResult } from 'crabot-shared'
import { resolveManagedMcpConfig } from './managed-mcp-runtime.js'
import type { ConversationRequestSource } from 'crabot-shared'
import type { VerifyMemoryAccessResult, VerifyMemoryRequestAccessResult } from 'crabot-shared'
import { adminWebTransport } from './admin-web-transport.js'
import { ManagedDesktopWeb } from './managed-desktop-web.js'
import { verifiedBrowserOrigin } from './private-http-origin.js'
import { EXECUTION_PROTECTION_UNAVAILABLE, EXECUTION_PROTECTION_RETRY_MESSAGE, isExecutionProtectionUnavailable,
  type VerifyAdminChatExecutionReadyParams, type VerifyAdminChatExecutionReadyResult } from 'crabot-shared'
import { UserSandboxSettingController } from './user-sandbox-setting.js'
import { isUserSandboxChallengeId, type AdminUserSandboxSettingParams, type VerifyUserSandboxHumanParams,
  type VerifyUserSandboxHumanResult, type VerifiedUserSandboxSetting, type UserSandboxOwnerConfirmation } from 'crabot-shared/dist/user-sandbox-setting.js'
import { parseAdminManagedCodexApprovalRequest, parseAdminManagedCodexApprovalResult,
  type VerifyManagedCodexHumanParams, type VerifyManagedCodexHumanResult } from 'crabot-shared/dist/admin-managed-codex-approval.js'
import { ChatIntakeActionSchema, RequestIdSchema, parseChatMultipartMetadata } from 'crabot-client'
import { correlateHttpRequest } from './http-diagnostics.js'
import { DesktopSessions, type DesktopClaims } from './desktop-session.js'
import { VoiceGateway } from './voice-gateway.js'
import { loadVoiceTls } from './voice-tls.js'
import { VoiceAdmin } from './voice-admin.js'
import { parseVoiceConnection, VOICE_MODEL_VERSIONS, testAudioService, type GetVoiceConfigParams } from 'crabot-shared'
import { normalizeToolAccessUpdate } from './permission-entries.js'
/**
 * Admin 模块 - Crabot 管理后台
 *
 * @see crabot-docs/protocols/protocol-admin.md
 */

import { createRequire } from 'node:module'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import type { Socket, Server as NetServer } from 'node:net'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import { createReadStream, createWriteStream, constants as fsConstants } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { isDeepStrictEqual } from 'node:util'
import yaml from 'js-yaml'
import { buildBackupOverview } from './openclaw-import/build-overview.js'
import { runImport, type ImportSelections } from './openclaw-import/run-import.js'
import { buildImportDeps } from './openclaw-import/build-import-deps.js'
import { StagedUploadStore } from './openclaw-import/staged-upload-store.js'
import { BACKUP_CATEGORIES, DEFAULT_CATEGORIES } from './backup/categories.js'
import { exportArchive } from './backup/export-archive.js'
import type { BackupCategory } from './backup/types.js'
import { validateBackupManifest } from './backup/manifest.js'
import { runCrabotImport, ImportPreflightRejected, type ImportDeps } from './backup/import/run-import.js'
import type { ImportStatus, OnConflict, ImportItemResult } from './backup/import/import-types.js'
import { shouldDisableOnImport } from './backup/import/schedule-arm.js'
import { VersionService } from './version/version-service.js'
import { startUpgrade, canUpgrade, isUpgradeInProgress, requiresDesktopUpdater, DESKTOP_UPGRADE_REASON } from './version/upgrade-runner.js'
import { readArchiveTextFile, listArchiveEntries } from './openclaw-import/archive-reader.js'
import { readJsonArrayFromArchive } from './backup/import/read-archive-category.js'
import { extractArchiveSubtree } from './openclaw-import/extract-subtree.js'
import { CoreAgentConfigMutationCoordinator } from './core-agent-config-revision-store.js'
import { WorkerImplementationStore } from './worker-implementation-store.js'
import type { WorkerImplementationRuntimeConfig, CLIWorkerImplId } from './types.js'
import { WorkerConnectionRevisionSigner } from './worker-connection-revision.js'
import { WorkerOperationAssertions } from './worker-operation-assertions.js'
import { WorkboardAdminAssertions } from './workboard-admin-assertions.js'
import { LegacyAgentArchiveStore, LegacyAgentArchiveError } from './legacy-agent-archive.js'
import { CoreAgentCutoverStore } from './core-agent-cutover.js'
import { CORE_AGENT_DEFINITION } from './core-agent-definition.js'
import { BrowserManager } from './browser-manager.js'
import { PermissionTemplateManager } from './permission-template-manager.js'
import { decodePathSegment, isPathSafeSegment } from './http-path.js'
import { canonicalizeJson,
  ModuleBase,
  type ModuleConfig,
  type Event,
  type ModuleId,
  type FriendId,
  type SessionId,
  type TaskId,
  type ScheduleId,
  type AgentCliExecutionRef,
  type CliDomain,
  MCP_RELOAD_SCOPE_DESCRIPTION,
  type AdminUndoEntryView,
  type ConfirmationRequiredResult,
  type MaskedMCPServerView,
  type MaskedSkillDetailView,
  type MaskedSkillView,
  type AgentMcpCallStatusResult,
  type McpCallStatusResult,
  type McpRestartResult,
  type ReconnectMcpServerParams,
  type ReconnectMcpServerResult,
  type SystemHealthSummary,
  type UndoExecutionResult,
  generateId,
  generateTimestamp,
  proxyManager,
  ProxyManager,
  type ProxyConfig,
  type RpcHandlerContext, type ResolvedModule,
  type MemoryDataRpcMethod,
  RpcError,
  RpcCallError,
  sha256CanonicalJson,
  CLAIM_COMMANDS,
  CLAIM_PAIR_COMMANDS,
  normalizeSlash,
  UNCLAIMED_HINT_TEXT,
  ALREADY_CLAIMED_HINT_TEXT,
  GOAL_SHOW_PREFIX,
  GOAL_CLEAR_PREFIX,
  GOAL_LIST_EXACT,
  GOAL_SHOW_BARE,
  GOAL_CLEAR_BARE,
} from 'crabot-shared'
import {
  isRetiredNonAgentSkill,
  maskDomainSummary,
  maskTextSecrets,
  SelfManagementService,
  type SkillMetaSnapshot,
  toAdminUndoEntryView,
  toMaskedMcpServerView,
  toMaskedSkillView,
} from './self-management-service.js'
import {
  type CompleteDailyReflectionParams,
  type CompleteDailyReflectionResult,
  type Friend,
  type PermissionTemplate,
  type ChannelIdentity,
  type AdminConfig,
  type PendingMessage,
  type LoginRequest,
  type LoginResponse,
  type MeResponse,
  type ChangePasswordRequest,
  type CreateFriendParams,
  type UpdateFriendParams,
  type ResolveFriendParams,
  type FriendPermission,
  DEFAULT_ADMIN_CONFIG,
  AdminErrorCode,
  type Task,
  type Schedule,
  type ScheduleScript,
  type ScheduleScriptDeliverCondition,
  type ScheduleScriptInput,
  type ScheduleView,
  type AgentCliCredentialContext,
  type IssueAgentCliCredentialParams,
  type IssueAgentCliCredentialResult,
  type TaskStatus,
  type CreateTaskParams,
  type GetTaskParams,
  type ListTasksParams,
  // spec 2026-06-09-task-trace-tool-unification.md §4.3 + §4.4
  type TraceSummary,
  type CleanupOldTasksByCountParams,
  type CleanupOldTasksByCountResult,
  type UpdateTaskStatusParams,
  type AssignWorkerParams,
  type UpdatePlanParams,
  type AppendMessageParams,
  type GetTaskMessagesParams,
  type TaskStats,
  type CreateScheduleParams,
  type GetScheduleParams,
  type ListSchedulesParams,
  type UpdateScheduleParams,
  type DeleteScheduleParams,
  type TriggerNowParams,
  type TaskMessage,
  type TaskPriority,
  type ScheduleTrigger,
  type ScheduleTriggerType,
  type ScheduleTargetSession,
  type AdminEventPayloads,
  type ModelProvider,
  type CreateModelProviderParams,
  type UpdateModelProviderParams,
  type ImportFromVendorParams,
  type GlobalModelConfig,
  type GetAgentModelConfigResult,
  type LLMConnectionInfo,
  type AgentImplementation,
  type AgentInstance,
  type AgentInstanceConfig,
  type ResolvedAgentConfig,
  type CoreAgentRuntimeConfig,
  type SubAgentConfig,
  type SubAgentRegistryEntry,
  type UpdateAgentConfigParams,
  type ListAgentImplementationsParams,
  type ListAgentInstancesParams,
  type ChannelImplementation,
  type ChannelInstance,
  type ChannelConfig,
  type CreateChannelInstanceParams,
  type UpdateChannelInstanceParams,
  type UpdateChannelConfigParams,
  type ListChannelImplementationsParams,
  type ListChannelInstancesParams,
  type ModuleSource,
  type ChatCallbackParams,
  type ChatCallbackResult,
  type GetChatHistoryParams,
  type GetChatHistoryResult,
  type UpsertPendingMessageParams,
  type UpsertPendingMessageResult,
  type ChatAcknowledgeParams,
  type ChatSendMessageParams,
  type ChatSendMessageResult,
  type ChatTaskSnapshot,
  type AgentTaskStatus,
  type LedgerWorkerBrief,
  type ChannelMessageRef,
  type FriendPermissionConfig,
  type GetFriendPermissionResult,
  type ResolvedPermissions,
  type GroupSessionPermissionConfig,
  type GetGroupSessionConfigParams,
  type GetGroupSessionConfigResult,
  type UpdateGroupSessionConfigParams,
  type UpdateGroupSessionConfigResult,
  type DeleteGroupSessionConfigParams,
  type DeleteGroupSessionConfigResult,
  type UpdateFriendPermissionBody,
  type CreatePermissionTemplateParams,
  type UpdatePermissionTemplateParams,
  type DialogObjectChannelSession,
  type CliAccessConfig,
  CLI_DOMAINS,
  createCliAccessConfig,
  type ResolvePrincipalPermissionsParams,
  type ResolvePrincipalPermissionsResult,
  type ResolveRequestPermissionSourceParams,
  type ResolveRequestPermissionSourceResult,
  type RequestPermissionSource,
  type ResolveRequestPermissionSourcesParams,
  type ResolveRequestPermissionSourcesResult,
  type SetTaskGoalParams,
  type SetTaskGoalResult,
  type AppendTaskGoalAuditEntryParams,
  type AppendTaskGoalAuditEntryResult,
  type IncrementTaskGoalTokensParams,
  type IncrementTaskGoalTokensResult,
  type CompleteTaskGoalParams,
  type CompleteTaskGoalResult,
  type ClearTaskGoalParams,
  type ClearTaskGoalResult,
} from './types.js'
import {
  buildNewTaskGoal,
  appendAuditEntry,
  incrementTokens,
  transitionGoalStatus,
  shouldAutoBlock,
  TASK_GOAL_BLOCKED_THRESHOLD,
} from './task-goal.js'

const SCHEDULE_SCRIPT_DELIVER_CONDITIONS = new Set<ScheduleScriptDeliverCondition>(['always', 'non_empty', 'on_error'])

export const DAILY_REFLECTION_MAX_WINDOW_MS = 72 * 60 * 60 * 1000
export const DAILY_REFLECTION_MAX_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000

export function buildDailyReflectionWindow(
  watermark: string,
  now: Date,
): { window_start: string; window_end: string; expected_watermark?: string } {
  const wmMs = Date.parse(watermark)
  const nowMs = now.getTime()
  if (!Number.isFinite(wmMs) || nowMs <= wmMs) {
    return { window_start: watermark, window_end: now.toISOString() }
  }
  if (nowMs - wmMs > DAILY_REFLECTION_MAX_LOOKBACK_MS) {
    const startMs = nowMs - DAILY_REFLECTION_MAX_LOOKBACK_MS
    const endMs = Math.min(nowMs, startMs + DAILY_REFLECTION_MAX_WINDOW_MS)
    const window_start = new Date(startMs).toISOString()
    const window_end = new Date(endMs).toISOString()
    console.warn(`[Admin] Daily reflection backlog exceeded 7d (${watermark} -> ${now.toISOString()}); advancing window_start to ${window_start}`)
    return { window_start, window_end, expected_watermark: watermark }
  }
  const endMs = Math.min(nowMs, wmMs + DAILY_REFLECTION_MAX_WINDOW_MS)
  return { window_start: watermark, window_end: new Date(endMs).toISOString() }
}
import { resolvePermissionSessionTarget } from './permission-session-target.js'
import { ModelProviderManager, imageResultToConfigFields } from './model-provider-manager.js'
import { AgentManager } from './agent-manager.js'
import { validateAgentSlotThinking } from './agent-config-thinking.js'
import { validateOnboardingParams } from './onboarding-params.js'
import { buildOnboardFinishResponse } from './onboard-finish-response.js'
import { ChannelManager } from './channel-manager.js'
import {
  migrateScheduleTargetSession,
  repairScheduleTargetSession,
  type SessionTypeLookup,
  type TargetSessionRepairLookup,
} from './schedule-migration.js'
import { ModuleInstaller } from './module-installer.js'
import { ChatManager, buildChatTaskSnapshot } from './chat-manager.js'
import { chatIntakeHttpError, type SystemChatLogin } from './system-chat-intake.js'
import { MediaStore } from './media-store.js'
import { handleTmpPageRequest, resolveTmpPageBaseUrl } from './tmp-page-proxy.js'
import {
  MCPServerManager,
  SkillManager,
  EssentialToolsManager,
  DuplicateSkillError,
  type MCPServerRegistryEntry,
  type SkillRegistryEntry,
} from './mcp-skill-manager.js'
import { SubAgentManager, resolveSubAgentModel } from './subagent-manager.js'
import { getPresetVendors, initVendorRegistry } from './vendor-registry.js'
import { Cron } from 'croner'
import { ScheduleEngine } from './schedule-engine.js'
import { getProcessRpcPeer } from 'crabot-shared/dist/runtime-rpc.js'
import { isAcceptSystemChannelIntakeParams, type SystemChannelOrigin, type SystemChannelOriginal, type SystemChannelAccount } from 'crabot-shared/dist/system-channel-intake.js'
import { SystemChannelIntake } from './system-channel-intake.js'
import { SystemChannelDispatch } from './system-channel-dispatch.js'
import { SystemExecutionTurn } from './system-execution-turn.js'
import { SystemScheduleDispatch } from './system-schedule-dispatch.js'
import { SystemScheduleIntake, sameSchedulePlan } from './system-schedule-intake.js'
import { renderScheduleInstruction } from './schedule-instruction.js'
import {
  collectDialogObjectChannelSessions,
  extractChannelIdentityFromPrivateSession,
  projectApplicationDialogObjects,
  projectFriendDialogObjects,
  projectGroupDialogObjects,
  projectPrivatePoolDialogObjects,
  sessionHasMasterParticipant,
} from './dialog-objects.js'
import { createMemoryV2RestRouter } from './memory-v2-rest.js'
import { OnboardingManager } from './onboarding-manager.js'
import { SlackOnboardingSessions, isSlackLocalOnboarding, SlackOnboardingHttpError } from './slack-onboarding-sessions.js'
import {
  mergeMasterChannelIdentity,
  buildOnboardingPushMessage,
  ONBOARDING_MASTER_DEFAULT_DISPLAY_NAME,
} from './onboarding-master.js'
import type { Onboarder } from 'crabot-shared'
import { tailLogFile } from './module-log-tail.js'
import {
  VALID_TRANSITIONS,
  applyDerivedFields,
  assertTaskInvariants,
  repairTaskInvariants,
} from './task-state-machine.js'
import { getBuiltinSkills } from './builtin-skills.js'
import { groupSessionConfigKey, parseGroupSessionConfig, parseGroupSessionConfigRecord, loadGroupSessionConfigs, serializeGroupSessionConfigs, quarantineGroupSessionConfigs } from './group-session-config.js'
import { getBuiltinSubAgents } from './builtin-subagents.js'
import {
  resolveTaskByShortIdPrefix,
  formatGoalShowResponse,
  formatGoalShowNotFound,
  formatGoalShowNoGoal,
  formatGoalClearResponse,
  formatGoalClearAlreadyTerminal,
  formatGoalClearAmbiguous,
  formatGoalListResponse,
  formatMissingIdResponse,
} from './goal-slash.js'
import { readCredentials, verifyPassword, rotateCredentials, writeCredentials, newCredentialsFromPassword, createCredentialsIfAbsent } from './credentials.js'
import { ComputerUseSetup } from './computer-use-setup.js'
import { isStandardComputerUse, type ComputerUseRuntimeStatus, type ComputerUseSetupRequest } from 'crabot-shared'
import { getAdminLogsDir, getDataRootDir } from './core/data-paths.js'

// ============================================================================
// JWT 工具函数
// ============================================================================

interface JwtPayload {
  sub: string
  iat: number
  exp: number
  e?: number          // token_epoch；internal-token 无此字段
  agent_cli?: AgentCliCredentialContext
  desktop?: DesktopClaims
}

interface AgentCliWebAuth {
  context: AgentCliCredentialContext
  shell: boolean
  masterPrivate: boolean
}

interface AgentCliRoute {
  domain: CliDomain
  access: 'read' | 'write'
}

function classifyAgentCliRoute(method: string | undefined, pathname: string): AgentCliRoute | null {
  if (!method) return null
  const access = method === 'GET' ? 'read' : 'write'
  const allowed = (domain: CliDomain, methods: readonly string[], pattern: RegExp): AgentCliRoute | null =>
    methods.includes(method) && pattern.test(pathname) ? { domain, access } : null

  return allowed('provider', ['GET', 'POST', 'DELETE'], /^\/api\/model-providers(?:\/[^/]+(?:\/(?:test|refresh-models))?)?$/)
    ?? allowed('agent', ['GET', 'PATCH'], /^\/api\/agent-instances(?:\/[^/]+(?:\/config)?)?$/)
    ?? allowed('agent', ['POST'], /^\/api\/modules\/crabot-agent\/restart$/)
    ?? allowed('mcp', ['GET', 'POST', 'PATCH', 'DELETE'], /^\/api\/mcp-servers(?:\/import-json|\/[^/]+(?:\/restart)?)?$/)
    ?? allowed('skill', ['GET', 'POST', 'PATCH', 'DELETE'], /^\/api\/skills(?:\/import-git\/(?:scan|install)|\/import-local|\/[^/]+(?:\/restore)?)?$/)
    ?? allowed('schedule', ['GET', 'POST', 'PATCH', 'DELETE'], /^\/api\/schedules(?:\/[^/]+(?:\/trigger)?)?$/)
    ?? allowed('channel', ['GET', 'POST', 'PATCH'], /^\/api\/channel-instances(?:\/[^/]+(?:\/(?:config|start|stop|restart))?)?$/)
    ?? allowed('friend', ['GET', 'POST', 'PATCH', 'DELETE'], /^\/api\/friends(?:\/[^/]+)?$/)
    ?? allowed('permission', ['GET', 'POST', 'PATCH', 'DELETE'], /^\/api\/permission-templates(?:\/[^/]+)?$/)
    ?? allowed('config', ['GET', 'PATCH'], /^\/api\/(?:model-config\/global|proxy-config)$/)
    ?? allowed('config', ['GET'], /^\/api\/model-config\/agents\/crabot-agent$/)
    ?? allowed('undo', ['GET', 'POST'], /^\/api\/undo$/)
}

function hasCliAccess(actual: 'none' | 'read' | 'write', required: 'read' | 'write'): boolean {
  return actual === 'write' || (required === 'read' && actual === 'read')
}

function sameScheduleTarget(a: ScheduleTargetSession, b: ScheduleTargetSession): boolean {
  return a.channel_id === b.channel_id && a.session_id === b.session_id && a.type === b.type
}

function isAdminChatMasterIdentity(
  creatorFriendId: FriendId | undefined,
  targetSession: ScheduleTargetSession,
): boolean {
  return creatorFriendId === 'master'
    && targetSession.channel_id === 'admin-web'
    && targetSession.session_id === 'admin-chat'
    && targetSession.type === 'private'
}

function base64UrlEncode(data: string): string {
  return Buffer.from(data)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
}

function signJwt(payload: JwtPayload, secret: string): string {
  const header = { alg: 'HS256', typ: 'JWT' }
  const headerB64 = base64UrlEncode(JSON.stringify(header))
  const payloadB64 = base64UrlEncode(JSON.stringify(payload))
  const signature = crypto
    .createHmac('sha256', secret)
    .update(`${headerB64}.${payloadB64}`)
    .digest('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
  return `${headerB64}.${payloadB64}.${signature}`
}

function verifyJwt(token: string, secret: string): JwtPayload | null {
  const parts = token.split('.')
  if (parts.length !== 3) return null

  const [headerB64, payloadB64, signatureB64] = parts
  const expectedSignature = crypto
    .createHmac('sha256', secret)
    .update(`${headerB64}.${payloadB64}`)
    .digest('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')

  if (!/^[A-Za-z0-9_-]{43}$/.test(signatureB64) || signatureB64.length !== expectedSignature.length
    || !crypto.timingSafeEqual(Buffer.from(signatureB64), Buffer.from(expectedSignature))) return null

  try {
    const header = JSON.parse(Buffer.from(headerB64, 'base64').toString())
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64').toString())
    if (header.alg !== 'HS256' || typeof payload.sub !== 'string' || !Number.isSafeInteger(payload.iat)
      || !Number.isSafeInteger(payload.exp) || payload.exp <= Math.floor(Date.now() / 1000)) return null
    return payload
  } catch {
    return null
  }
}

async function verifyJwtWithEpoch(
  token: string,
  secret: string,
  dataDir: string,
): Promise<JwtPayload | null> {
  const payload = verifyJwt(token, secret)
  if (!payload) return null
  if (payload.sub === 'internal') return payload   // 豁免

  const cred = await readCredentials(dataDir)
  if (!cred) return null
  if (payload.e !== cred.token_epoch) return null
  return payload
}

// ============================================================================
// Scene Profile 工具函数
// ============================================================================

interface SceneIdentity {
  type: 'friend' | 'group_session'
  friend_id?: string
  channel_id?: string
  session_id?: string
}

function parseSceneKey(key: string): SceneIdentity {
  const decoded = decodeURIComponent(key)
  if (decoded.startsWith('friend:')) {
    const friendId = decoded.slice('friend:'.length)
    if (!friendId) throw new Error(`Invalid friend scene key: ${decoded}`)
    return { type: 'friend', friend_id: friendId }
  }
  if (decoded.startsWith('group:')) {
    const rest = decoded.slice('group:'.length)
    const idx = rest.indexOf(':')
    if (idx <= 0 || idx === rest.length - 1) {
      throw new Error(`Invalid group scene key: ${decoded}`)
    }
    return {
      type: 'group_session',
      channel_id: rest.slice(0, idx),
      session_id: rest.slice(idx + 1),
    }
  }
  throw new Error(`Unknown scene key: ${decoded}`)
}

function defaultSceneProfileLabel(scene: SceneIdentity): string {
  if (scene.type === 'friend') return `friend:${scene.friend_id}`
  return `group:${scene.channel_id}:${scene.session_id}`
}

function normalizeSceneProfileTextField(
  value: string | undefined,
  fallback: string,
): string {
  if (value === undefined) {
    return fallback
  }
  const trimmed = value.trim()
  return trimmed || fallback
}

/**
 * Admin 运行代码根（升级目标 = 当前运行的代码，而非 data 目录的家）。
 * 优先用 cli.mjs 设的 CRABOT_HOME；dev.sh 直起 MM 不经 cli.mjs，回退到本模块编译产物位置
 * （crabot-admin/dist → 上两级 = 仓库根）。不从 data_dir 反推——代码与 data 可能不同根
 * （全局 crabot start 用 ~/.crabot/data 但代码在 repo），反推会把 data 的家误当代码的家。
 */
const CRABOT_HOME = process.env.CRABOT_HOME ?? path.resolve(__dirname, '../..')

// Mirror Core's protected startup selection. Management must work even when the sandbox cannot report ready.
function usesFixedModuleEnvironment(moduleId: string): boolean {
  if (moduleId === 'crabot-agent') return true
  if (moduleId !== 'admin-web') return false
  const root = path.resolve(__dirname, '../..')
  const installation = require('../../scripts/lib/cli-location.cjs').assertSelectedCli(root)
  if (require('../../scripts/lib/system-host-execution.cjs').requiresManagedSystemExecution(installation)) return true
  if (installation) return installation.scope === 'user' || installation.scope === 'desktop'
  if (process.platform === 'darwin') return Boolean(require('../../scripts/lib/mac-app-binding.cjs').macAppPathForCore(root))
  return process.platform === 'linux' && Boolean(require('../../scripts/lib/ubuntu-app-binding.cjs').ubuntuAppForCore(root))
}

/**
 * admin-web 伪 channel 的 id（spec 2026-06-10-master-chat-redesign §4）：manager 的
 * `send_message` 与 worker 的结果回报都经它路由回聊天界面。任务状态卡的归属判据。
 */
const ADMIN_CHAT_CHANNEL_ID = 'admin-web'

/**
 * query string 里的整数参数。缺省或非法（`?page=abc` / `?page_size=`）一律回落到 fallback。
 *
 * 与既有端点惯用的裸 `parseInt(x ?? '20', 10)` 的差别只在于挡住了 NaN——`/api/agent/workers*`
 * 的 page/page_size/seq 会原样进入 agent 侧的 slice/filter，NaN 会静默返回空结果而不报错。
 */
function coreAgentOrchestrationConfig(): CoreAgentRuntimeConfig['orchestration'] {
  return {
    front_context_recent_messages_window_hours: 6,
    front_context_recent_messages_max_cap: 50,
    front_context_short_term_memory_window_hours: 12,
    front_context_short_term_memory_max_cap: 30,
    worker_recent_messages_window_hours: 4,
    worker_recent_messages_max_cap: 50,
    worker_short_term_memory_window_hours: 12,
    worker_short_term_memory_max_cap: 10,
    worker_long_term_memory_limit: 5,
    front_agent_timeout: 30,
    session_state_ttl: 3600,
    worker_config_refresh_interval: 60,
    front_agent_queue_max_length: 100,
    front_agent_queue_timeout: 300,
  }
}
function parseIntParam(raw: string | null, fallback: number): number {
  const parsed = Number.parseInt(raw ?? '', 10)
  return Number.isFinite(parsed) ? parsed : fallback
}

/**
 * 没有合理 fallback 的整数参数（`?seq=`）：缺省或非法一律返回 undefined，由调用方**不下发
 * 该字段**，让 agent 侧走它自己的缺省语义。
 *
 * 不能像 page/page_size 那样回落到一个具体数字：化身 seq 从 1 开始编号，回落 0 在台账里
 * 永远不存在（output 端点因此 500、trace 端点静默返回空），回落 1 则锁死在**最早**那个
 * 化身上——worker 经历 revive/handoff 后主线早已不是 seq=1。唯一正确的缺省是"主线化身"，
 * 而那只有 agent 侧（持台账）算得出来。
 */
function parseOptionalIntParam(raw: string | null): number | undefined {
  const parsed = Number.parseInt(raw ?? '', 10)
  return Number.isFinite(parsed) ? parsed : undefined
}

/**
 * `/api/agent/workers*` 按 Worker 或 child 读的端点统一的“不存在 → 404”判定。
 *
 * agent 侧同一件事有两处文案，大小写不同：`unified-agent.ts` 的 handler 显式抛
 * `Worker not found: <id>`（detail / trace），`harness.ts` 的 `WorkerNotFoundError` 抛
 * `worker not found: <id>`（terminal 走 `harness.getWorkerTerminal`）。各端点各写各的匹配串时，
 * terminal 端点对同一个不存在的 id 落 500 而另外两个落 404（P5 review 修复第二轮）。
 * 抽成一个谓词共用，是为了不让这种不对称再次悄悄漂移出来。
 *
 * 只做大小写归一、不放宽到 `includes('not found')`：agent 侧其它真错（如
 * `no incarnation with seq=N found for worker <id>` —— 化身不存在而非 worker 不存在）必须
 * 继续落 500，否则前端分不清"这个 worker 没了"和"这个化身没了"。
 */
function isWorkerNotFoundError(message: string): boolean {
  const normalized = message.toLowerCase()
  return normalized.includes('worker not found') || normalized.includes('worker subagent not found')
}

function isManagerNotFoundError(message: string): boolean {
  return message.includes('Manager 不存在:')
}

function decodeManagerKeyForApi(raw: string, res: ServerResponse): string | undefined {
  try {
    return decodeURIComponent(raw)
  } catch {
    sendJson(res, 400, { error: 'Invalid percent-encoding in manager key' })
    return undefined
  }
}

function parseStrictPositiveInt(raw: string | null): number | undefined {
  if (raw === null || !/^[1-9]\d*$/.test(raw)) return undefined
  const parsed = Number(raw)
  return Number.isSafeInteger(parsed) ? parsed : undefined
}

type WorkboardAdminMutationInput =
  | { action: 'create_objective'; objective: Record<string, unknown> }
  | { action: 'revise_objective'; objective_id: string; objective: Record<string, unknown> }
  | { action: 'archive_objective'; objective_id: string; archived_as: 'completed' | 'abandoned' }
  | { action: 'create_work_item'; objective_id: string; work_item: Record<string, unknown> }
  | {
      action: 'revise_work_item'
      work_item_id: string
      target_objective_id?: string
      work_item: Record<string, unknown>
    }
  | {
      action: 'archive_work_item'
      work_item_id: string
      archived_as: 'completed' | 'abandoned'
    }

function hasOnlyWorkboardMutationBody(body: Record<string, unknown>, mutationKeys: readonly string[]): boolean {
  const allowed = new Set(['action', 'expected_revision', ...mutationKeys])
  return Object.keys(body).every((key) => allowed.has(key))
}

function parseWorkboardAdminMutation(body: Record<string, unknown>): WorkboardAdminMutationInput {
  if (body.action === 'create_objective'
    && isPlainRecord(body.objective)
    && hasOnlyWorkboardMutationBody(body, ['objective'])) {
    return { action: 'create_objective', objective: body.objective }
  }
  if (body.action === 'revise_objective'
    && typeof body.objective_id === 'string'
    && isPlainRecord(body.objective)
    && hasOnlyWorkboardMutationBody(body, ['objective_id', 'objective'])) {
    return {
      action: 'revise_objective',
      objective_id: body.objective_id,
      objective: body.objective,
    }
  }
  if (
    body.action === 'archive_objective'
    && typeof body.objective_id === 'string'
    && (body.archived_as === 'completed' || body.archived_as === 'abandoned')
    && hasOnlyWorkboardMutationBody(body, ['objective_id', 'archived_as'])
  ) {
    return {
      action: 'archive_objective',
      objective_id: body.objective_id,
      archived_as: body.archived_as,
    }
  }
  if (body.action === 'create_work_item'
    && typeof body.objective_id === 'string'
    && isPlainRecord(body.work_item)
    && hasOnlyWorkboardMutationBody(body, ['objective_id', 'work_item'])) {
    return { action: 'create_work_item', objective_id: body.objective_id, work_item: body.work_item }
  }
  if (
    body.action === 'revise_work_item'
    && typeof body.work_item_id === 'string'
    && (body.target_objective_id === undefined || typeof body.target_objective_id === 'string')
    && isPlainRecord(body.work_item)
    && hasOnlyWorkboardMutationBody(body, ['work_item_id', 'target_objective_id', 'work_item'])
  ) {
    return {
      action: 'revise_work_item',
      work_item_id: body.work_item_id,
      ...(body.target_objective_id === undefined ? {} : { target_objective_id: body.target_objective_id }),
      work_item: body.work_item,
    }
  }
  if (
    body.action === 'archive_work_item'
    && typeof body.work_item_id === 'string'
    && (body.archived_as === 'completed' || body.archived_as === 'abandoned')
    && hasOnlyWorkboardMutationBody(body, ['work_item_id', 'archived_as'])
  ) {
    return {
      action: 'archive_work_item',
      work_item_id: body.work_item_id,
      archived_as: body.archived_as,
    }
  }
  throw new RpcError('INVALID_PARAMS', '任务板修改参数非法')
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

async function wrapJsonHandler(res: ServerResponse, errorLabel: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    sendJson(res, 200, await fn())
  } catch (err) {
    const code = (err as { code?: unknown })?.code
    sendJson(res, code === 'ADMIN_CORE_AGENT_CUTOVER_INCOMPLETE' ? 503 : 500, { error: err instanceof Error ? err.message : errorLabel })
  }
}

// ============================================================================
// Admin 模块
// ============================================================================

/**
 * Admin 模块实现
 */
export class AdminModule extends ModuleBase {
  private readonly adminConfig: AdminConfig
  private readonly configMutationCoordinator: CoreAgentConfigMutationCoordinator
  private readonly cutoverStore: CoreAgentCutoverStore
  private readonly legacyArchiveStore: LegacyAgentArchiveStore
  private readonly managementOnly: boolean
  private readonly cutoverBearer?: string
  private cutoverActivated = false
  private workspaceStartupSuspended = false
  private workspaceStartupDefinitions?: Promise<void>
  private workspaceStartupActivation?: Promise<void>
  private workspaceStartupSkillsPending = false
  private configInvalidationPublicationEnabled = false
  private configDrainRetryTimer?: ReturnType<typeof setTimeout>
  private configDrainRetryDelayMs = 1_000
  private cutoverAttempt: Promise<void> | null = null
  private cutoverRecoveryReason: string | null = null
  private cutoverWakeSleep: (() => void) | null = null
  private cutoverRetryTimer?: ReturnType<typeof setTimeout>
  private cutoverRetryTrigger: (() => void) | null = null
  private cutoverRetryStopped = false
  private webServer: NetServer | null = null
  private closeWebTransport?: () => void
  private managedDesktopWeb?: ManagedDesktopWeb
  private userSandboxSettings?: UserSandboxSettingController
  private voiceFingerprint?: string
  private voiceGateway!: VoiceGateway
  private jwtSecret: string = ''
  private desktopSessions?: DesktopSessions

  // 数据存储
  private friends: Map<FriendId, Friend> = new Map()
  private permissionTemplateManager = new PermissionTemplateManager()
  private pendingMessages: Map<string, PendingMessage> = new Map()
  private channelIdentityIndex: Map<string, FriendId> = new Map() // 快速查找
  private tasks: Map<TaskId, Task> = new Map()
  private schedules: Map<ScheduleId, Schedule> = new Map()
  private sessionConfigs: Map<string, GroupSessionPermissionConfig> = new Map()
  private friendPermissionConfigs: Map<FriendId, FriendPermissionConfig> = new Map()
  private friendStorageOverrides = new Map<FriendId, import('./types.js').StoragePermission>()

  // 模型供应商管理器
  private modelProviderManager: ModelProviderManager

  // Agent 管理器
  private workerImplementationStore!: WorkerImplementationStore
  private workerConnectionRevisionSigner!: WorkerConnectionRevisionSigner
  private workerOperationAssertions!: WorkerOperationAssertions
  private workboardAdminAssertions!: WorkboardAdminAssertions
  private agentManager: AgentManager

  // Channel 管理器
  private channelManager: ChannelManager
  private workspaceService: WorkspaceService
  private workspaceFinalizationWeb?: ReturnType<typeof createWorkspaceFinalizationWeb>
  private workspaceRecoveryFinalizationWeb?: ReturnType<typeof createWorkspaceRecoveryFinalizationWeb>
  private workspaceInterruptedFinalizationWeb?: ReturnType<typeof createWorkspaceInterruptedFinalizationWeb>
  private workspaceWebAdmissions?: WorkspaceWebAdmissions
  private voiceAdmin: VoiceAdmin

  // 模块安装器
  private moduleInstaller: ModuleInstaller

  // Chat 管理器
  private chatManager: ChatManager | null = null

  // 媒体存储
  private mediaStore: MediaStore | null = null
  private mediaSweepTimer: NodeJS.Timeout | null = null

  // Channel 配置入口管理（onboarding_methods）
  private onboardingManager: OnboardingManager
  private slackOnboarding: SlackOnboardingSessions

  // MCP Server 管理器
  private mcpServerManager!: MCPServerManager
  private computerUseSetup?: ComputerUseSetup

  // Skill 管理器
  private skillManager!: SkillManager

  // 必要工具配置管理器
  private essentialToolsManager!: EssentialToolsManager

  // SubAgent 管理器
  private subAgentManager!: SubAgentManager

  // Browser 管理器（CDP 浏览器自动化）
  private browserManager!: BrowserManager

  // 调度引擎
  private scheduleEngine: ScheduleEngine
  private readonly systemExecutionTurns: boolean
  private systemChannelStore?: SystemChannelIntake
  private systemChannelDispatch?: SystemChannelDispatch
  private readonly systemChannelBindings = new Map<string, {origin: SystemChannelOrigin; account: SystemChannelAccount}>()
  private systemChannelFriendsVerified = true
  private systemTurns?: SystemExecutionTurn
  private systemScheduleStore?: SystemScheduleIntake
  private systemScheduleDispatch?: SystemScheduleDispatch
  private readonly systemScheduleLimit = 4096
  private readonly scheduleAdmissions = new Map<string, { current: Schedule; tail: Promise<void> }>()
  private admittingSchedules = 0
  private schedulesUnreadable = false

  // Memory v2 REST router
  private memoryV2Router!: ReturnType<typeof createMemoryV2RestRouter>

  // OpenClaw 导入：上传备份的暂存（带 TTL 清扫，见 staged-upload-store.ts）
  private openclawImportStore: StagedUploadStore | null = null
  private openclawImportSweepTimer: NodeJS.Timeout | null = null

  // 版本检查与升级服务
  private versionService!: VersionService
  private readonly selfManagementService: SelfManagementService

  // 模块 env 配置缓存
  private moduleEnvConfigCache: Map<string, Record<string, string>> = new Map()

  // 数据文件路径（在 constructor 里就初始化好，避免 SIGINT 早于 onStart 时 saveData 写到错误位置）
  private readonly friendsFilePath: string
  private readonly templatesFilePath: string
  private readonly pendingMessagesFilePath: string
  private readonly sessionConfigsFilePath: string
  private readonly friendPermissionConfigsFilePath: string
  private readonly schedulesFilePath: string
  private readonly tasksFilePath: string

  // waiting_human 超时扫描器
  private static readonly WAITING_HUMAN_TIMEOUT_MS = 24 * 60 * 60 * 1000  // 24h
  private static readonly WAITING_HUMAN_SCAN_INTERVAL_MS = 5 * 60 * 1000  // 5min
  private waitingHumanScanTimer?: NodeJS.Timeout

  // Task/Trace 状态对账（SSOT 重整 2026-06-09 兜底层）
  /** task 距上次更新 < 此阈值 = 跳过对账（防误判刚 spawn 的 task） */

  // 数据加载完成前 saveData 必须拒绝，否则会用空内存覆盖磁盘真实数据
  private dataLoaded = false

  // saveData 串行化锁：防止并发 saveData 在 atomicWriteFile 的 write(.tmp) + rename 上竞态
  // 典型场景：trigger_now 的 fire-and-forget saveData 与 admin.stop() 的 saveData 同时进行
  private saveDataLock: Promise<void> | null = null
  private readonly dailyReflectionTriggers = new Map<string, string>()
  private dailyReflectionCompletionLock?: Promise<unknown>

  // saveTasks 专项串行化锁：tasks 写盘频率比 saveData 高得多（每条 task mutation 都触发），
  // 必须跟 saveData 解耦——共用 saveDataLock 会让 task 写盘等其他 6 个文件依次写完，性能不可接受。
  // 解决问题：handleCreateTask / handleUpdateTaskStatus 等并发 upsertTask 时，多个 atomicWriteFile
  // 同时 writeFile(tasks.json.tmp) → rename(tmp→tasks.json) 在 rename 阶段抢同一个 tmp 文件，
  // 后到的拿 ENOENT 抛错 → schedule create_task 失败 → ScheduledTaskRunner 不触发 → task 卡 pending。
  private saveTasksLock: Promise<void> | null = null

  constructor(
    moduleConfig: ModuleConfig,
    adminConfig: Partial<AdminConfig> = {}
  ) {
    super(moduleConfig)
    this.adminConfig = { ...DEFAULT_ADMIN_CONFIG, ...adminConfig }
    this.systemExecutionTurns = process.env.CRABOT_SYSTEM_EXECUTION_TURNS === '1'
    delete process.env.CRABOT_SYSTEM_EXECUTION_TURNS
    this.workspaceService = new WorkspaceService({ dataRoot: path.resolve(this.adminConfig.data_dir, '..'),
      storageRoot: process.env.WORKER_WORKSPACES_DIR || undefined,
      execution: async () => WorkspaceExecutionInventorySchema.parse(await this.callAgentRpc('get_workspace_execution_admin', {})) })
    this.configMutationCoordinator = new CoreAgentConfigMutationCoordinator(this.adminConfig.data_dir, {
      readSemanticSnapshot: () => this.readCoreAgentSemanticSnapshot(),
      readBeforeGitRetirement: () => this.readCoreAgentSemanticSnapshot(true),
      // Initial/upgrade seeding may commit multiple serialized source changes before Admin has
      // registered. Deferring network publication must not block the next local startup mutation;
      // the latest revision is published explicitly after activation.
      publishInvalidation: async ({ config_revision, domains }) => {
        if (!this.configInvalidationPublicationEnabled) return
        await this.publishAdminEventDurable('admin.agent_config_invalidated', { config_revision, domains })
      },
      // publish 失败后 outbox 保留 committed/invalidation_pending；运行期必须有重试入口，
      // 否则 readCommittedEpoch/mutate 会被一个卡住的 outbox 永久锁死（只能重启 Admin 解）。
      onInvalidationPublishFailure: () => this.scheduleConfigDrainRetry(),
      // journal-bound skill mutation 运行期中止时，立即跑与启动期同形的 journal 恢复
      // （回滚物理文件、删 journal、清 receipt binding），否则所有配置写入会被
      // 'source journal cleanup is still active' 锁死到重启。
      abortSourceJournal: () => this.skillManager.recoverSourceJournal(this.configMutationCoordinator),
    })
    this.cutoverStore = new CoreAgentCutoverStore(this.adminConfig.data_dir)
    this.legacyArchiveStore = new LegacyAgentArchiveStore(this.adminConfig.data_dir)
    this.managementOnly = process.env.CRABOT_ADMIN_STARTUP_MODE === 'core-agent-cutover'
    this.cutoverBearer = process.env.CRABOT_ADMIN_CUTOVER_BEARER
    delete process.env.CRABOT_ADMIN_STARTUP_MODE
    delete process.env.CRABOT_ADMIN_CUTOVER_BEARER
    this.webServer = null

    // 数据文件路径：constructor 里就算好，生命周期内不可变
    this.friendsFilePath = path.join(this.adminConfig.data_dir, 'friends.json')
    this.templatesFilePath = path.join(this.adminConfig.data_dir, 'templates.json')
    this.pendingMessagesFilePath = path.join(this.adminConfig.data_dir, 'pending-messages.json')
    this.sessionConfigsFilePath = path.join(this.adminConfig.data_dir, 'session-configs.json')
    this.friendPermissionConfigsFilePath = path.join(this.adminConfig.data_dir, 'friend-permission-configs.json')
    this.schedulesFilePath = path.join(this.adminConfig.data_dir, 'schedules.json')
    this.tasksFilePath = path.join(this.adminConfig.data_dir, 'tasks.json')

    this.modelProviderManager = new ModelProviderManager(
      this.adminConfig.data_dir
    )
    this.agentManager = new AgentManager(this.adminConfig.data_dir)
    this.channelManager = new ChannelManager(this.adminConfig.data_dir, this.rpcClient)
    this.voiceGateway = new VoiceGateway({
      ...(process.env.CRABOT_RPC_TRANSPORT === 'ipc' ? { connect: async (id: string) => {
        if (this.channelManager.getInstance(id)?.implementation_id !== 'channel-voice') throw new Error('Unknown Voice instance')
        const module = (await this.rpcClient.resolve({ module_id: id }, this.config.moduleId)).find(item => item.module_id === id && item.module_type === 'channel')
        if (!module) throw new Error('Voice instance is unavailable')
        const description = await this.rpcClient.call(module.port, 'get_voice_transport', {}, this.config.moduleId)
        const root = process.env.CRABOT_HOME
        if (!root || !path.isAbsolute(root)) throw new Error('Managed installation root is required')
        const { connectVoiceTransport } = createRequire(__filename)(path.join(root, 'scripts/lib/voice-transport.cjs'))
        return connectVoiceTransport(path.join(this.adminConfig.data_dir, 'channels', id, 'voice', id), description)
      } } : {}),
      connection: id => {
        const instance = this.channelManager.getInstance(id)
        if (instance?.implementation_id !== 'channel-voice') return null
        return instance.voice_setup?.connection ? parseVoiceConnection(instance.voice_setup.connection) : null
      },
      resolve: async id => {
        if (this.channelManager.getInstance(id)?.implementation_id !== 'channel-voice') return undefined
        try { return (await this.rpcClient.resolve({ module_id: id }, this.config.moduleId)).find(module => module.module_id === id && module.module_type === 'channel') }
        catch { return undefined }
      },
    })
    this.voiceAdmin = new VoiceAdmin(this.adminConfig.data_dir, {
      isVoice: id => this.channelManager.getInstance(id)?.implementation_id === 'channel-voice',
      instance: id => this.channelManager.getInstance(id),
      createInstance: name => this.channelManager.createInstance({ implementation_id: 'channel-voice', name, auto_start: false }),
      resumeInstance: id => this.channelManager.resumeVoice(id),
      pauseInstance: id => this.channelManager.pauseVoice(id),
      saveSetup: (id, setup, autoStart) => this.channelManager.saveVoiceSetup(id, setup, autoStart),
      fingerprint: () => this.voiceFingerprint,
      terminalHosts: () => [...new Set(Object.values(os.networkInterfaces()).flatMap(addresses => (addresses ?? []).filter(a => !a.internal && a.family === 'IPv4' && !a.address.startsWith('169.254.')).map(a => `http://${a.address}:${this.adminConfig.web_port}`)))],
      closeGateway: id => this.voiceGateway.close(id),
      admissionReady: () => this.cutoverActivated,
      ownerReady: () => this.dataLoaded,
      friends: () => [...this.friends.values()],
      persistFriend: async friend => {
        if (!this.dataLoaded) throw new RpcError('SERVICE_UNAVAILABLE', '好友数据尚未加载')
        this.friends.set(friend.id, friend)
        for (const identity of friend.channel_identities) this.channelIdentityIndex.set(this.getChannelIdentityKey(identity), friend.id)
        await this.saveData()
      },
      verifyRuntime: async (id, bearer) => { await this.rpcClient.callModuleManagerSensitive('verify_voice_runtime', { expected_module_id: id }, this.config.moduleId, { authorizationBearer: bearer }) },
      verifyCore: async bearer => { await this.rpcClient.callModuleManagerSensitive('verify_core_agent_runtime', { expected_module_id: 'crabot-agent' }, this.config.moduleId, { authorizationBearer: bearer }) },
      verifyHuman: async bearer => {
        const payload = bearer ? await this.verifyHumanToken(bearer) : null
        if (!payload) throw new RpcError(this.isNonHumanToken(bearer) ? 'FORBIDDEN' : 'UNAUTHORIZED', 'Human Admin credential required')
        if (payload.sub !== 'admin' || payload.agent_cli) throw new RpcError('FORBIDDEN', 'Human Admin credential required')
      },
      resolveFriend: (channelId, platformUserId) => this.resolveFriendByChannelIdentity(channelId, platformUserId) ?? undefined,
      checkGroup: async (channelId, sessionId) => {
        const session = await this.resolveChannelSession(channelId, sessionId, this.getMasterPlatformUserIdsForChannel(channelId))
        return session.id === sessionId && session.channel_id === channelId && session.type === 'group' && sessionHasMasterParticipant(session, this.friends.values())
      },
      channelAction: async (id, command, bearer, ownerActivation) => {
        const modules = await this.rpcClient.resolve({ module_id: id }, this.config.moduleId)
        if (!modules[0]) throw new RpcError('SERVICE_UNAVAILABLE', 'Voice Channel is not running')
        return this.rpcClient.callSensitive(modules[0].port, 'voice_admin_action', { channel_id: id, command, ...(ownerActivation ? { owner_activation: ownerActivation } : {}) }, this.config.moduleId, { authorizationBearer: bearer })
      },
      publish: async payload => { await this.rpcClient.publishEvent({ id: generateId(), type: 'channel.voice_turn_authorized', source: this.config.moduleId, payload, timestamp: generateTimestamp() }, this.config.moduleId) },
      publishManagement: async payload => { await this.rpcClient.publishEvent({ id: generateId(), type: 'channel.voice_management_ready', source: this.config.moduleId, payload, timestamp: generateTimestamp() }, this.config.moduleId) },
      configurationChanged: async () => {
        for (const instance of this.channelManager.listInstances().items.filter(i => i.implementation_id === 'channel-voice')) {
          this.voiceAdmin.turns.disconnect(instance.id)
          try {
            const modules = await this.rpcClient.resolve({ module_id: instance.id }, this.config.moduleId)
            if (modules[0]) await this.rpcClient.call(modules[0].port, 'update_config', { config: this.voiceAdmin.audio.getConfig(instance.id) }, this.config.moduleId)
          } catch { console.warn(`[Admin] Voice config changed; ${instance.id} must reconnect before admitting a new turn`) }
        }
      },
      testAudio: async (id, capability) => {
        const connection = this.voiceAdmin.audio.resolve(this.voiceAdmin.audio.getConfig(id)[capability], capability)
        if (!connection) throw new RpcError('INVALID_PARAMS', `请先配置 ${capability.toUpperCase()} 服务`)
        return testAudioService(connection, capability)
      },
      enrollmentModelId: VOICE_MODEL_VERSIONS.embedding,
    })
    this.moduleInstaller = new ModuleInstaller(this.adminConfig.data_dir)
    this.mcpServerManager = new MCPServerManager(this.adminConfig.data_dir)
    this.skillManager = new SkillManager(this.adminConfig.data_dir)
    this.essentialToolsManager = new EssentialToolsManager(this.adminConfig.data_dir)
    this.subAgentManager = new SubAgentManager(this.adminConfig.data_dir, getBuiltinSubAgents)
    this.workerImplementationStore = new WorkerImplementationStore(this.adminConfig.data_dir)
    this.workerConnectionRevisionSigner = new WorkerConnectionRevisionSigner(this.adminConfig.data_dir)

    this.browserManager = new BrowserManager(
      this.adminConfig.data_dir,
      parseInt(process.env.CRABOT_PORT_OFFSET || '0', 10)
    )
    this.scheduleEngine = new ScheduleEngine({
      includeScheduledFor: this.systemExecutionTurns,
      onTrigger: (schedule, scheduledFor) => scheduledFor === undefined
        ? this.handleScheduleTrigger(schedule)
        : this.admitSystemSchedule(schedule, scheduledFor),
    })

    this.onboardingManager = new OnboardingManager()
    this.slackOnboarding = new SlackOnboardingSessions(this.adminConfig.data_dir, (channelId, identity) => this.ensureVerifiedOnboardingMaster(channelId, identity))

    this.versionService = new VersionService({
      crabotHome: CRABOT_HOME,
      dataDir: this.adminConfig.data_dir,
      proxyUrlProvider: () => proxyManager.getProxyUrl(),
    })
    this.selfManagementService = new SelfManagementService(this.adminConfig.data_dir, () => this.jwtSecret)

    this.memoryV2Router = createMemoryV2RestRouter({
      rpcClient: this.rpcClient,
      moduleId: this.config.moduleId,
      getMemoryPort: (mid) => this.getMemoryPort(mid),
    })

    this.agentManager.setSemanticSnapshotProvider(() => this.readCoreAgentSemanticSnapshot())
    this.modelProviderManager.setSemanticSnapshotProvider(() => this.readCoreAgentSemanticSnapshot())
    this.agentManager.setMutationRunner(async (domains, preview, apply) => {
      await this.configMutationCoordinator.mutateComputed(domains, preview, apply)
    })
    this.modelProviderManager.setMutationRunner(async (domains, preview, apply, allowRuntimeNoop) => {
      await this.configMutationCoordinator.mutateComputed(domains, preview, apply, allowRuntimeNoop)
    })
    this.mcpServerManager.setSemanticSnapshotProvider(() => this.readCoreAgentSemanticSnapshot())
    this.subAgentManager.setSemanticSnapshotProvider(() => this.readCoreAgentSemanticSnapshot())
    this.skillManager.setSemanticSnapshotProvider(() => this.readCoreAgentSemanticSnapshot())
    this.mcpServerManager.setMutationRunner(async (domains, preview, apply, allowRuntimeNoop) => {
      await this.configMutationCoordinator.mutateComputed(domains, preview, apply, allowRuntimeNoop)
    })
    this.subAgentManager.setMutationRunner(async (domains, preview, apply, allowRuntimeNoop) => {
      await this.configMutationCoordinator.mutateComputed(domains, preview, apply, allowRuntimeNoop)
    })
    this.skillManager.setMutationRunner(async (domains, preview, apply, allowRuntimeNoop, options) => {
      await this.configMutationCoordinator.mutateComputed(domains, preview, apply, allowRuntimeNoop, options)
    })
    this.workerImplementationStore.setSemanticSnapshotComputer((candidate) => {
      const snapshot = this.readCoreAgentSemanticSnapshot() as Record<string, unknown>
      return { ...snapshot, worker_implementations: candidate }
    })
    this.workerImplementationStore.setMutationRunner(async (domains, preview, apply) => {
      await this.configMutationCoordinator.mutateComputed(domains, preview, apply)
    })
    // AgentManager still emits its legacy local callback for non-core compatibility; core runtime
    // invalidation is committed by the coordinator above, never by pushConfig.
    this.agentManager.setOnConfigChanged(() => undefined)
    this.modelProviderManager.setAgentConfigRefsProvider(
      (providerId) => this.agentManager.getReferencesForProvider(providerId)
    )

    // 注册 Admin 协议方法
    this.registerMethod('list_friends', this.handleListFriends.bind(this))
    this.registerMethod('get_friend', this.handleGetFriend.bind(this))
    this.registerMethod('find_master_friend', async () => {
      const friend = this.findMasterFriend()
      return { friend: friend ?? null }
    })
    this.registerMethod('create_friend', async (params: CreateFriendParams) => {
      const result = this.handleCreateFriend(params)
      await this.saveData()
      return result
    })
    this.registerMethod('update_friend', this.handleUpdateFriend.bind(this))
    this.registerMethod('delete_friend', this.handleDeleteFriend.bind(this))
    this.registerMethod('link_channel_identity', this.handleLinkChannelIdentity.bind(this))
    this.registerMethod('unlink_channel_identity', this.handleUnlinkChannelIdentity.bind(this))
    this.registerMethod('resolve_friend', this.handleResolveFriend.bind(this))
    this.registerMethod('list_pending_messages', this.handleListPendingMessages.bind(this))
    this.registerMethod('approve_pending_message', this.handleApprovePendingMessage.bind(this))
    this.registerMethod('reject_pending_message', this.handleRejectPendingMessage.bind(this))
    this.registerMethod('upsert_pending_message', this.handleUpsertPendingMessage.bind(this))

    // Task 管理
    this.registerMethod('create_task', this.handleCreateTask.bind(this))
    this.registerMethod('get_task', this.handleGetTask.bind(this))
    this.registerMethod('list_tasks', this.handleListTasks.bind(this))
    // spec 2026-06-09-task-trace-tool-unification.md §4.3 + §4.4
    this.registerMethod('update_task_status', this.handleUpdateTaskStatus.bind(this))
    this.registerMethod('consume_daily_reflection_trigger', this.handleConsumeDailyReflectionTrigger.bind(this))
    this.registerMethod('complete_daily_reflection', this.handleCompleteDailyReflection.bind(this))
    this.registerMethod('update_task_outcome', this.handleUpdateTaskOutcome.bind(this))
    this.registerMethod('assign_worker', this.handleAssignWorker.bind(this))
    this.registerMethod('update_plan', this.handleUpdatePlan.bind(this))
    this.registerMethod('append_message', this.handleAppendMessage.bind(this))
    this.registerMethod('get_task_messages', this.handleGetTaskMessages.bind(this))
    this.registerMethod('get_task_stats', this.handleGetTaskStats.bind(this))
    this.registerMethod('delete_task', this.handleDeleteTask.bind(this))

    this.registerMethod('verify_workspace_relocation_recovery_request', this.handleVerifyWorkspaceRelocationRecoveryRequest.bind(this))
    this.registerMethod('verify_workspace_relocation_start', this.handleVerifyWorkspaceRelocationStart.bind(this))
    this.registerMethod('verify_workspace_relocation_job_query', this.handleVerifyWorkspaceRelocationJobQuery.bind(this))
    this.registerMethod('verify_managed_codex_human', this.handleVerifyManagedCodexHuman.bind(this))
    this.registerMethod('verify_user_sandbox_human', this.handleVerifyUserSandboxHuman.bind(this))
    this.registerMethod('verify_workspace_relocation_request', this.handleVerifyWorkspaceRelocationRequest.bind(this))
    this.registerMethod('quiesce_workspace_relocation_web', this.handleQuiesceWorkspaceRelocationWeb.bind(this))
    this.registerMethod('prepare_workspace_relocation_completion', (params, context) => this.workspaceFinalizationAccess().prepare(params, context?.authorizationBearer))
    this.registerMethod('prepare_workspace_relocation_recovery_completion', (params, context) => this.workspaceRecoveryFinalizationAccess().prepare(params, context?.authorizationBearer))
    this.registerMethod('resume_workspace_relocation_recovery_web', (params, context) => this.workspaceRecoveryFinalizationAccess().resume(params, context?.authorizationBearer))
    this.registerMethod('prepare_workspace_interrupted_recovery_web', (params, context) => this.workspaceInterruptedFinalizationAccess().prepare(params, context?.authorizationBearer))
    this.registerMethod('resume_workspace_interrupted_recovery_web', (params, context) => this.workspaceInterruptedFinalizationAccess().resume(params, context?.authorizationBearer))
    this.registerMethod('resume_workspace_relocation_web', (params, context) => this.workspaceFinalizationAccess().resume(params, context?.authorizationBearer))

    // Schedule 管理
    this.registerMethod('create_schedule', this.handleCreateSchedule.bind(this))
    this.registerMethod('get_schedule', this.handleGetSchedule.bind(this))
    this.registerMethod('list_schedules', this.handleListSchedules.bind(this))
    this.registerMethod('update_schedule', this.handleUpdateSchedule.bind(this))
    this.registerMethod('delete_schedule', this.handleDeleteSchedule.bind(this))
    this.registerMethod('trigger_now', this.handleTriggerNow.bind(this))

    // Model Provider 管理

    // Agent 实现管理
    this.registerMethod('list_agent_implementations', this.handleListAgentImplementations.bind(this))
    this.registerMethod('get_agent_implementation', this.handleGetAgentImplementation.bind(this))

    // Agent 实例管理
    this.registerMethod('list_agent_instances', this.handleListAgentInstances.bind(this))
    this.registerMethod('get_agent_instance', this.handleGetAgentInstance.bind(this))

    // Agent 配置管理
    this.registerMethod('get_agent_config', this.handleGetAgentConfig.bind(this))
    this.registerMethod('resolve_worker_connection', this.handleResolveWorkerConnection.bind(this))
    this.registerMethod('verify_memory_access', this.handleVerifyMemoryAccess.bind(this))
    this.registerMethod('issue_agent_cli_credential', this.handleIssueAgentCliCredential.bind(this))
    this.registerMethod('consume_workboard_admin_assertion', this.handleConsumeWorkboardAdminAssertion.bind(this))
    this.registerMethod('consume_worker_operation_assertion', this.handleConsumeWorkerOperationAssertion.bind(this))
    this.registerMethod('update_agent_config', this.handleUpdateAgentConfig.bind(this))

    // Memory 配置管理（供 Memory 模块启动时 pull 初始配置）
    this.registerMethod('get_memory_config', this.handleGetMemoryConfig.bind(this))

    // Channel 实现管理
    this.registerMethod('list_channel_implementations', this.handleListChannelImplementations.bind(this))
    this.registerMethod('get_channel_implementation', this.handleGetChannelImplementation.bind(this))

    // Channel 实例管理
    this.registerMethod('list_channel_instances', this.handleListChannelInstances.bind(this))
    this.registerMethod('get_channel_instance', this.handleGetChannelInstance.bind(this))
    this.registerMethod('create_channel_instance', this.handleCreateChannelInstance.bind(this))
    this.registerMethod('update_channel_instance', this.handleUpdateChannelInstance.bind(this))
    this.registerMethod('delete_channel_instance', this.handleDeleteChannelInstance.bind(this))

    // Channel 配置管理
    this.registerMethod('get_channel_config', this.handleGetChannelConfig.bind(this))
    this.registerMethod('get_voice_config', (params: GetVoiceConfigParams, context?: RpcHandlerContext) => this.voiceAdmin.getConfig(params, context?.authorizationBearer))
    this.registerMethod('submit_voice_turn', (params: unknown, context?: RpcHandlerContext) => this.voiceAdmin.submit(params, context?.authorizationBearer))
    this.registerMethod('get_voice_turn_status', (params: unknown, context?: RpcHandlerContext) => this.voiceAdmin.status(params, context?.authorizationBearer))
    this.registerMethod('get_authorized_voice_turn', (params: unknown, context?: RpcHandlerContext) => this.voiceAdmin.authorized(params, context?.authorizationBearer))
    this.registerMethod('confirm_voice_turn', (params: unknown, context?: RpcHandlerContext) => this.voiceAdmin.confirm(params, context?.authorizationBearer))
    this.registerMethod('sync_voice_terminal', (params: unknown, context?: RpcHandlerContext) => this.voiceAdmin.sync(params, context?.authorizationBearer))
    this.registerMethod('manage_voice_contacts', (params: unknown, context?: RpcHandlerContext) => this.voiceAdmin.manageContacts(params, context?.authorizationBearer))
    this.registerMethod('get_voice_management_result', (params: unknown, context?: RpcHandlerContext) => this.voiceAdmin.managementResult(params, context?.authorizationBearer))
    this.registerMethod('voice_agent_action', (params: unknown, context?: RpcHandlerContext) => this.voiceAdmin.agent.action(params, context?.authorizationBearer))
    this.registerMethod('get_pending_voice_agent_operations', async (params: unknown, context?: RpcHandlerContext) => {
      await this.voiceAdmin.verifyAgentRuntime(context?.authorizationBearer)
      if (!params || typeof params !== 'object' || Array.isArray(params) || Object.keys(params).length) throw new RpcError('INVALID_PARAMS', 'Expected empty parameters')
      return { operations: this.voiceAdmin.turns.agentPending() }
    })
    this.registerMethod('verify_voice_admin', (params: { channel_id: string }, context?: RpcHandlerContext) => this.voiceAdmin.verifyHuman(params, context?.authorizationBearer))
    this.registerMethod('verify_voice_agent', (params: { channel_id: string }, context?: RpcHandlerContext) => this.voiceAdmin.verifyAgent(params, context?.authorizationBearer))

    this.registerMethod('update_channel_config', this.handleUpdateChannelConfig.bind(this))

    // 模块安装管理

    // 模块配置管理
    this.registerMethod('get_module_config', this.handleGetModuleConfig.bind(this))
    this.registerMethod('set_module_config', this.handleSetModuleConfig.bind(this))

    // 模块生命周期控制
    this.registerMethod('start_module', this.handleStartModuleAdmin.bind(this))
    this.registerMethod('stop_module', this.handleStopModuleAdmin.bind(this))
    this.registerMethod('restart_module', this.handleRestartModuleAdmin.bind(this))

    // Permission Template 管理
    this.registerMethod('list_permission_templates', this.handleListPermissionTemplates.bind(this))
    this.registerMethod('get_permission_template', this.handleGetPermissionTemplate.bind(this))
    this.registerMethod('create_permission_template', this.handleCreatePermissionTemplate.bind(this))
    this.registerMethod('update_permission_template', this.handleUpdatePermissionTemplate.bind(this))
    this.registerMethod('delete_permission_template', this.handleDeletePermissionTemplate.bind(this))

    // Session 配置管理
    this.registerMethod('get_friend_permissions', async (params: { friend_id: FriendId }) =>
      await this.handleGetFriendPermission(params.friend_id)
    )
    this.registerMethod('resolve_principal_permissions', this.resolvePrincipalPermissions.bind(this))
    this.registerMethod('resolve_request_permission_sources', this.handleResolveRequestPermissionSources.bind(this))
    this.registerMethod('resolve_request_permission_source', this.handleResolveRequestPermissionSource.bind(this))
    this.registerMethod('get_group_session_config', this.handleGetGroupSessionConfig.bind(this))
    this.registerMethod('update_group_session_config', this.handleUpdateGroupSessionConfig.bind(this))
    this.registerMethod('delete_group_session_config', this.handleDeleteGroupSessionConfig.bind(this))
    this.registerMethod('get_session_config', this.handleGetSessionConfig.bind(this))
    this.registerMethod('update_session_config', this.handleUpdateSessionConfig.bind(this))
    this.registerMethod('delete_session_config', this.handleDeleteSessionConfig.bind(this))

    // Chat 管理
    this.registerMethod('consume_admin_chat_assertion', this.handleConsumeAdminChatAssertion.bind(this))
    this.registerMethod('request_admin_chat_reactivation', this.handleRequestAdminChatReactivation.bind(this))
    this.registerMethod('chat_callback', this.handleChatCallback.bind(this))
    this.registerMethod('accept_system_channel_intake', this.acceptSystemChannelIntake.bind(this))
    this.registerMethod('get_chat_history', this.handleGetChatHistory.bind(this))
    // admin-web 伪 channel：worker send_message 出站收口（spec 2026-06-10-master-chat-redesign §4）
    this.registerMethod('send_message', this.handleChatSendMessage.bind(this))
    // chat_acknowledge（protocol-admin §3.20.2）：Agent 人类输入 commit 后打「已接收」标记
    this.registerMethod('chat_acknowledge', this.handleChatAcknowledge.bind(this))

    // TaskGoal 管理（spec: 2026-05-23-goal-mode-design.md §3）
    this.registerMethod('set_task_goal', this.handleSetTaskGoal.bind(this))
    this.registerMethod('append_task_goal_audit_entry', this.handleAppendTaskGoalAuditEntry.bind(this))
    this.registerMethod('increment_task_goal_tokens', this.handleIncrementTaskGoalTokens.bind(this))
    this.registerMethod('complete_task_goal', this.handleCompleteTaskGoal.bind(this))
    this.registerMethod('clear_task_goal', this.handleClearTaskGoal.bind(this))

    // 自我认知与自我管理服务契约（2026-12-03）
    this.registerMethod('get_system_health', this.handleGetSystemHealth.bind(this))
    this.registerMethod('inspect_mcp_servers', this.handleInspectMcpServers.bind(this))
    this.registerMethod('inspect_skills', this.handleInspectSkills.bind(this))
    this.registerMethod('inspect_domain_summary', this.handleInspectDomainSummary.bind(this))
    this.registerMethod('create_mcp_server', this.handleCreateMcpServerSelfMgmt.bind(this))
    this.registerMethod('update_mcp_server', this.handleUpdateMcpServerSelfMgmt.bind(this))
    this.registerMethod('delete_mcp_server', this.handleDeleteMcpServerSelfMgmt.bind(this))
    this.registerMethod('restart_mcp_server', this.handleRestartMcpServerSelfMgmt.bind(this))
    this.registerMethod('create_skill', this.handleCreateSkillSelfMgmt.bind(this))
    this.registerMethod('update_skill', this.handleUpdateSkillSelfMgmt.bind(this))
    this.registerMethod('restore_skill', this.handleRestoreSkillSelfMgmt.bind(this))
    this.registerMethod('delete_skill', this.handleDeleteSkillSelfMgmt.bind(this))
    this.registerMethod('list_undo_entries', this.handleListUndoEntries.bind(this))
    this.registerMethod('execute_undo', this.handleExecuteUndoSelfMgmt.bind(this))
  }

  // ============================================================================
  // 生命周期
  // ============================================================================

  protected override async onStart(): Promise<void> {
    // 从环境变量读取配置
    this.jwtSecret = process.env[this.adminConfig.jwt_secret_env] ?? ''
    // 密码不再缓存：每次 login 实时读 credentials.json

    if (!this.jwtSecret) {
      // 如果没有配置 JWT secret，生成一个随机的
      this.jwtSecret = crypto.randomBytes(32).toString('hex')
      console.warn('[Admin] Warning: No JWT secret configured, using random value')
    }
    // worker operation assertion 签名密钥复用 jwtSecret（与 admin-chat assertion 同纪律）。
    this.workerOperationAssertions = new WorkerOperationAssertions(this.adminConfig.data_dir, this.jwtSecret)
    this.workboardAdminAssertions = new WorkboardAdminAssertions(this.adminConfig.data_dir, this.jwtSecret)

    // 确保数据目录存在
    await fs.mkdir(this.adminConfig.data_dir, { recursive: true })
    this.workspaceStartupSuspended = workspaceMaintenancePending(path.resolve(this.adminConfig.data_dir, '..'))
    if (this.workspaceStartupSuspended) await this.workspaceService.pauseScanning()
    else {
      try { await this.workspaceService.initialize() }
      catch { console.warn('[Admin] Workspace catalog unavailable; management remains online and original records are retained') }
    }
    await this.voiceAdmin.load()
    this.voiceAdmin.start()
    // Source managers must load before coordinator recovery so its semantic HMAC observes
    // persisted data rather than empty in-memory maps.

    // 生成 internal-token 供 CLI 和 Agent 使用
    const internalTokenPayload: JwtPayload = {
      sub: 'internal',
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 365 * 24 * 3600, // 1年有效期（每次启动重新生成）
    }
    const internalToken = signJwt(internalTokenPayload, this.jwtSecret)
    const tokenPath = path.join(this.adminConfig.data_dir, 'internal-token')
    await fs.writeFile(tokenPath, internalToken, { mode: 0o600 })
    console.log(`[Admin] Internal token written to ${tokenPath}`)

    // 加载数据（filePath 已在 constructor 初始化）
    await this.loadData()
    this.dataLoaded = true
    await this.saveTasks()

    // Agent v3 owns worker recovery. Legacy Admin tasks were finalized during loadData;
    // Admin must not poll for Agent readiness to revive a second task truth source.

    // 初始化系统权限模板
    await this.initSystemTemplates()

    // 加载模块 env 配置缓存
    await this.loadModuleEnvConfigCache()

    // Load all core config source managers without writes before coordinator recovery.
    await this.modelProviderManager.initialize()
    await this.agentManager.initialize()
    await initVendorRegistry(this.adminConfig.data_dir)

    // 加载并应用存储的代理配置
    const proxyConfig = this.modelProviderManager.getProxyConfig()
    proxyManager.updateConfig(proxyConfig)
    console.log(`[Admin] Proxy config loaded: mode=${proxyConfig.mode}`)

    // Load every source used by the semantic snapshot without writes before coordinator recovery.
    await this.mcpServerManager.initializeLoadOnly()
    await this.subAgentManager.initializeLoadOnly()
    await this.skillManager.initializeLoadOnly()
    await this.essentialToolsManager.initialize()
    // worker_implementations 同属 semantic snapshot 分量：recovery 前必须已 load
    //（新部署在此原子落 revision 1 安全初始配置）。
    await this.workerImplementationStore.load()

    // Recover durable revision/outbox against fully loaded source state before any mutation.
    // Verify any Skill source journal binding before coordinator initialization/recovery trusts source projection.
    await this.skillManager.verifySourceJournalBinding(this.configMutationCoordinator)
    await this.configMutationCoordinator.initialize()
    await this.skillManager.recoverSourceJournal(this.configMutationCoordinator)
    if (!this.managementOnly) {
      // Normal mode is already eligible to publish; clear a committed startup outbox before
      // builtin seeding attempts another mutation. Management-only deliberately retains it
      // until the post-cutover activation phase.
      this.configInvalidationPublicationEnabled = true
      await this.configMutationCoordinator.drainPendingInvalidation()
      // Builtin seeding mutations have no live Agent consumer: the core Agent pulls the
      // latest revision through its own authenticated startup pull. Keep publication closed
      // until activation below so startup seeding never depends on MM event fan-out.
      this.configInvalidationPublicationEnabled = false
    }
    // A durable invalidation is replayed only after Admin has registered with MM. Startup source
    // mutations below remain blocked by an active outbox, so no pending event can be overwritten.
    await this.agentManager.initializeCoreDefaultsAndMigrations()

    // 初始化 Channel 管理器
    await this.channelManager.initialize()

    // management-only must not re-register/start Channel children before cutover opens.
    if (!this.managementOnly) await this.channelManager.reRegisterInstances()

    // 加载 onboarding handler（从 builtin 模块的 yaml 读取 onboarding_methods）
    this.onboardingManager.loadFromImplementations(await this.channelManager.onboardingImplementations())

    // 初始化模块安装器
    await this.moduleInstaller.initialize()

    // 初始化 MCP Server 管理器

    // 注册内置 MCP Server（幂等，仅首次启动时写入）
    const mcpToolsPath = process.env.CRABOT_MCP_TOOLS_PATH
      || path.resolve(this.adminConfig.data_dir, '../../crabot-mcp-tools')
    await this.mcpServerManager.registerBuiltins(mcpToolsPath)

    // Skill runtime configuration uses the same durable source/revision transaction.
    await this.skillManager.initializeMigrations()

    // 注册内置 Skill（幂等，仅首次启动时写入）
    const builtinSkillsPath = path.join(__dirname, '..', 'builtins', 'skills')
    const registeredBuiltins = await this.skillManager.registerBuiltins(builtinSkillsPath)
    console.log(`[Admin] Registered ${registeredBuiltins} builtin skills from ${builtinSkillsPath}`)

    // Seed builtin skills（幂等）
    await this.skillManager.seedBuiltinSkills(getBuiltinSkills())
    console.log(`[Admin] Seeded ${getBuiltinSkills().length} builtin skills`)

    // 扫描工作区 skill（来自 WORKSPACE_DIR/.agents/skills/）
    this.workspaceStartupSkillsPending = this.workspaceStartupSuspended
    const scannedCount = this.workspaceStartupSkillsPending ? 0 : await this.skillManager.scanWorkspaceSkills(this.workspaceDir)
    if (scannedCount > 0) {
      console.log(`[SkillManager] 扫描发现 ${scannedCount} 个新 skill（来自 ${this.workspaceDir}/.agents/skills/）`)
    }

    // 初始化 SubAgent 管理器

    // Prune 已下线的 builtin subagents，再 seed 当前版本（幂等）
    const builtinSubAgents = getBuiltinSubAgents()
    await this.subAgentManager.pruneObsoleteBuiltins(
      builtinSubAgents.map((s) => s.id)
    )
    await this.subAgentManager.seedBuiltin(builtinSubAgents)
    console.log(`[Admin] Seeded ${builtinSubAgents.length} builtin subagents`)

    // 初始化 Browser 管理器
    await this.browserManager.loadConfig()

    // 初始化媒体存储（在 chatManager 之前，Task 6 会把 mediaStore 注入 chatManager）
    this.mediaStore = new MediaStore(this.adminConfig.data_dir)
    await this.mediaStore.init()
    // 启动时补扫一次，覆盖停机期间超期的文件
    this.mediaStore.sweepExpired().catch(() => {})
    this.mediaSweepTimer = setInterval(() => {
      this.mediaStore?.sweepExpired().catch(() => {})
    }, 24 * 60 * 60 * 1000)
    this.mediaSweepTimer.unref?.()

    // OpenClaw 导入暂存：init 清掉重启遗留的孤儿；定时器清扫取消/放弃的暂存
    this.openclawImportStore = new StagedUploadStore(this.adminConfig.data_dir)
    await this.openclawImportStore.init()
    this.openclawImportSweepTimer = setInterval(() => {
      this.openclawImportStore?.sweepExpired().catch(() => {})
    }, 5 * 60 * 1000)
    this.openclawImportSweepTimer.unref?.()

    // 初始化 Chat 管理器（mediaStore 已在上方初始化，作为第 6 参注入）
    this.chatManager = new ChatManager(
      this.adminConfig.data_dir,
      this.rpcClient,
      () => this.ensureAgentPort(),
      this.jwtSecret,
      token => this.verifyHumanToken(token),
      this.mediaStore!,
      async () => {
        const result = await this.rpcClient.callModuleManagerSensitive<VerifyAdminChatExecutionReadyParams, VerifyAdminChatExecutionReadyResult>(
          'verify_admin_chat_execution_ready', {}, this.config.moduleId, { timeoutMs: 4000 },
        )
        if (!result || Object.keys(result).join(',') !== 'ready' || result.ready !== true) {
          throw new RpcError('SERVICE_UNAVAILABLE', 'Admin Chat execution readiness could not be verified')
        }
      },
      this.systemExecutionTurns,
      grant => this.currentSystemChatLogin(grant),
    )
    this.chatManager.setOnChatSessionReady(() => {
      void (async () => {
        const port = await this.ensureAgentPort()
        if (!port) throw new Error('Agent not available')
        await this.rpcClient.callSensitive(port, 'reactivate_admin_chat', {}, this.config.moduleId)
      })().catch((error) => {
        console.warn('[Admin] reactivate_admin_chat push failed:', error instanceof Error ? error.message : error)
      })
    })
    await this.chatManager.loadData()
    // P6-A §11.12：开放 chat ingress（接受新 inbound/outbound delivery）前先 reconcile
    // 两类 journal——pending_dispatch 的入站 outbox 重放、prepared/committing 的 delivery
    // journal 按确定性 complete/rollback。
    await this.chatManager.reconcileInboundDispatches()
    await this.chatManager.reconcileDeliveries()

    // Agent 端口由 module_started 事件驱动写入（见 onEvent），
    // 若 Admin 单独重启错过事件，由 ensureAgentPort() 惰性兜底。

    if (!this.managementOnly) {
      await this.ensureBuiltinSchedules()
      // §3.19.12 step 4：bootstrap 的 CAS 提交要发布 invalidation（Agent 收到 hint 才会
      // pull 新 revision，commit 的 revision 核对才过得去）——所以 publication 必须先开，
      // 但 ingress（cutoverActivated）仍在 bootstrap 完成后才开。
      this.configInvalidationPublicationEnabled = true
      // 存量实例（cutover 早已完成）升级 P6-B 时在此补跑 bootstrap；
      // fresh deploy/已完成/user_superseded 都幂等快进。失败不阻断启动（下次重试）。
      try {
        await this.runWorkerImplementationBootstrap()
      } catch (error) {
        console.error('[Admin] worker implementation bootstrap failed (will retry on next start):',
          error instanceof Error ? error.message : String(error))
      }
      this.cutoverActivated = true
      this.startSchedules()
    }

    // 启动 Web 服务器
    await this.startWebServer()
    try {
      this.desktopSessions = new DesktopSessions({
        root: path.resolve(__dirname, '../..'), dataRoot: getDataRootDir(),
        adminUrl: `http://127.0.0.1:${this.adminConfig.web_port}`,
        issue: async (desktop, exp) => {
          const cred = await readCredentials(this.adminConfig.data_dir)
          return signJwt({ sub: 'admin', iat: Math.floor(Date.now() / 1000), exp, e: cred?.token_epoch ?? 0, desktop }, this.jwtSecret)
        },
      })
      await this.desktopSessions.start()
    } catch (error) {
      await this.desktopSessions?.close().catch(() => {})
      const err = error as { code?: unknown; name?: unknown; message?: unknown }
      const detail = typeof err?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(err.code)
        ? err.code
        : typeof err?.message === 'string' && /^DESKTOP_[A-Z_]{1,64}$/.test(err.message)
          ? err.message
          : typeof err?.name === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(err.name)
            ? err.name
            : 'UNKNOWN'
      console.warn(`[DesktopAuth] DESKTOP_UNAVAILABLE (${detail}); browser and management services remain available`)
    }

    console.log(`[Admin] Web server started on port ${this.adminConfig.web_port}`)

    void this.versionService.check().catch((err) => {
      console.warn('[Admin] 首次版本检查失败:', err instanceof Error ? err.message : err)
    })

    // waiting_human legacy scan is local-only and may run in management-only mode.
    this.waitingHumanScanTimer = setInterval(
      () => { this.runWaitingHumanTimeoutScan().catch((err) => console.error('[Admin] waiting_human scan error:', err)) },
      AdminModule.WAITING_HUMAN_SCAN_INTERVAL_MS,
    )
  }

  protected override async onStop(): Promise<void> {
    this.stopCoreAgentCutoverRetry()
    if (this.systemExecutionTurns) {
      this.scheduleEngine.stop()
      await this.stopSystemSchedules()
    }
    const onboardingStop = this.onboardingManager.shutdown()
    void onboardingStop.catch(() => {})
    await this.workspaceService.close()
    try { await this.desktopSessions?.close() }
    catch { console.warn('[DesktopAuth] Listener stopped; discovery cleanup incomplete, record retained') }
    this.voiceAdmin.stop()
    await this.computerUseSetup?.close()
    if (this.configDrainRetryTimer) {
      clearTimeout(this.configDrainRetryTimer)
      this.configDrainRetryTimer = undefined
    }
    // 停止媒体存储每日清扫定时器
    if (this.mediaSweepTimer) clearInterval(this.mediaSweepTimer)
    if (this.openclawImportSweepTimer) clearInterval(this.openclawImportSweepTimer)

    // 停止 waiting_human 超时扫描器
    if (this.waitingHumanScanTimer) clearInterval(this.waitingHumanScanTimer)

    if (!this.systemExecutionTurns) this.scheduleEngine.stop()

    // 保存数据
    await this.saveData()

    // 停止 Browser 管理器
    await this.browserManager.stop()

    // 关闭 Chat 管理器
    if (this.chatManager) {
      this.chatManager.close()
    }

    // 停止 Web 服务器
    this.managedDesktopWeb?.close()
    this.voiceGateway.close()
    this.closeWebTransport?.()
    if (this.webServer) {
      await new Promise<void>((resolve) => {
        this.webServer!.close(() => resolve())
      })
    }
    await onboardingStop
  }

  protected override async getHealthStatus(): Promise<'healthy' | 'degraded' | 'unhealthy'> {
    if (this.cutoverActivated) return 'healthy'
    // cutover 等待/恢复一律不报 unhealthy：MM 对 unhealthy 会连续探活失败后强杀进程树并
    // 限流 auto_restart（5 分钟 3 次即永久放弃）。marker 冲突 / stop 失败这类快失败模式下，
    // admin-web 会在几分钟内永久下线——而这正是最需要人从 Admin Web 介入恢复的场景。
    // 恢复状态的区分留在 getHealthDetails（cutover_ready / recovery_reason）与
    // module.health_changed 事件里，不落 MM 的自动重启判据。
    return 'degraded'
  }

  protected override async getHealthDetails(): Promise<Record<string, unknown>> {
    const health: Record<string, unknown> = {
      web_server_running: this.webServer !== null,
      desktop_session_ready: this.desktopSessions?.ready === true,
      cutover_ready: this.cutoverActivated,
      ...(this.cutoverActivated ? {} : { recovery_reason: this.cutoverRecoveryReason ?? 'waiting for authenticated core Agent startup/configuration' }),
      friends_count: this.friends.size,
      pending_messages_count: this.pendingMessages.size,
      providers_count: this.modelProviderManager.listProviders().length,
    }

    return health
  }

  protected override async onEvent(event: Event): Promise<void> {
    // Core Agent config is pull-only: startup uses authenticated get_agent_config and runtime
    // changes publish a nonsecret revision invalidation. Memory retains its existing push path.
    switch (event.type) {
      case 'module_manager.module_started': {
        const { module_id, module_type, port } = event.payload as { module_id: string; module_type: string; port: number }
        if (module_type === 'memory') {
          console.log(`[Admin] Memory module ${module_id} started, pushing config as safety net...`)
          this.syncGlobalConfigToMemoryModules().catch((err: Error) => {
            console.warn(`[Admin] Failed to push config to ${module_id}:`, err.message)
          })
        }
        if (module_id === 'crabot-agent') {
          if (typeof port === 'number' && port > 0) {
            this.agentPort = port
          }
          this.wakeCoreAgentCutover()
          this.wakeSystemIntakes()
          this.voiceAdmin.replayPending().catch(() => console.warn('[Admin] Voice pending batches remain durable; replay will retry'))
          console.log(`[Admin] Core Agent started (port=${port}), publishing invalidation hint...`)
          this.publishAgentConfigInvalidation().catch((err: Error) => {
            console.warn(`[Admin] Failed to publish config invalidation for ${module_id}: ${err.message}`)
          })
        }
        // 新启动的模块推送代理配置
        this.pushProxyConfigToModule(module_id).catch((err: Error) => {
          console.warn(`[Admin] Failed to push proxy config to ${module_id}:`, err.message)
        })
        break
      }
      case 'module_manager.module_stopped': {
        const { module_id, module_type } = event.payload as { module_id: string; module_type: string }
        this.invalidatePortCache(module_id, module_type)
        this.voiceAdmin.turns.disconnect(module_id)
        this.voiceGateway.close(module_id)
        break
      }
      case 'module_manager.module_health_changed': {
        const { module_id, current } = event.payload as { module_id: string; current: string }
        if (current === 'unhealthy') {
          // 拿不到 module_type → 清所有可能命中的缓存（保险）
          this.invalidatePortCache(module_id, 'unknown')
        }
        break
      }
      case 'module_manager.module_error':
        break

      case 'channel.message_received': {
        const { channel_id, message, crab_display_name, crab_self_handle } = event.payload as { channel_id: ModuleId; message: ChannelMessageRef; crab_display_name?: string; crab_self_handle?: string }
        if (this.systemExecutionTurns && ['text', 'image', 'file'].includes(message.content.type)
          && this.channelManager.getInstance(channel_id)?.implementation_id !== 'channel-voice') return
        await this.handleChannelMessage(channel_id, message, crab_display_name, crab_self_handle)
        break
      }
      case 'agent.task_status_changed': {
        await this.handleAgentTaskStatusChanged(
          event.payload as { worker_id: string; task_id: TaskId; new_status: AgentTaskStatus }
        )
        break
      }
      // 其他事件处理...
    }
  }

  /**
   * protocol-agent-v3 §9.2：task 真相源迁到 agent 之后，状态变更由 agent 发事件。
   *
   * Master Chat 的任务状态卡在 v2 是由 admin 自己的 `applyStatusTransition` 顺手推的；
   * cutover 之后 admin 不再是那条状态机的执行者，**不订阅这个事件，卡片就永远停在
   * 创建时的那一帧**（既不会转完成也不会转失败，且没有任何报错）。
   *
   * 事件载荷里没有 title，也没有"这条 task 属不属于 admin chat"的信息，所以要回查一次
   * §8.3 的只读端点 `get_worker_detail`：拿 `task.title` 填卡片，拿 `report_to` 判定
   * 归属（v2 的判据是 `task.source.channel_id === 'admin-web'`，v3 的等价物是
   * "结果回报目标是不是 admin chat"）。回查失败只 warn——状态卡不是关键路径。
   */
  private async handleAgentTaskStatusChanged(payload: {
    worker_id: string
    task_id: TaskId
    new_status: AgentTaskStatus
  }): Promise<void> {
    if (!this.chatManager) return

    let worker: LedgerWorkerBrief
    try {
      const result = await this.callAgentRpc<{ worker_id: string }, { worker: LedgerWorkerBrief }>(
        'get_worker_detail',
        { worker_id: payload.worker_id }
      )
      worker = result.worker
    } catch (err) {
      console.warn(
        `[Admin] agent.task_status_changed: get_worker_detail(${payload.worker_id}) failed: ${err instanceof Error ? err.message : String(err)}`
      )
      return
    }

    if (worker?.report_to?.channel_id !== ADMIN_CHAT_CHANNEL_ID) return

    this.chatManager.pushTaskUpdate({
      task_id: payload.task_id,
      status: payload.new_status,
      title: worker.task?.title ?? payload.task_id,
      ...(worker.task?.halt ? { halt: worker.task.halt } : {}),
      ...(worker.task?.closed ? { closed: worker.task.closed } : {}),
    })
  }

  // ============================================================================
  // Web 服务器
  // ============================================================================

  private async startWebServer(): Promise<void> {
    let tls
    try { tls = await loadVoiceTls(this.adminConfig.data_dir); this.voiceFingerprint = tls.fingerprint }
    catch { console.warn('[Admin] Direct voice WSS is unavailable; HTTP/WS remain available') }
    const managedDesktop = new ManagedDesktopWeb(async bearer => !!await this.verifyHumanToken(bearer), request => {
      if (!this.cutoverActivated && request.operation !== 'status' && request.operation !== 'stop') {
        throw new RpcError('NOT_READY', 'Execution is unavailable')
      }
      const timeoutMs = request.operation === 'stop' ? 60_000 : request.operation === 'open_view' ? 15_000 : 5_000
      return this.rpcClient.callModuleManagerSensitive('managed_desktop', request, this.config.moduleId, { timeoutMs })
    })
    this.managedDesktopWeb = managedDesktop
    const transport = adminWebTransport(tls, (req, res) => {
      this.handleWebRequest(req, res).catch((error) => {
        console.error('[Admin] Web request error:', error)
        if (!res.headersSent) res.writeHead(500)
        if (!res.writableEnded) res.end(JSON.stringify({ error: 'Internal server error' }))
      })
    }, (req, socket, head) => {
      const handleAsync = async (): Promise<void> => {
        if (!this.cutoverActivated) { socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n'); socket.destroy(); return }
        if (await managedDesktop.upgrade(req, socket, head)) return
        if (await this.voiceGateway.upgrade(req, socket, head)) return
        if (this.chatManager) await this.chatManager.handleUpgrade(req, socket, head)
        else { socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n'); socket.destroy() }
      }
      void handleAsync().catch(() => socket.destroy())
    })
    this.webServer = transport.server
    this.closeWebTransport = transport.close

    return new Promise((resolve, reject) => {
      this.webServer!.listen(this.adminConfig.web_port, process.env.CRABOT_ADMIN_WEB_HOST, () => {
        resolve()
      })
      this.webServer!.on('error', reject)
    })
  }

  private async handleWebRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (await this.managedDesktopWeb?.http(req, res)) return
    // 设置 CORS 头
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Crabot-Request-Id')
    res.setHeader('Access-Control-Expose-Headers', 'X-Crabot-Request-Id')

    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    const url = new URL(req.url ?? '/', `http://localhost:${this.adminConfig.web_port}`)
    const pathname = url.pathname
    const workspaceRequest = pathname === '/api/workspaces' || pathname.startsWith('/api/workspaces/')
    const executionProtectionRequest = pathname === '/api/execution-protection/status'
    const userSandboxSettingRequest = pathname === '/api/execution-protection/user/setting'
    const mcpCallStatusRequest = pathname === '/api/mcp-servers/runtime/call-status'
    const managedCodexApprovalRequest = pathname === '/api/agent/managed-codex-approval'
    const humanExecutionRequest = executionProtectionRequest || userSandboxSettingRequest || mcpCallStatusRequest || managedCodexApprovalRequest
    if (humanExecutionRequest) res.setHeader('Cache-Control', 'no-store')
    if (pathname.startsWith('/api/')) correlateHttpRequest(req, res)
    if (pathname === '/api/workspaces/relocation/recover' || /^\/api\/workspaces\/relocation\/jobs\/[^/]+\/recovery$/.test(pathname)) res.setHeader('Cache-Control', 'no-store')
    let agentCliAuth: AgentCliWebAuth | undefined
    let onboardingHuman: string | undefined

    if (!this.cutoverActivated && (pathname === '/api/chat/messages' || pathname === '/api/chat/tasks' || pathname.startsWith('/api/chat/messages/') || pathname.startsWith('/api/chat/tasks/'))) {
      const authorization = req.headers.authorization
      if (this.managementOnly && req.method === 'POST' && pathname === '/api/chat/messages'
        && authorization?.startsWith('Bearer ') && await this.verifyHumanToken(authorization.slice(7)).catch(() => null)) {
        const status = await this.readExecutionProtectionStatus()
        if (status?.deployment_mode === 'user' && status.state === 'not_ready' && status.user_sandbox.running_policy === 'enabled') {
          sendJson(res, 503, { code: EXECUTION_PROTECTION_UNAVAILABLE, error: EXECUTION_PROTECTION_RETRY_MESSAGE })
          return
        }
      }
      sendJson(res, 503, { error: 'Core Agent cutover is incomplete' })
      return
    }

    // 认证检查（排除登录接口、静态文件、媒体文件端点）
    if (pathname.startsWith('/api/') && pathname !== '/api/auth/login' && !pathname.startsWith('/api/media/')) {
      const authHeader = req.headers.authorization
      let token: string | null = null
      if (authHeader?.startsWith('Bearer ')) {
        token = authHeader.slice(7)
      } else if (pathname === '/api/channels/onboard/poll') {
        // SSE：EventSource 不支持自定义 header，允许 ?token=xxx
        token = url.searchParams.get('token')
      }

      if (!token) {
        res.writeHead(401)
        res.end(JSON.stringify({ error: 'Unauthorized' }))
        return
      }

      const basicPayload = verifyJwt(token, this.jwtSecret)
      if (basicPayload?.sub === 'agent-cli') {
        if (workspaceRequest || humanExecutionRequest) { sendJson(res, 403, { error: 'Human Admin credential required' }); return }
        try {
          agentCliAuth = await this.authorizeAgentCliRequest(basicPayload, req.method, pathname)
        } catch (error) {
          const unavailable = error instanceof Error && error.message === 'Agent unavailable'
          sendJson(res, unavailable ? 503 : 403, { error: unavailable ? 'Agent unavailable' : 'Forbidden' })
          return
        }
      } else {
        const payload = await this.verifyAuthenticatedToken(token)
        if (payload && payload.sub !== 'internal' && payload.sub !== 'agent-cli') onboardingHuman = `${payload.sub}:${payload.e ?? 0}`
        if (!payload) {
        if (basicPayload?.sub === 'admin' && basicPayload.desktop !== undefined) {
          sendJson(res, 401, { error: 'DESKTOP_UNAUTHORIZED', message: 'Desktop session is unavailable; reconnect locally' })
          return
        }
        // 区分 token 不合法 vs epoch 失效
        const basicValid = basicPayload
        if (basicValid && basicValid.sub !== 'internal') {
          res.writeHead(401)
          res.end(JSON.stringify({
            error: AdminErrorCode.TOKEN_REVOKED,
            message: 'Token revoked (password changed)',
          }))
        } else {
          res.writeHead(401)
          res.end(JSON.stringify({ error: 'Invalid or expired token' }))
        }
        return
        }
        if ((pathname.startsWith('/api/chat/') || workspaceRequest || humanExecutionRequest) && (payload.sub !== 'admin' || payload.agent_cli)) {
          sendJson(res, 403, { error: 'Human Admin credential required' })
          return
        }
      }
    }

    if (executionProtectionRequest) return this.handleExecutionProtectionStatusHttp(req, res, url)
    if (userSandboxSettingRequest) return this.handleUserSandboxSettingHttp(req, res, url)
    if (mcpCallStatusRequest) return this.handleMcpCallStatusHttp(req, res, url)
    if (managedCodexApprovalRequest) return this.handleManagedCodexApprovalHttp(req, res, url)
    const route = () => this.routeWebRequest(req, res, url, agentCliAuth, onboardingHuman)
    if (requiresWorkspaceWebAdmission(req.method, pathname)) return this.withWorkspaceWebAccess(res, route)
    return route()
  }

  private workspaceFinalizationAccess(): ReturnType<typeof createWorkspaceFinalizationWeb> {
    return this.workspaceFinalizationWeb ??= createWorkspaceFinalizationWeb({ dataDir: path.resolve(this.adminConfig.data_dir, '..'),
      moduleManagerPort: this.rpcClient.moduleManagerTargetPort,
      runtimeIdentity: () => ({ instance_id: process.env.CRABOT_INSTANCE_ID, module_id: this.config.moduleId, runtime_id: process.env.CRABOT_MODULE_RUNTIME_ID }),
      quiesce: () => this.quiesceWorkspaceWebAccess(), resume: () => {
        assertWorkspaceExecutionAllowed(path.resolve(this.adminConfig.data_dir, '..'))
        this.workspaceService.resumeScanning(); this.workspaceWebAccess().reopen()
      } })
  }

  private workspaceRecoveryFinalizationAccess(): ReturnType<typeof createWorkspaceRecoveryFinalizationWeb> {
    return this.workspaceRecoveryFinalizationWeb ??= createWorkspaceRecoveryFinalizationWeb({ dataDir: path.resolve(this.adminConfig.data_dir, '..'),
      moduleManagerPort: this.rpcClient.moduleManagerTargetPort, modulePort: this.config.port,
      runtimeIdentity: () => ({ instance_id: process.env.CRABOT_INSTANCE_ID, module_id: this.config.moduleId, runtime_id: process.env.CRABOT_MODULE_RUNTIME_ID }),
      quiesce: () => this.quiesceWorkspaceWebAccess(), reclose: () => this.recloseWorkspaceWebAccessAfterResumeFailure(), resume: async verify => {
        assertWorkspaceExecutionAllowed(path.resolve(this.adminConfig.data_dir, '..'))
        await this.resumeWorkspaceStartup(verify)
        await verify()
        this.workspaceService.resumeScanning(); this.workspaceWebAccess().reopen()
      } })
  }

  private workspaceInterruptedFinalizationAccess(): ReturnType<typeof createWorkspaceInterruptedFinalizationWeb> {
    return this.workspaceInterruptedFinalizationWeb ??= createWorkspaceInterruptedFinalizationWeb({ dataDir: path.resolve(this.adminConfig.data_dir, '..'),
      moduleManagerPort: this.rpcClient.moduleManagerTargetPort, modulePort: this.config.port,
      runtimeIdentity: () => ({ instance_id: process.env.CRABOT_INSTANCE_ID, module_id: this.config.moduleId, runtime_id: process.env.CRABOT_MODULE_RUNTIME_ID }),
      quiesce: async released => {
        if (!released) return this.quiesceWorkspaceWebAccess()
        await Promise.all([this.workspaceWebAccess().closeAfterRelease(), this.workspaceService.pauseScanning()])
      }, reclose: () => this.recloseWorkspaceWebAccessAfterResumeFailure(), resume: async verify => {
        await this.resumeWorkspaceStartup(verify)
        await verify()
        this.workspaceService.resumeScanning(); this.workspaceWebAccess().reopen()
      } })
  }

  private workspaceWebAccess(): WorkspaceWebAdmissions {
    return this.workspaceWebAdmissions ??= new WorkspaceWebAdmissions(path.resolve(this.adminConfig.data_dir, '..'))
  }

  private async withWorkspaceWebAccess(res: ServerResponse, action: () => Promise<void>): Promise<void> {
    try { await this.workspaceWebAccess().run(action) }
    catch (error) {
      if ((error as { code?: string }).code !== 'WORKSPACE_MAINTENANCE') throw error
      sendJson(res, 503, { code: 'WORKSPACE_MAINTENANCE', message: (error as Error).message })
    }
  }

  /** Internal coordination only; callers still verify the fixed job and complete execution exit. */
  private async quiesceWorkspaceWebAccess(): Promise<void> {
    await Promise.all([this.workspaceWebAccess().closeAndDrain(), this.workspaceService.pauseScanning()])
  }

  /** Same prepared recovery only: its committed release must not prevent closing admission. */
  private async recloseWorkspaceWebAccessAfterResumeFailure(): Promise<void> {
    await Promise.all([this.workspaceWebAccess().closeAfterFailedResume(), this.workspaceService.pauseScanning()])
  }

  private async routeWebRequest(req: IncomingMessage, res: ServerResponse, url: URL, agentCliAuth?: AgentCliWebAuth, onboardingHuman?: string): Promise<void> {
    const pathname = url.pathname
    const workspaceRequest = pathname === '/api/workspaces' || pathname.startsWith('/api/workspaces/')
    // 路由处理
    try {
      if (pathname === '/api/workspaces/maintenance') {
        res.setHeader('Cache-Control', 'no-store')
        if (req.method === 'GET') sendJson(res, 200, { maintenance: workspaceMaintenancePending(path.resolve(this.adminConfig.data_dir, '..')) || this.workspaceWebAccess().isClosed() })
        else sendJson(res, 405, { code: 'WORKSPACE_METHOD_NOT_ALLOWED', message: '工作区维护状态仅支持读取。' })
        return
      }
      const workspaceRecovery = pathname.match(/^\/api\/workspaces\/relocation\/jobs\/([^/]+)\/recovery$/)
      if (pathname === '/api/workspaces/relocation/recover' || workspaceRecovery) {
        await this.handleWorkspaceRelocationRecoveryHttp(req, res, url, workspaceRecovery?.[1]); return
      }
      const workspaceJob = pathname.match(/^\/api\/workspaces\/relocation\/jobs\/([^/]+)$/)
      if (pathname === '/api/workspaces/relocation/current' || workspaceJob) {
        await this.handleWorkspaceRelocationStatusHttp(req, res, url, workspaceJob?.[1]); return
      }
      if (pathname === '/api/workspaces/relocation/start') { await this.handleWorkspaceRelocationStartHttp(req, res); return }
      if (workspaceRequest && await this.workspaceService.handleWeb(req, res, pathname, () => this.readJsonBody(req, 65536))) return
      if (await this.voiceAdmin.handleWeb(req, res, pathname, () => this.readJsonBody(req))) return
      if (pathname === '/api/auth/login' && req.method === 'POST') {
        await this.handleLogin(req, res)
        return
      }

      if (pathname === '/api/auth/me' && req.method === 'GET') {
        await this.handleGetMe(req, res)
        return
      }

      if (pathname === '/api/auth/change-password' && req.method === 'POST') {
        await this.handleChangePassword(req, res)
        return
      }

      if (pathname === '/api/friends' && req.method === 'GET') {
        await this.handleListFriendsApi(req, res, url)
        return
      }

      if (pathname === '/api/friends' && req.method === 'POST') {
        await this.handleCreateFriendApi(req, res)
        return
      }

      // Friend :id 子路由 — identities 路由优先匹配
      if (req.method === 'POST' && pathname.match(/^\/api\/friends\/[^/]+\/identities$/)) {
        const friendId = pathname.split('/')[3]
        await this.handleLinkChannelIdentityApi(req, res, friendId)
        return
      }

      if (req.method === 'DELETE' && pathname.match(/^\/api\/friends\/[^/]+\/identities\/[^/]+\/[^/]+$/)) {
        const parts = pathname.split('/')
        const friendId = parts[3]
        const channelId = decodeURIComponent(parts[5])
        const platformUserId = decodeURIComponent(parts[6])
        await this.handleUnlinkChannelIdentityApi(req, res, friendId, channelId, platformUserId)
        return
      }

      // Friend :id 路由
      if (pathname.match(/^\/api\/friends\/[^/]+$/) && req.method === 'GET') {
        const friendId = pathname.split('/')[3]
        await this.handleGetFriendApi(req, res, friendId)
        return
      }

      if (pathname.match(/^\/api\/friends\/[^/]+$/) && req.method === 'PATCH') {
        const friendId = pathname.split('/')[3]
        await this.handleUpdateFriendApi(req, res, friendId)
        return
      }

      if (pathname.match(/^\/api\/friends\/[^/]+$/) && req.method === 'DELETE') {
        const friendId = pathname.split('/')[3]
        await this.handleDeleteFriendApi(req, res, friendId)
        return
      }

      // PendingMessage 路由 — /approve 子路径优先匹配
      if (req.method === 'POST' && pathname.match(/^\/api\/pending-messages\/[^/]+\/approve$/)) {
        const msgId = pathname.split('/')[3]
        await this.handleApprovePendingMessageApi(req, res, msgId)
        return
      }

      if (pathname.match(/^\/api\/pending-messages\/[^/]+$/) && req.method === 'DELETE') {
        const msgId = pathname.split('/')[3]
        await this.handleRejectPendingMessageApi(req, res, msgId)
        return
      }

      if (pathname === '/api/pending-messages' && req.method === 'GET') {
        await this.handleListPendingMessagesApi(req, res, url)
        return
      }

      if (pathname === '/api/pending-messages' && req.method === 'POST') {
        await this.handleUpsertPendingMessageApi(req, res)
        return
      }

      if (pathname === '/api/dialog-objects/friends' && req.method === 'GET') {
        await this.handleListDialogObjectFriendsApi(res)
        return
      }

      if (pathname === '/api/dialog-objects/private-pool' && req.method === 'GET') {
        await this.handleListDialogObjectPrivatePoolApi(res)
        return
      }

      if (pathname.match(/^\/api\/dialog-objects\/private-pool\/[^/]+\/assign-friend$/) && req.method === 'POST') {
        const sessionId = decodeURIComponent(pathname.split('/')[4])
        await this.handleAssignPrivatePoolFriendApi(req, res, sessionId)
        return
      }

      if (pathname.match(/^\/api\/dialog-objects\/private-pool\/[^/]+\/create-friend$/) && req.method === 'POST') {
        const sessionId = decodeURIComponent(pathname.split('/')[4])
        await this.handleCreatePrivatePoolFriendApi(req, res, sessionId)
        return
      }

      if (pathname === '/api/dialog-objects/groups' && req.method === 'GET') {
        await this.handleListDialogObjectGroupsApi(res)
        return
      }

      if (pathname.match(/^\/api\/dialog-objects\/groups\/[^/]+\/backfill-history$/) && req.method === 'POST') {
        const sessionId = decodeURIComponent(pathname.split('/')[4])
        await this.handleBackfillGroupHistoryApi(req, res, sessionId)
        return
      }

      if (pathname === '/api/dialog-objects/applications' && req.method === 'GET') {
        await this.handleListDialogObjectApplicationsApi(res)
        return
      }

      if (pathname.match(/^\/api\/dialog-objects\/applications\/[^/]+\/assign-friend$/) && req.method === 'POST') {
        const applicationId = decodeURIComponent(pathname.split('/')[4])
        await this.handleAssignDialogObjectApplicationFriendApi(req, res, applicationId)
        return
      }

      if (pathname.match(/^\/api\/dialog-objects\/applications\/[^/]+\/create-friend$/) && req.method === 'POST') {
        const applicationId = decodeURIComponent(pathname.split('/')[4])
        await this.handleCreateDialogObjectApplicationFriendApi(req, res, applicationId)
        return
      }

      if (pathname.match(/^\/api\/dialog-objects\/applications\/[^/]+\/link-master$/) && req.method === 'POST') {
        const applicationId = decodeURIComponent(pathname.split('/')[4])
        await this.handleLinkDialogObjectApplicationMasterApi(req, res, applicationId)
        return
      }

      if (pathname.match(/^\/api\/dialog-objects\/applications\/[^/]+$/) && req.method === 'DELETE') {
        const applicationId = decodeURIComponent(pathname.split('/')[4])
        await this.handleRejectDialogObjectApplicationApi(req, res, applicationId)
        return
      }

      // Model Provider 路由
      if (pathname === '/api/model-providers' && req.method === 'GET') {
        await this.handleListProvidersApi(req, res)
        return
      }

      if (pathname === '/api/model-providers' && req.method === 'POST') {
        await this.handleCreateProviderApi(req, res)
        return
      }

      // POST /api/model-providers/validate（草稿验证，不入库）
      // 必须放在 :id/test 路由之前，否则 'validate' 会被当成 provider id
      if (pathname === '/api/model-providers/validate' && req.method === 'POST') {
        await this.handleValidateDraftProviderApi(req, res)
        return
      }

      // POST /api/model-providers/:id/test
      if (pathname.match(/^\/api\/model-providers\/[^/]+\/test$/) && req.method === 'POST') {
        const id = pathname.split('/')[3]
        await this.handleTestProviderApi(req, res, id)
        return
      }

      // POST /api/model-providers/:id/refresh-models
      if (pathname.match(/^\/api\/model-providers\/[^/]+\/refresh-models$/) && req.method === 'POST') {
        const id = pathname.split('/')[3]
        await this.handleRefreshModelsApi(req, res, id)
        return
      }

      // GET /api/model-providers/:id/references
      if (pathname.match(/^\/api\/model-providers\/[^/]+\/references$/) && req.method === 'GET') {
        const id = pathname.split('/')[3]
        await this.handleGetProviderReferencesApi(req, res, id)
        return
      }

      if (pathname.startsWith('/api/model-providers/') && req.method === 'GET') {
        const id = pathname.split('/')[3]
        await this.handleGetProviderApi(req, res, id)
        return
      }

      if (pathname.startsWith('/api/model-providers/') && req.method === 'PATCH') {
        const id = pathname.split('/')[3]
        await this.handleUpdateProviderApi(req, res, id)
        return
      }

      if (pathname.startsWith('/api/model-providers/') && req.method === 'DELETE') {
        const id = pathname.split('/')[3]
        await this.handleDeleteProviderApi(req, res, id)
        return
      }

      if (pathname === '/api/model-providers/import-from-vendor' && req.method === 'POST') {
        await this.handleImportFromVendorApi(req, res)
        return
      }

      if (pathname === '/api/preset-vendors' && req.method === 'GET') {
        await this.handleListPresetVendorsApi(req, res)
        return
      }

      if (pathname === '/api/model-config/global' && req.method === 'GET') {
        await this.handleGetGlobalConfigApi(req, res)
        return
      }

      if (pathname === '/api/model-config/global' && req.method === 'PATCH') {
        await this.handleUpdateGlobalConfigApi(req, res)
        return
      }

      if (pathname === '/api/model-config/agents/crabot-agent' && req.method === 'GET') {
        this.handleGetAgentModelConfigApi(res)
        return
      }

      if (pathname === '/api/system/version' && req.method === 'GET') {
        await this.handleGetSystemVersionApi(req, res)
        return
      }
      if (pathname === '/api/system/version/check' && req.method === 'POST') {
        await this.handleCheckSystemVersionApi(req, res)
        return
      }
      if (pathname === '/api/system/upgrade' && req.method === 'POST') {
        await this.handleStartUpgradeApi(req, res)
        return
      }

      if (pathname === '/api/proxy-config' && req.method === 'GET') {
        await this.handleGetProxyConfigApi(req, res)
        return
      }

      if (pathname === '/api/proxy-config' && req.method === 'PATCH') {
        await this.handleUpdateProxyConfigApi(req, res)
        return
      }

      if (pathname === '/api/config/status' && req.method === 'GET') {
        await this.handleGetConfigStatusApi(req, res)
        return
      }

      // OAuth 路由
      if (pathname === '/api/oauth/chatgpt/login' && req.method === 'POST') {
        await this.handleOAuthChatGPTLogin(req, res)
        return
      }

      if (pathname === '/api/oauth/chatgpt/status' && req.method === 'GET') {
        await this.handleOAuthChatGPTStatus(req, res)
        return
      }

      if (pathname === '/api/oauth/chatgpt/manual-callback' && req.method === 'POST') {
        await this.handleOAuthChatGPTManualCallback(req, res)
        return
      }

      if (pathname === '/api/oauth/chatgpt/import' && req.method === 'POST') {
        await this.handleOAuthChatGPTImport(req, res)
        return
      }

      if (pathname.match(/^\/api\/oauth\/chatgpt\/[^/]+\/logout$/) && req.method === 'POST') {
        const providerId = pathname.split('/')[4]
        await this.handleOAuthChatGPTLogout(req, res, providerId)
        return
      }

      if (pathname.match(/^\/api\/oauth\/chatgpt\/[^/]+\/token-info$/) && req.method === 'GET') {
        const providerId = pathname.split('/')[4]
        await this.handleOAuthChatGPTTokenInfo(req, res, providerId)
        return
      }

      // Legacy Agent archive 路由（protocol-admin §3.18；认证由全局 /api 拦截器保证）
      if (pathname === '/api/legacy-agent-archive' && req.method === 'GET') {
        await this.handleListLegacyArchivesApi(req, res)
        return
      }

      if (pathname.match(/^\/api\/legacy-agent-archive\/[^/]+\/export$/) && req.method === 'GET') {
        const id = decodeURIComponent(pathname.split('/')[3])
        await this.handleExportLegacyArchiveApi(req, res, id)
        return
      }

      if (pathname.startsWith('/api/legacy-agent-archive/') && req.method === 'GET') {
        const id = decodeURIComponent(pathname.split('/')[3])
        await this.handleGetLegacyArchiveApi(req, res, id)
        return
      }

      if (pathname.startsWith('/api/legacy-agent-archive/') && req.method === 'DELETE') {
        const id = decodeURIComponent(pathname.split('/')[3])
        await this.handleDeleteLegacyArchiveApi(req, res, id)
        return
      }

      // Agent Implementation 路由
      if (pathname === '/api/agent-implementations' && req.method === 'GET') {
        await this.handleListImplementationsApi(req, res, url)
        return
      }


      if (pathname.startsWith('/api/agent-implementations/') && req.method === 'GET') {
        const id = pathname.split('/')[3]
        await this.handleGetImplementationApi(req, res, id)
        return
      }


      // Agent Instance 路由
      if (pathname === '/api/agent-instances' && req.method === 'GET') {
        await this.handleListInstancesApi(req, res, url)
        return
      }

      if (pathname === '/api/agent-instances' && req.method === 'POST') {
        await this.handleCreateInstanceApi(req, res)
        return
      }

      // Agent Instance :id 路由 — 需要检查是否有 /config 子路径
      if (pathname.match(/^\/api\/agent-instances\/[^/]+\/config$/) && req.method === 'GET') {
        const id = pathname.split('/')[3]
        await this.handleGetInstanceConfigApi(req, res, id)
        return
      }

      if (pathname.match(/^\/api\/agent-instances\/[^/]+\/config$/) && req.method === 'PATCH') {
        const id = pathname.split('/')[3]
        await this.handleUpdateInstanceConfigApi(req, res, id)
        return
      }

      if (pathname.startsWith('/api/agent-instances/') && req.method === 'GET') {
        const id = pathname.split('/')[3]
        await this.handleGetInstanceApi(req, res, id)
        return
      }

      if (pathname.startsWith('/api/agent-instances/') && req.method === 'PATCH') {
        const id = pathname.split('/')[3]
        await this.handleUpdateInstanceApi(req, res, id)
        return
      }

      if (pathname.startsWith('/api/agent-instances/') && req.method === 'DELETE') {
        const id = pathname.split('/')[3]
        await this.handleDeleteInstanceApi(req, res, id)
        return
      }

      // MCP Server 路由
      if (pathname === '/api/computer-use/setup' && ['GET', 'POST', 'DELETE'].includes(req.method ?? '')) {
        await this.handleComputerUseSetupApi(req, res)
        return
      }

      if (pathname === '/api/mcp-servers' && req.method === 'GET') {
        await this.handleListMCPServersApi(req, res)
        return
      }

      if (pathname === '/api/mcp-servers' && req.method === 'POST') {
        await this.handleCreateMCPServerApi(req, res)
        return
      }

      if (pathname.match(/^\/api\/mcp-servers\/[^/]+$/) && req.method === 'GET') {
        const id = pathname.split('/')[3]
        await this.handleGetMCPServerApi(req, res, id)
        return
      }

      if (pathname.match(/^\/api\/mcp-servers\/[^/]+$/) && req.method === 'PATCH') {
        const id = pathname.split('/')[3]
        await this.handleUpdateMCPServerApi(req, res, id)
        return
      }

      if (pathname.match(/^\/api\/mcp-servers\/[^/]+$/) && req.method === 'DELETE') {
        const id = pathname.split('/')[3]
        await this.handleDeleteMCPServerApi(req, res, id)
        return
      }

      // MCP Server JSON 批量导入
      if (pathname === '/api/mcp-servers/import-json' && req.method === 'POST') {
        await this.handleImportMCPServersFromJsonApi(req, res)
        return
      }

      if (pathname.match(/^\/api\/mcp-servers\/[^/]+\/restart$/) && req.method === 'POST') {
        const id = decodeURIComponent(pathname.split('/')[3])
        await this.handleRestartMCPServerApi(req, res, id)
        return
      }

      if (pathname === '/api/undo' && req.method === 'GET') {
        const items = await this.selfManagementService.undoStore.listViews(50)
        sendJson(res, 200, { items })
        return
      }

      if (pathname === '/api/undo' && req.method === 'POST') {
        await this.handleExecuteUndoApi(req, res)
        return
      }

      // Skill 路由
      if (pathname === '/api/skills' && req.method === 'GET') {
        await this.handleListSkillsApi(req, res)
        return
      }

      if (pathname === '/api/skills' && req.method === 'POST') {
        await this.handleCreateSkillApi(req, res)
        return
      }

      if (pathname.match(/^\/api\/skills\/[^/]+\/previous-content$/) && req.method === 'GET') {
        const id = decodeURIComponent(pathname.split('/')[3])
        await this.handleGetSkillPreviousContentApi(req, res, id)
        return
      }

      if (pathname.match(/^\/api\/skills\/[^/]+$/) && req.method === 'GET') {
        const id = pathname.split('/')[3]
        await this.handleGetSkillApi(req, res, id)
        return
      }

      if (pathname.match(/^\/api\/skills\/[^/]+$/) && req.method === 'PATCH') {
        const id = pathname.split('/')[3]
        await this.handleUpdateSkillApi(req, res, id)
        return
      }

      if (pathname.match(/^\/api\/skills\/[^/]+$/) && req.method === 'DELETE') {
        const id = pathname.split('/')[3]
        await this.handleDeleteSkillApi(req, res, id)
        return
      }

      // Skill 导入路由
      if (pathname === '/api/skills/import-git/scan' && req.method === 'POST') {
        await this.handleScanSkillGitApi(req, res)
        return
      }

      if (pathname === '/api/skills/import-git/install' && req.method === 'POST') {
        await this.handleInstallSkillGitApi(req, res)
        return
      }

      if (pathname === '/api/skills/import-local' && req.method === 'POST') {
        await this.handleImportSkillLocalApi(req, res)
        return
      }

      if (pathname === '/api/skills/import-upload' && req.method === 'POST') {
        await this.handleImportSkillUploadApi(req, res)
        return
      }

      if (pathname.match(/^\/api\/skills\/[^/]+\/restore$/) && req.method === 'POST') {
        const id = decodeURIComponent(pathname.split('/')[3])
        await this.handleRestoreSkillApi(req, res, id)
        return
      }

      if (pathname === '/api/skills/scan-workspace' && req.method === 'POST') {
        await this.handleScanWorkspaceSkillsApi(req, res)
        return
      }

      // OpenClaw 迁移导入
      if (pathname === '/api/openclaw-import/parse' && req.method === 'POST') {
        await this.handleOpenClawImportParseApi(req, res)
        return
      }
      if (pathname === '/api/openclaw-import/execute' && req.method === 'POST') {
        await this.handleOpenClawImportExecuteApi(req, res)
        return
      }

      // 备份导出
      if (pathname === '/api/backup/options' && req.method === 'GET') {
        await this.handleBackupOptionsApi(res)
        return
      }
      if (pathname === '/api/backup/export' && req.method === 'GET') {
        await this.handleBackupExportApi(req, res, url)
        return
      }
      if (pathname === '/api/backup/import/overview' && req.method === 'POST') {
        await this.handleBackupImportOverviewApi(req, res)
        return
      }
      if (pathname === '/api/backup/import/execute' && req.method === 'POST') {
        await this.handleBackupImportExecuteApi(req, res)
        return
      }

      // SubAgent 路由
      if (pathname === '/api/subagents' && req.method === 'GET') {
        await this.handleListSubAgentsApi(req, res)
        return
      }

      if (pathname === '/api/subagents' && req.method === 'POST') {
        await this.handleCreateSubAgentApi(req, res)
        return
      }

      if (pathname.match(/^\/api\/subagents\/[^/]+$/) && req.method === 'GET') {
        const id = pathname.split('/')[3]
        await this.handleGetSubAgentApi(req, res, id)
        return
      }

      if (pathname.match(/^\/api\/subagents\/[^/]+$/) && req.method === 'PATCH') {
        const id = pathname.split('/')[3]
        await this.handleUpdateSubAgentApi(req, res, id)
        return
      }

      if (pathname.match(/^\/api\/subagents\/[^/]+$/) && req.method === 'DELETE') {
        const id = pathname.split('/')[3]
        await this.handleDeleteSubAgentApi(req, res, id)
        return
      }

      // 必要工具配置路由
      if (pathname === '/api/essential-tools' && req.method === 'GET') {
        const config = this.essentialToolsManager.get()
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(config))
        return
      }

      if (pathname === '/api/essential-tools' && req.method === 'PATCH') {
        const params = await this.readJsonBody<Record<string, unknown>>(req)
        const config = await this.essentialToolsManager.update(params)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(config))
        return
      }

      // Browser 管理路由
      if (pathname === '/api/browser/config' && req.method === 'GET') {
        const browserConfig = await this.browserManager.loadConfig()
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          profile_mode: browserConfig.profile_mode,
          cdp_port: browserConfig.cdp_port,
          is_running: this.browserManager.isAlive(),
        }))
        return
      }

      if (pathname === '/api/browser/config' && req.method === 'PATCH') {
        const body = await this.readJsonBody<{ profile_mode?: string }>(req)
        if (body.profile_mode !== undefined && body.profile_mode !== 'isolated' && body.profile_mode !== 'user') {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'profile_mode must be "isolated" or "user"' }))
          return
        }
        const currentConfig = await this.browserManager.loadConfig()
        const updatedConfig = {
          ...currentConfig,
          ...(body.profile_mode !== undefined ? { profile_mode: body.profile_mode as 'isolated' | 'user' } : {}),
        }
        await this.browserManager.saveConfig(updatedConfig)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          profile_mode: updatedConfig.profile_mode,
          cdp_port: updatedConfig.cdp_port,
          is_running: this.browserManager.isAlive(),
        }))
        return
      }

      if (pathname === '/api/browser/start' && req.method === 'POST') {
        try {
          const cdpUrl = await this.browserManager.ensureRunning()
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ cdp_url: cdpUrl }))
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: message }))
        }
        return
      }

      if (pathname === '/api/browser/stop' && req.method === 'POST') {
        try {
          await this.browserManager.stop()
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: true }))
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: message }))
        }
        return
      }

      if (pathname === '/api/channel-plugins' && req.method === 'GET') {
        if (!onboardingHuman) { sendJson(res, 403, { error: 'Human Admin credential required' }); return }
        sendJson(res, 200, await this.channelManager.listPlugins())
        return
      }
      const parseOptionalForceFlag = (rawBody: unknown): boolean | undefined => {
        if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) return undefined
        const raw = (rawBody as { force?: unknown }).force
        if (raw === undefined) return undefined
        if (typeof raw !== 'boolean') throw new RpcError('INVALID_PARAMS', 'force 必须为布尔值')
        return raw
      }
      if (pathname === '/api/channel-plugins/refresh-catalog' && req.method === 'POST') {
        if (!onboardingHuman) { sendJson(res, 403, { error: 'Human Admin credential required' }); return }
        const body = await this.readJsonBody<{ force?: unknown }>(req).catch(() => ({} as { force?: unknown }))
        let force: boolean | undefined
        try {
          force = parseOptionalForceFlag(body)
        } catch (error) {
          sendJson(res, 400, { code: 'INVALID_PARAMS', error: error instanceof Error ? error.message : 'force 必须为布尔值' })
          return
        }
        try {
          sendJson(res, 200, await this.channelManager.refreshCatalog(force !== undefined ? { force } : {}))
        } catch (error) {
          const message = error instanceof RpcError && error.code === 'CHANNEL_REGISTRY_REFRESH_FAILED'
            ? error.message
            : '刷新官方渠道目录失败，请检查国内 npm 源及网络后重试；已保留本地目录缓存。'
          sendJson(res, 503, { code: 'CHANNEL_REGISTRY_REFRESH_FAILED', error: message })
        }
        return
      }
      if (/^\/api\/channel-plugins\/[^/]+\/install$/.test(pathname) && req.method === 'POST') {
        if (!onboardingHuman) { sendJson(res, 403, { error: 'Human Admin credential required' }); return }
        try {
          const implementation = await this.channelManager.installPlugin(decodePathSegment(pathname, 3))
          this.onboardingManager.loadFromImplementations([implementation])
          sendJson(res, 200, { implementation })
        } catch (error) {
          const code = (error as { code?: string }).code
          if (code === 'NOT_FOUND') sendJson(res, 404, { code: 'NOT_FOUND', error: '未知 Channel 插件' })
          else if (code === 'CHANNEL_UPGRADE_CONFLICT') {
            sendJson(res, 409, { code, error: error instanceof Error ? error.message : '该插件正在执行升级或回滚操作，请稍后再试' })
          } else {
            sendJson(res, 503, { code: 'CHANNEL_INSTALL_FAILED', error: '插件安装失败，请检查国内 npm 源及网络后重试；缓存和原有版本已保留。' })
          }
        }
        return
      }
      if (pathname === '/api/channel-plugins/check-updates' && req.method === 'POST') {
        if (!onboardingHuman) { sendJson(res, 403, { error: 'Human Admin credential required' }); return }
        const body = await this.readJsonBody<{ implementation_id?: unknown; force?: unknown }>(req).catch(() => ({} as { implementation_id?: unknown; force?: unknown }))
        const implementationId = body && typeof body === 'object' && !Array.isArray(body) ? body.implementation_id : undefined
        if (implementationId !== undefined && (typeof implementationId !== 'string' || !implementationId.trim())) {
          sendJson(res, 400, { code: 'INVALID_PARAMS', error: 'implementation_id 无效' })
          return
        }
        let force: boolean | undefined
        try {
          force = parseOptionalForceFlag(body)
        } catch (error) {
          sendJson(res, 400, { code: 'INVALID_PARAMS', error: error instanceof Error ? error.message : 'force 必须为布尔值' })
          return
        }
        try {
          sendJson(res, 200, await this.channelManager.checkPluginUpdates(implementationId as string | undefined, force !== undefined ? { force } : {}))
        } catch (error) {
          const code = error instanceof RpcError ? error.code : undefined
          sendJson(res, code === 'NOT_FOUND' ? 404 : 500, {
            code: code === 'NOT_FOUND' ? 'NOT_FOUND' : 'INTERNAL_ERROR',
            error: code === 'NOT_FOUND' ? '未知 Channel 插件' : '检查插件更新失败，请稍后重试。',
          })
        }
        return
      }
      const sendChannelPluginMutationError = (error: unknown, fallbackError: string) => {
        if (error instanceof RpcError) {
          if (error.code === 'NOT_FOUND') {
            sendJson(res, 404, { code: 'NOT_FOUND', error: '未知 Channel 插件' })
            return
          }
          if (error.code === 'CHANNEL_NOT_INSTALLED' || error.code === 'CHANNEL_UPGRADE_CONFLICT' || error.code === 'CHANNEL_ROLLBACK_UNAVAILABLE') {
            sendJson(res, 409, { code: error.code, error: error.message })
            return
          }
          if (error.code === 'CHANNEL_UPGRADE_ROLLED_BACK' || error.code === 'CHANNEL_UPGRADE_FAILED') {
            sendJson(res, 503, { code: error.code, error: error.message })
            return
          }
        }
        sendJson(res, 503, { code: 'CHANNEL_UPGRADE_FAILED', error: fallbackError })
      }
      if (/^\/api\/channel-plugins\/[^/]+\/upgrade$/.test(pathname) && req.method === 'POST') {
        if (!onboardingHuman) { sendJson(res, 403, { error: 'Human Admin credential required' }); return }
        try {
          const result = await this.channelManager.upgradePlugin(decodePathSegment(pathname, 3), {
            onReload: impl => this.onboardingManager.reloadImplementation(impl),
          })
          sendJson(res, 200, result)
        } catch (error) {
          sendChannelPluginMutationError(error, '插件升级失败，原有版本已保留，请检查日志后重试。')
        }
        return
      }
      if (/^\/api\/channel-plugins\/[^/]+\/rollback$/.test(pathname) && req.method === 'POST') {
        if (!onboardingHuman) { sendJson(res, 403, { error: 'Human Admin credential required' }); return }
        try {
          const result = await this.channelManager.rollbackPlugin(decodePathSegment(pathname, 3), {
            onReload: impl => this.onboardingManager.reloadImplementation(impl),
          })
          sendJson(res, 200, result)
        } catch (error) {
          sendChannelPluginMutationError(error, '插件回滚失败，请检查日志后重试。')
        }
        return
      }

      // Channel Implementation 路由
      if (pathname === '/api/channel-implementations' && req.method === 'GET') {
        await this.handleListChannelImplementationsApi(req, res, url)
        return
      }

      if (pathname.startsWith('/api/channel-implementations/') && req.method === 'GET') {
        const id = pathname.split('/')[3]
        await this.handleGetChannelImplementationApi(req, res, id)
        return
      }

      // Channel Instance 路由
      if (pathname === '/api/channel-instances' && req.method === 'GET') {
        await this.handleListChannelInstancesApi(req, res, url)
        return
      }

      if (pathname === '/api/channel-instances' && req.method === 'POST') {
        await this.handleCreateChannelInstanceApi(req, res)
        return
      }

      // Channel Instance :id/config 路由
      if (pathname.match(/^\/api\/channel-instances\/[^/]+\/config$/) && req.method === 'GET') {
        const id = decodeURIComponent(pathname.split('/')[3])
        await this.handleGetChannelInstanceConfigApi(req, res, id)
        return
      }

      if (pathname.match(/^\/api\/channel-instances\/[^/]+\/config$/) && req.method === 'PATCH') {
        const id = decodeURIComponent(pathname.split('/')[3])
        await this.handleUpdateChannelInstanceConfigApi(req, res, id)
        return
      }

      // Channel Instance :id/local-config 路由（启动前环境变量配置）
      if (pathname.match(/^\/api\/channel-instances\/[^/]+\/local-config$/) && req.method === 'GET') {
        const id = decodeURIComponent(pathname.split('/')[3])
        await this.handleGetChannelLocalConfigApi(res, id)
        return
      }

      if (pathname.match(/^\/api\/channel-instances\/[^/]+\/local-config$/) && (req.method === 'PUT' || req.method === 'POST')) {
        const id = decodeURIComponent(pathname.split('/')[3])
        await this.handlePutChannelLocalConfigApi(req, res, id)
        return
      }

      // Channel Instance health（protocol-channel §7.1）
      if (pathname.match(/^\/api\/channel-instances\/[^/]+\/health$/) && req.method === 'GET') {
        const id = decodeURIComponent(pathname.split('/')[3])
        try {
          const health = await this.channelManager.getHealth(id)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(health))
        } catch (err) {
          const status = (err instanceof Error && err.message.includes('not running')) ? 503 : 500
          res.writeHead(status, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'health check failed' }))
        }
        return
      }

      // Channel Instance 生命周期路由
      if (pathname.match(/^\/api\/channel-instances\/[^/]+\/start$/) && req.method === 'POST') {
        const id = decodeURIComponent(pathname.split('/')[3])
        try {
          await this.handleStartModuleAdmin({ module_id: id })
          const finalStatus = await this.waitForModuleStatus(id, s => s !== 'starting', 8000)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ status: finalStatus }))
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'start failed' }))
        }
        return
      }

      if (pathname.match(/^\/api\/channel-instances\/[^/]+\/stop$/) && req.method === 'POST') {
        const id = decodeURIComponent(pathname.split('/')[3])
        try {
          await this.handleStopModuleAdmin({ module_id: id, force: false })
          const finalStatus = await this.waitForModuleStatus(id, s => s !== 'running' && s !== 'stopping', 8000)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ status: finalStatus }))
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'stop failed' }))
        }
        return
      }

      if (pathname.match(/^\/api\/channel-instances\/[^/]+\/restart$/) && req.method === 'POST') {
        const id = decodeURIComponent(pathname.split('/')[3])
        try {
          await this.handleRestartModuleAdmin({ module_id: id })
          const finalStatus = await this.waitForModuleStatus(id, s => s !== 'starting', 8000)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ status: finalStatus }))
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'restart failed' }))
        }
        return
      }

      // Channel Instance :id 路由
      if (pathname.startsWith('/api/channel-instances/') && req.method === 'GET') {
        const id = decodeURIComponent(pathname.split('/')[3])
        await this.handleGetChannelInstanceApi(req, res, id)
        return
      }

      if (pathname.startsWith('/api/channel-instances/') && req.method === 'PATCH') {
        const id = decodeURIComponent(pathname.split('/')[3])
        await this.handleUpdateChannelInstanceApi(req, res, id)
        return
      }

      if (pathname.startsWith('/api/channel-instances/') && req.method === 'DELETE') {
        const id = decodeURIComponent(pathname.split('/')[3])
        await this.handleDeleteChannelInstanceApi(req, res, id)
        return
      }

      // Permission Template 路由
      if (pathname === '/api/permission-templates' && req.method === 'GET') {
        const systemOnly = url.searchParams.get('system_only') === 'true'
        const page = parseInt(url.searchParams.get('page') ?? '1', 10)
        const pageSize = parseInt(url.searchParams.get('page_size') ?? '50', 10)
        const result = await this.handleListPermissionTemplates({ system_only: systemOnly, page, page_size: pageSize })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(result))
        return
      }

      if (pathname === '/api/permission-templates' && req.method === 'POST') {
        const body = await this.readJsonBody<CreatePermissionTemplateParams>(req)
        const result = await this.handleCreatePermissionTemplate(body)
        res.writeHead(201, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(result))
        return
      }

      if (pathname.match(/^\/api\/permission-templates\/[^/]+$/) && req.method === 'GET') {
        const id = decodeURIComponent(pathname.split('/')[3])
        const result = await this.handleGetPermissionTemplate({ template_id: id })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(result))
        return
      }

      if (pathname.match(/^\/api\/permission-templates\/[^/]+$/) && req.method === 'PATCH') {
        const id = decodeURIComponent(pathname.split('/')[3])
        const body = await this.readJsonBody<Omit<UpdatePermissionTemplateParams, 'template_id'>>(req)
        const result = await this.handleUpdatePermissionTemplate({ template_id: id, ...body })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(result))
        return
      }

      if (pathname.match(/^\/api\/permission-templates\/[^/]+$/) && req.method === 'DELETE') {
        const id = decodeURIComponent(pathname.split('/')[3])
        try {
          const result = await this.handleDeletePermissionTemplate({ template_id: id })
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(result))
        } catch (err: any) {
          const status = err.code === 'ADMIN_TEMPLATE_IN_USE' || err.code === 'ADMIN_CANNOT_DELETE_SYSTEM_TEMPLATE' ? 409 : 404
          res.writeHead(status, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: err.message, code: err.code }))
        }
        return
      }

      // Effective permissions 解析（agent 用，跨 friend × session）
      if (pathname === '/api/permissions/resolve-principal' && req.method === 'POST') {
        await this.handlePermissionApi(res, async () => this.resolvePrincipalPermissions(await this.readJsonBody<ResolvePrincipalPermissionsParams>(req)))
        return
      }

      // Channel Sessions 代理路由
      if (pathname.match(/^\/api\/channels\/[^/]+\/sessions$/) && req.method === 'GET') {
        const channelId = decodeURIComponent(pathname.split('/')[3])
        const type = url.searchParams.get('type') ?? undefined
        try {
          const modules = await this.rpcClient.resolve(
            { module_id: channelId },
            this.config.moduleId
          )
          if (modules.length === 0) {
            res.writeHead(404, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'Channel module not found' }))
            return
          }
          const channelPort = modules[0].port
          const result = await this.rpcClient.call<
            { type?: string },
            { items: Array<{ id: string; channel_id: string; type: string; platform_session_id: string; title: string; participants: Array<{ friend_id?: string; platform_user_id: string; role: string }> }>; pagination: { total_items: number } }
          >(channelPort, 'get_sessions', { type }, this.config.moduleId)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(result))
        } catch (err) {
          res.writeHead(502, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'Failed to fetch sessions from channel' }))
        }
        return
      }

      // Session 配置路由
      const groupConfigMatch = pathname.match(/^\/api\/group-sessions\/([^/]+)\/([^/]+)\/config$/)
      if (groupConfigMatch && ['GET', 'PUT', 'DELETE'].includes(req.method ?? '')) {
        await this.handlePermissionApi(res, async () => {
          const target = { channel_id: decodeURIComponent(groupConfigMatch[1]), session_id: decodeURIComponent(groupConfigMatch[2]) }
          if (req.method === 'GET') return this.handleGetGroupSessionConfig(target)
          if (req.method === 'DELETE') return this.handleDeleteGroupSessionConfig(target)
          const body = await this.readJsonBody<{ config: GroupSessionPermissionConfig }>(req)
          return this.handleUpdateGroupSessionConfig({ ...target, config: body.config })
        })
        return
      }

      if (pathname.match(/^\/api\/sessions\/[^/]+\/config$/) && req.method === 'GET') {
        const sessionId = decodeURIComponent(pathname.split('/')[3])
        await this.handleGetSessionConfigApi(res, sessionId)
        return
      }

      if (pathname.match(/^\/api\/sessions\/[^/]+\/config$/) && req.method === 'PUT') {
        const sessionId = decodeURIComponent(pathname.split('/')[3])
        await this.handleUpdateSessionConfigApi(req, res, sessionId)
        return
      }

      if (pathname.match(/^\/api\/sessions\/[^/]+\/config$/) && req.method === 'DELETE') {
        const sessionId = decodeURIComponent(pathname.split('/')[3])
        await this.handleDeleteSessionConfigApi(res, sessionId)
        return
      }

      if (pathname.match(/^\/api\/friends\/[^/]+\/permissions$/) && req.method === 'GET') {
        const friendId = decodeURIComponent(pathname.split('/')[3]) as FriendId
        await this.handleGetFriendPermissionApi(res, friendId)
        return
      }

      if (pathname.match(/^\/api\/friends\/[^/]+\/permissions$/) && req.method === 'PUT') {
        const friendId = decodeURIComponent(pathname.split('/')[3]) as FriendId
        await this.handleUpdateFriendPermissionApi(req, res, friendId)
        return
      }

      // 媒体文件路由（端点内部自行认证，支持 ?token= 供 <img> 引用）
      if (pathname.startsWith('/api/media/') && req.method === 'GET') {
        await this.handleGetMediaApi(req, res, url)
        return
      }

      // Chat 路由
      const chatIntake = /^\/api\/chat\/requests\/([^/]*)\/intake$/.exec(pathname)
      if (chatIntake && (req.method === 'GET' || req.method === 'POST')) {
        await this.handleChatIntakeHttp(req, res, chatIntake[1])
        return
      }
      if (pathname === '/api/chat/messages' && req.method === 'GET') {
        await this.handleGetChatMessagesApi(req, res, url)
        return
      }

      if (pathname === '/api/chat/messages' && req.method === 'POST') {
        await this.handlePostChatMessageApi(req, res)
        return
      }

      // 单条消息删除（必须在清空路由前，路径更具体）
      if (pathname.startsWith('/api/chat/messages/') && req.method === 'DELETE') {
        if (!this.chatManager) { sendJson(res, 503, { error: 'chat not ready' }); return }
        const messageId = decodeURIComponent(pathname.slice('/api/chat/messages/'.length))
        const ok = await this.chatManager.deleteMessage(messageId)
        if (!ok) { sendJson(res, 404, { error: 'message not found' }); return }
        res.writeHead(204); res.end()
        return
      }

      if (pathname === '/api/chat/messages' && req.method === 'DELETE') {
        await this.handleClearChatMessagesApi(req, res)
        return
      }

      if (pathname === '/api/chat/media-usage' && req.method === 'GET') {
        if (!this.mediaStore) { sendJson(res, 503, { error: 'media store not ready' }); return }
        sendJson(res, 200, await this.mediaStore.getUsage())
        return
      }

      if (pathname === '/api/chat/media-config' && req.method === 'PATCH') {
        if (!this.mediaStore) { sendJson(res, 503, { error: 'media store not ready' }); return }
        try {
          // readJsonBody 放 try 内：非法 JSON 也应回 400 而非 500
          const body = await this.readJsonBody<{ ttl_days?: number }>(req)
          await this.mediaStore.setConfig({ ttl_days: Number(body.ttl_days) })
          sendJson(res, 200, this.mediaStore.getConfig())
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : 'invalid ttl_days' })
        }
        return
      }

      if (pathname === '/api/chat/tasks' && req.method === 'GET') {
        // 进行中任务条 hydrate：运行中任务可能不在已加载的历史分页里，须全量列出
        sendJson(res, 200, { tasks: this.listActiveChatTaskSnapshots() })
        return
      }

      if (pathname.startsWith('/api/chat/tasks/') && req.method === 'GET') {
        const taskId = decodeURIComponent(pathname.slice('/api/chat/tasks/'.length))
        const task = this.tasks.get(taskId as TaskId)
        if (!task) {
          sendJson(res, 404, { error: 'task not found' })
          return
        }
        sendJson(res, 200, buildChatTaskSnapshot(task))
        return
      }

      // Agent LLM 需求 API
      if (pathname === '/api/agent-llm-requirements' && req.method === 'GET') {
        await this.handleGetAgentLLMRequirementsApi(req, res)
        return
      }

      // 模块配置管理 API
      if (req.method === 'GET' && pathname.match(/^\/api\/modules\/[^/]+\/config$/)) {
        const moduleId = decodePathSegment(pathname, 3)
        if (!isPathSafeSegment(moduleId)) {
          sendJson(res, 400, { error: 'Invalid module id' })
          return
        }
        const result = await this.handleGetModuleConfig({ module_id: moduleId })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(result))
        return
      }

      if (req.method === 'PUT' && pathname.match(/^\/api\/modules\/[^/]+\/config$/)) {
        const moduleId = decodePathSegment(pathname, 3)
        if (!isPathSafeSegment(moduleId)) {
          sendJson(res, 400, { error: 'Invalid module id' })
          return
        }
        const body = await this.readJsonBody<{ config: Record<string, string> }>(req)
        const result = await this.handleSetModuleConfig({
          module_id: moduleId,
          config: body.config,
        })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(result))
        return
      }

      // 模块生命周期控制 API
      if (req.method === 'POST' && pathname.match(/^\/api\/modules\/[^/]+\/start$/)) {
        const moduleId = decodePathSegment(pathname, 3)
        const result = await this.handleStartModuleAdmin({ module_id: moduleId })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(result))
        return
      }

      if (req.method === 'POST' && pathname.match(/^\/api\/modules\/[^/]+\/stop$/)) {
        const moduleId = decodePathSegment(pathname, 3)
        const body = await this.readJsonBody<{ force?: boolean }>(req)
        const result = await this.handleStopModuleAdmin({
          module_id: moduleId,
          force: body.force || false,
        })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(result))
        return
      }

      if (req.method === 'POST' && pathname.match(/^\/api\/modules\/[^/]+\/restart$/)) {
        const moduleId = decodePathSegment(pathname, 3)
        const result = await this.handleRestartModuleAdmin({ module_id: moduleId })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(result))
        return
      }

      // ── 通用 Channel onboarding（base-protocol §10）─────────────────────
      // SSE poll 走 query string token（EventSource 不支持自定义 header），其他三条走标准 Bearer
      if (req.method === 'POST' && pathname === '/api/channels/onboard/begin') {
        const body = await this.readJsonBody<{ implementation_id?: string; method_id?: string; params?: unknown }>(req).catch(() => ({} as { implementation_id?: string; method_id?: string; params?: unknown }))
        let preparedImplementation: ChannelImplementation | undefined
        if (body.implementation_id) {
          try {
            preparedImplementation = await this.channelManager.prepareOnboarding(body.implementation_id, body.method_id ?? '')
            if (preparedImplementation) this.onboardingManager.loadFromImplementations([preparedImplementation])
          } catch (error) {
            const missing = (error as { code?: string }).code === 'CHANNEL_NOT_INSTALLED'
            sendJson(res, missing ? 409 : 404, { code: missing ? 'CHANNEL_NOT_INSTALLED' : 'NOT_FOUND',
              error: missing ? '请先在模块页安装此 Channel 插件' : '未知 Channel 插件' })
            return
          }
        }
        const onboarder = this.resolveOnboarder(res, body.implementation_id, body.method_id)
        if (!onboarder) return
        if (isSlackLocalOnboarding(body.implementation_id, body.method_id)) {
          const slackParams = body.params && typeof body.params === 'object' && !Array.isArray(body.params)
            ? body.params as Record<string, unknown>
            : {}
          try { sendJson(res, 200, await this.slackOnboarding.begin(onboardingHuman, onboarder, { ...slackParams, __admin_proxy: proxyManager.getConfig() }, this.channelManager)) }
          catch (error) { this.sendSlackOnboardingError(res, error) }
        } else {
          const impl = preparedImplementation ?? (
            typeof this.channelManager?.getImplementation === 'function' && body.implementation_id
              ? this.channelManager.getImplementation(body.implementation_id)
              : undefined
          )
          const method = impl?.onboarding_methods?.find((m) => m.id === body.method_id)
          const validated = validateOnboardingParams(method?.params_schema, body.params)
          if (!validated.ok) {
            sendJson(res, 400, { code: 'invalid_params', error: validated.error })
            return
          }
          await wrapJsonHandler(res, 'onboard begin failed', () => onboarder.begin(validated.params))
        }
        return
      }
      if (req.method === 'POST' && pathname === '/api/channels/onboard/submit') {
        const body = await this.readJsonBody<{ implementation_id?: string; method_id?: string; session_id?: string; input?: { challenge_code: string } }>(req).catch(() => undefined)
        if (!body) { sendJson(res, 400, { code: 'invalid_input', error: '验证码请求格式无效' }); return }
        const onboarder = this.resolveOnboarder(res, body.implementation_id, body.method_id)
        if (!onboarder) return
        if (!onboarder.submit) { sendJson(res, 400, { code: 'method_not_supported', error: '此入口不支持验证码提交' }); return }
        try {
          if (isSlackLocalOnboarding(body.implementation_id, body.method_id)) await this.slackOnboarding.assertOwner(onboardingHuman, body.session_id ?? '')
          await onboarder.submit(body.session_id ?? '', body.input!)
          sendJson(res, 200, { accepted: true })
        } catch (error) { this.sendSlackOnboardingError(res, error) }
        return
      }
      if (req.method === 'GET' && pathname === '/api/channels/onboard/poll') {
        const implementationId = url.searchParams.get('implementation_id')
        const methodId = url.searchParams.get('method_id')
        const sessionId = url.searchParams.get('session_id')
        const onboarder = this.resolveOnboarder(res, implementationId, methodId)
        if (!onboarder) return
        if (!sessionId) {
          sendJson(res, 400, { error: 'session_id is required' })
          return
        }
        if (isSlackLocalOnboarding(implementationId, methodId)) {
          try { await this.slackOnboarding.assertOwner(onboardingHuman, sessionId) }
          catch (error) { this.sendSlackOnboardingError(res, error); return }
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        })
        let aborted = false
        req.on('close', () => { aborted = true })
        try {
          for await (const ev of onboarder.poll(sessionId)) {
            if (aborted) break
            res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`)
            if (ev.type === 'success' || ev.type === 'error') break
          }
        } catch (err) {
          const payload = JSON.stringify({ type: 'error', code: 'unknown', message: err instanceof Error ? err.message : 'poll failed' })
          res.write(`event: error\ndata: ${payload}\n\n`)
        }
        res.end()
        return
      }
      if (req.method === 'POST' && pathname === '/api/channels/onboard/finish') {
        const body = await this.readJsonBody<{ implementation_id?: string; method_id?: string; session_id?: string; name?: string; finish_params?: Record<string, unknown> }>(req)
        const onboarder = this.resolveOnboarder(res, body.implementation_id, body.method_id)
        if (!onboarder) return
        if (!body.session_id || !body.name) {
          sendJson(res, 400, { error: 'session_id and name are required' })
          return
        }
        if (isSlackLocalOnboarding(body.implementation_id, body.method_id)) {
          try { sendJson(res, 200, await this.slackOnboarding.finish(onboardingHuman, body.session_id, body.name, onboarder, this.channelManager)) }
          catch (error) { this.sendSlackOnboardingError(res, error) }
          return
        }
        await wrapJsonHandler(res, 'onboard finish failed', async () => {
          const finishResult = await onboarder.finish(body.session_id!, body.finish_params)
          const instance = await this.channelManager.createInstance({
            implementation_id: body.implementation_id!,
            name: body.name!,
            auto_start: true,
            env: finishResult.env,
          })
          const authorizedIdentity = this.normalizeAuthorizedIdentity(finishResult.authorized_identity)
          let masterFriendId: FriendId | undefined
          let masterDisplayName: string | undefined
          let pushSent = false
          if (authorizedIdentity && instance?.id) {
            const ensured = await this.ensureVerifiedOnboardingMaster(instance.id as ModuleId, authorizedIdentity)
            masterFriendId = ensured?.friend_id
            masterDisplayName = ensured?.display_name
            if (ensured && finishResult.scope_grant_url) {
              const implName = body.implementation_id && typeof this.channelManager?.getImplementation === 'function'
                ? this.channelManager.getImplementation(body.implementation_id)?.name
                : undefined
              pushSent = await this.pushOnboardingGuide(
                instance.id as ModuleId,
                authorizedIdentity.platform_user_id,
                finishResult.scope_grant_url,
                { platformName: implName },
              )
            }
          }
          return buildOnboardFinishResponse({
            finishResult: {
              ...finishResult,
              authorized_identity: authorizedIdentity,
            },
            instance: instance as unknown as { id: ModuleId } & Record<string, unknown>,
            masterFriendId,
            masterDisplayName,
            pushSent,
          })
        })
        return
      }
      if (req.method === 'POST' && pathname === '/api/channels/onboard/cancel') {
        const body = await this.readJsonBody<{ implementation_id?: string; method_id?: string; session_id?: string }>(req).catch(() => ({} as { implementation_id?: string; method_id?: string; session_id?: string }))
        if (body.implementation_id && body.method_id && body.session_id) {
          if (isSlackLocalOnboarding(body.implementation_id, body.method_id)) {
            try {
              const onboarder = this.onboardingManager.get(body.implementation_id, body.method_id)
              if (onboarder) await this.slackOnboarding.cancel(onboardingHuman, body.session_id, onboarder)
              sendJson(res, 200, { ok: true }); return
            } catch (error) { this.sendSlackOnboardingError(res, error); return }
          }
          this.onboardingManager.get(body.implementation_id, body.method_id)?.cancel(body.session_id)
        }
        sendJson(res, 200, { ok: true })
        return
      }

      // 单条删除 task（spec §4.3 后续 UI 清理辅助）。活跃 task 拒绝删
      const deleteTaskMatch = pathname.match(/^\/api\/admin\/tasks\/([^/]+)$/)
      if (deleteTaskMatch && req.method === 'DELETE') {
        await this.handleDeleteTaskApi(req, res, deleteTaskMatch[1])
        return
      }

      // Worker implementation desired config（protocol-admin §3.19.12，P6-B）。
      if (pathname === '/api/agent/worker-implementations' && req.method === 'GET') {
        await this.handleGetWorkerImplementationsApi(req, res)
        return
      }
      if (pathname === '/api/agent/worker-implementations' && req.method === 'PUT') {
        await this.handlePutWorkerImplementationsApi(req, res)
        return
      }
      // Worker implementation observed status（P6-B §6：Agent activation registry 透传）。
      if (pathname === '/api/agent/worker-implementations/status' && req.method === 'GET') {
        await this.proxyAgentRpc(res, 'list_worker_implementation_status', {})
        return
      }

      // Worker operation（§3.19.12.1）：per-action 端点。builtin 一律 400。
      const workerActionMatch = pathname.match(/^\/api\/agent\/worker-implementations\/([^/]+)\/(install|verify)$/)
      if (workerActionMatch && req.method === 'POST') {
        await this.handleWorkerActionApi(req, res, decodeURIComponent(workerActionMatch[1]), workerActionMatch[2] as 'install' | 'verify')
        return
      }
      const workerOpGetMatch = pathname.match(/^\/api\/agent\/worker-implementations\/([^/]+)\/operations\/([^/]+)$/)
      if (workerOpGetMatch && req.method === 'GET') {
        await this.handleGetWorkerOperationApi(req, res, decodeURIComponent(workerOpGetMatch[1]), decodeURIComponent(workerOpGetMatch[2]))
        return
      }
      const workerOpCancelMatch = pathname.match(/^\/api\/agent\/worker-implementations\/([^/]+)\/operations\/([^/]+)\/cancel$/)
      if (workerOpCancelMatch && req.method === 'POST') {
        await this.handleCancelWorkerOperationApi(req, res, decodeURIComponent(workerOpCancelMatch[1]), decodeURIComponent(workerOpCancelMatch[2]))
        return
      }

      // Manager 只读代理（protocol-agent-v3 §8.4/§10.3，P6-A）。子路径先于 :managerKey 匹配。
      if (pathname === '/api/agent/managers' && req.method === 'GET') {
        await this.handleListManagersApi(req, res, url)
        return
      }
      const managerInboundStatusMatch = pathname.match(/^\/api\/agent\/managers\/([^/]+)\/inbound-status$/)
      if (managerInboundStatusMatch && req.method === 'GET') {
        await this.handleGetManagerInboundStatusApi(req, res, managerInboundStatusMatch[1])
        return
      }
      const managerEpisodesMatch = pathname.match(/^\/api\/agent\/managers\/([^/]+)\/episodes$/)
      if (managerEpisodesMatch && req.method === 'GET') {
        await this.handleListManagerEpisodesApi(req, res, managerEpisodesMatch[1], url)
        return
      }
      const managerWorkboardMatch = pathname.match(/^\/api\/agent\/managers\/([^/]+)\/workboard$/)
      if (managerWorkboardMatch && req.method === 'GET') {
        await this.handleGetManagerWorkboardApi(req, res, managerWorkboardMatch[1], url)
        return
      }
      if (managerWorkboardMatch && req.method === 'PATCH') {
        await this.handleChangeManagerWorkboardApi(req, res, managerWorkboardMatch[1])
        return
      }

      // Worker 只读代理（protocol-agent-v3 §10.3）。子路径先于 :id 匹配。
      if (pathname === '/api/agent/workers' && req.method === 'GET') {
        await this.handleListWorkersApi(req, res, url)
        return
      }
      const workerTerminalMatch = pathname.match(/^\/api\/agent\/workers\/([^/]+)\/terminal$/)
      if (workerTerminalMatch && req.method === 'GET') {
        await this.handleGetWorkerTerminalApi(req, res, workerTerminalMatch[1], url)
        return
      }
      const workerTraceMatch = pathname.match(/^\/api\/agent\/workers\/([^/]+)\/trace$/)
      if (workerTraceMatch && req.method === 'GET') {
        await this.handleGetWorkerTraceApi(req, res, workerTraceMatch[1], url)
        return
      }
      const workerSubagentTraceMatch = pathname.match(/^\/api\/agent\/workers\/([^/]+)\/subagents\/([^/]+)\/trace$/)
      if (workerSubagentTraceMatch && req.method === 'GET') {
        await this.handleGetWorkerSubagentTraceApi(req, res, workerSubagentTraceMatch[1], workerSubagentTraceMatch[2], url)
        return
      }
      const workerSubagentDetailMatch = pathname.match(/^\/api\/agent\/workers\/([^/]+)\/subagents\/([^/]+)$/)
      if (workerSubagentDetailMatch && req.method === 'GET') {
        await this.handleGetWorkerSubagentDetailApi(req, res, workerSubagentDetailMatch[1], workerSubagentDetailMatch[2])
        return
      }
      const workerSubagentsMatch = pathname.match(/^\/api\/agent\/workers\/([^/]+)\/subagents$/)
      if (workerSubagentsMatch && req.method === 'GET') {
        await this.handleListWorkerSubagentsApi(req, res, workerSubagentsMatch[1], url)
        return
      }
      const workerDetailMatch = pathname.match(/^\/api\/agent\/workers\/([^/]+)$/)
      if (workerDetailMatch && req.method === 'GET') {
        await this.handleGetWorkerDetailApi(req, res, workerDetailMatch[1])
        return
      }

      // Agent Config API (simplified - no instanceId)
      if (pathname === '/api/agent/config' && req.method === 'GET') {
        await this.handleGetActiveAgentConfigApi(req, res)
        return
      }
      if (pathname === '/api/agent/config' && req.method === 'PATCH') {
        await this.handleUpdateActiveAgentConfigApi(req, res)
        return
      }

      // Bg-entity admin REST API（Plan 3 Tasks 2+3）
      if (req.method === 'GET' && pathname === '/api/bg-entities') {
        await this.handleListBgEntitiesApi(req, res)
        return
      }
      const bgEntityLogMatch = pathname.match(/^\/api\/bg-entities\/([^/]+)\/log$/)
      if (bgEntityLogMatch && req.method === 'GET') {
        await this.handleGetBgEntityLogApi(req, res, decodeURIComponent(bgEntityLogMatch[1]))
        return
      }
      const bgEntityIdMatch = pathname.match(/^\/api\/bg-entities\/([^/]+)$/)
      if (bgEntityIdMatch && req.method === 'DELETE') {
        await this.handleKillBgEntityApi(req, res, decodeURIComponent(bgEntityIdMatch[1]))
        return
      }

      // 模块管理 REST：列出模块 + 看日志 + 重启
      if (req.method === 'GET' && pathname === '/api/modules') {
        await this.handleListModulesApi(req, res)
        return
      }
      const moduleLogMatch = pathname.match(/^\/api\/modules\/([^/]+)\/log$/)
      if (moduleLogMatch && req.method === 'GET') {
        await this.handleGetModuleLogApi(req, res, decodeURIComponent(moduleLogMatch[1]), url)
        return
      }

      if (pathname.startsWith('/api/memory/') || pathname.startsWith('/api/scene-profiles')) {
        await this.requireHumanMemoryBearer(req)
      }

      // Memory v2 图谱重建：触发一次性 worker 任务全量重建记忆关联链接。
      // 必须在通用 memoryV2Router dispatch 之前——该 router 只持有 memory 模块 RPC，
      // 不能创建 admin 侧 task；重建语义是建一条 pending worker 任务。
      if (req.method === 'POST' && pathname === '/api/memory/v2/graph/rebuild') {
        await wrapJsonHandler(res, 'memory graph rebuild failed', async () => {
          this.assertIngressOpen()
          return this.handleRebuildMemoryGraph()
        })
        return
      }

      // Memory v2 REST API
      if (pathname.startsWith('/api/memory/v2/')) {
        const bodyText = req.method && ['POST', 'PATCH', 'PUT'].includes(req.method)
          ? JSON.stringify(await this.readJsonBody<unknown>(req).catch(() => ({})))
          : undefined
        const r = await this.memoryV2Router.dispatch(req.method ?? 'GET', req.url ?? '', bodyText, await this.requireHumanMemoryBearer(req))
        res.writeHead(r.status, { 'Content-Type': 'application/json' })
        if (r.status !== 204) res.end(JSON.stringify(r.body))
        else res.end()
        return
      }

      // Memory 管理 API
      if (req.method === 'GET' && pathname === '/api/memory/modules') {
        await this.handleGetMemoryModulesApi(req, res)
        return
      }

      if (req.method === 'GET' && pathname === '/api/memory/stats') {
        await this.handleGetMemoryStatsApi(req, res, url)
        return
      }

      if (req.method === 'GET' && pathname === '/api/memory/short-term') {
        await this.handleSearchShortTermApi(req, res, url)
        return
      }

      if (req.method === 'GET' && pathname.match(/^\/api\/memory\/[^/]+\/scene-profiles$/)) {
        const memoryId = pathname.split('/')[3]
        await this.handleListSceneProfilesByMemoryApi(req, res, url, memoryId)
        return
      }

      if (req.method === 'GET' && pathname.match(/^\/api\/memory\/[^/]+$/)) {
        const memoryId = pathname.split('/')[3]
        await this.handleGetMemoryApi(req, res, url, memoryId)
        return
      }

      if (req.method === 'DELETE' && pathname.match(/^\/api\/memory\/[^/]+$/)) {
        const memoryId = pathname.split('/')[3]
        await this.handleDeleteMemoryApi(req, res, url, memoryId)
        return
      }

      // Scene Profile 管理 API
      if (req.method === 'GET' && pathname === '/api/scene-profiles') {
        await this.handleListSceneProfilesApi(req, res, url)
        return
      }

      if (req.method === 'GET' && pathname.match(/^\/api\/scene-profiles\/.+$/)) {
        const key = pathname.slice('/api/scene-profiles/'.length)
        await this.handleGetSceneProfileApi(req, res, url, key)
        return
      }

      if (req.method === 'PATCH' && pathname.match(/^\/api\/scene-profiles\/.+$/)) {
        const key = pathname.slice('/api/scene-profiles/'.length)
        await this.handlePatchSceneProfileApi(req, res, url, key)
        return
      }

      if (req.method === 'DELETE' && pathname.match(/^\/api\/scene-profiles\/.+$/)) {
        const key = pathname.slice('/api/scene-profiles/'.length)
        await this.handleDeleteSceneProfileApi(req, res, url, key)
        return
      }

      // Schedule 管理路由
      if (pathname === '/api/schedules' && req.method === 'GET') {
        await this.handleListSchedulesApi(req, res, url, agentCliAuth)
        return
      }

      if (pathname === '/api/schedules' && req.method === 'POST') {
        await this.handleCreateScheduleApi(req, res, agentCliAuth)
        return
      }

      if (pathname.match(/^\/api\/schedules\/[^/]+\/trigger$/) && req.method === 'POST') {
        const id = decodeURIComponent(pathname.split('/')[3])
        await this.handleTriggerNowApi(req, res, id, agentCliAuth)
        return
      }

      if (pathname.match(/^\/api\/schedules\/[^/]+$/) && req.method === 'GET') {
        const id = decodeURIComponent(pathname.split('/')[3])
        await this.handleGetScheduleApi(req, res, id, url, agentCliAuth)
        return
      }

      if (pathname.match(/^\/api\/schedules\/[^/]+$/) && req.method === 'PATCH') {
        const id = decodeURIComponent(pathname.split('/')[3])
        await this.handleUpdateScheduleApi(req, res, id, agentCliAuth)
        return
      }

      if (pathname.match(/^\/api\/schedules\/[^/]+$/) && req.method === 'DELETE') {
        const id = decodeURIComponent(pathname.split('/')[3])
        await this.handleDeleteScheduleApi(req, res, id, agentCliAuth)
        return
      }

      // 临时交互页面反代（/tmp-pages/*）：按需拉起 server 后透明转发，不鉴权（匿名访问）。
      // 页面可用性以 meta.expires_at 为准；server 闲置退出由本入口与 agent 工具双侧复活
      //（spec 2026-07-24-tmp-page-availability-design.md）。
      // 注意：/tmp-pages/ 不以 /api/ 开头，认证拦截本就不触发。_manage 守卫在 handleTmpPageRequest 内。
      if (pathname.startsWith('/tmp-pages/')) {
        const tmpPort = parseInt(process.env.CRABOT_TMP_PAGE_PORT ?? '19099', 10)
        await handleTmpPageRequest(req, res, pathname, {
          serverScriptPath: path.join(CRABOT_HOME, 'crabot-admin', 'builtins', 'skills', 'tmp-page', 'scripts', 'server.cjs'),
          dataDir: getDataRootDir(),
          port: tmpPort,
        })
        return
      }

      // 静态文件服务（Web UI）
      // dev 模式下前端由 Vite 提供，不 serve 静态文件（可能过期）
      if (!pathname.startsWith('/api/')) {
        if (process.env.CRABOT_DEV === 'true') {
          res.writeHead(404)
          res.end('Dev mode: use Vite dev server for frontend')
          return
        }
        await this.serveStaticFile(pathname, res)
        return
      }

      // API 404
      res.writeHead(404)
      res.end(JSON.stringify({ error: 'Not found' }))
    } catch (error) {
      if (error instanceof RpcError && ['UNAUTHORIZED', 'FORBIDDEN'].includes(error.code)) {
        res.writeHead(error.code === 'UNAUTHORIZED' ? 401 : 403)
        res.end(JSON.stringify({ error: error.code }))
        return
      }
      console.error('[Admin] API error:', error)
      res.writeHead(500)
      res.end(JSON.stringify({ error: 'Internal server error' }))
    }
  }

  private async handleExecutionProtectionStatusHttp(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET')
      sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', message: '执行保护状态仅支持读取。' })
      return
    }
    if (url.search) {
      sendJson(res, 400, { code: 'INVALID_PARAMS', message: '执行保护状态读取无需查询参数。' })
      return
    }
    const status = await this.readExecutionProtectionStatus()
    if (status) {
      sendJson(res, 200, status)
      return
    }
    sendJson(res, 503, { code: 'SERVICE_UNAVAILABLE', message: '当前执行保护状态暂无法核验。' })
  }

  private async readExecutionProtectionStatus() {
    try {
      const status = await this.rpcClient.callModuleManagerSensitive('get_execution_protection_status', {}, this.config.moduleId, { timeoutMs: 4000 })
      return isExecutionProtectionStatus(status) ? status : undefined
    } catch { return undefined }
  }

  private async handleUserSandboxSettingHttp(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST')
      sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', message: '沙盒设置只接受提交请求。' })
      return
    }
    if (url.search) {
      sendJson(res, 400, { code: 'INVALID_PARAMS', message: '沙盒设置无需查询参数。' })
      return
    }
    if (!verifiedBrowserOrigin(req)) {
      sendJson(res, 403, { code: 'FORBIDDEN', message: '请在当前管理后台提交沙盒设置。' })
      return
    }
    const runtime = process.env.CRABOT_MODULE_RUNTIME_ID
    const bearer = req.headers.authorization?.slice(7)
    if (!runtime || !bearer) {
      sendJson(res, 409, { code: 'NOT_READY', message: '此安装的本机沙盒设置暂不可用。' })
      return
    }
    const lifetime = new AbortController()
    const onClose = () => lifetime.abort()
    res.once('close', onClose)
    let controller: UserSandboxSettingController | undefined
    try {
      const status = await this.rpcClient.callModuleManagerSensitive('get_execution_protection_status', {}, this.config.moduleId, { timeoutMs: 4000 })
      if (!isExecutionProtectionStatus(status) || status.deployment_mode !== 'user') {
        throw new RpcError('FORBIDDEN', '此安装的执行保护不提供设置入口。')
      }
      const body = await this.readJsonBody<unknown>(req, 1024).catch(() => {
        throw new RpcError('INVALID_PARAMS', '无法识别本次沙盒设置。')
      })
      if (this.userSandboxSettings) throw new RpcError('NOT_READY', '正在处理本机沙盒设置。')
      const call = <R>(params: AdminUserSandboxSettingParams, timeoutMs: number): Promise<R> =>
        this.rpcClient.callModuleManagerSensitive('admin_user_sandbox_setting', params, this.config.moduleId,
          { authorizationBearer: bearer, timeoutMs })
      controller = new UserSandboxSettingController({
        read: () => call<VerifiedUserSandboxSetting>({ action: 'read' }, 4000),
        confirmDisable: change => {
          if (status.user_sandbox.owner_verification !== 'available') throw new RpcError('NOT_READY', '此安装的本人验证暂不可用。')
          return call<UserSandboxOwnerConfirmation>({ action: 'confirm_disable', change }, change.expires_at - Date.now() + 1000)
        },
        save: async (change, confirmation) => {
          try { return await call<VerifiedUserSandboxSetting>({ action: 'save', change, ...(confirmation ? { confirmation } : {}) },
            change.expires_at - Date.now() + 1000) }
          catch (error) {
            if (['FORBIDDEN', 'NOT_READY', 'INVALID_PARAMS'].includes((error as { code?: string }).code ?? '')) throw error
            throw new RpcError('OUTCOME_UNKNOWN', '请重新读取沙盒设置，核实本次保存结果。')
          }
        },
      }, async challenge_id => { await call({ action: 'cancel', challenge_id }, 3000) })
      this.userSandboxSettings = controller
      const result = await controller.save(body, {
        admin_runtime_id: runtime,
        human_session: crypto.createHash('sha256').update(bearer).digest('hex'),
        signal: lifetime.signal,
        requireCurrent: async () => {
          if (this.userSandboxSettings !== controller || process.env.CRABOT_MODULE_RUNTIME_ID !== runtime
            || !(await this.verifyHumanToken(bearer)) || lifetime.signal.aborted) {
            throw new RpcError('FORBIDDEN', '当前管理会话已失效。')
          }
        },
      })
      if (!res.destroyed) sendJson(res, 200, result)
    } catch (error) {
      if (res.destroyed) return
      switch ((error as { code?: string }).code) {
        case 'INVALID_PARAMS':
          sendJson(res, 400, { code: 'INVALID_PARAMS', message: '无法识别本次沙盒设置。' })
          break
        case 'FORBIDDEN':
          sendJson(res, 403, { code: 'FORBIDDEN', message: '本次沙盒设置未取得有效授权。' })
          break
        case 'NOT_READY':
          sendJson(res, 409, { code: 'NOT_READY', message: '本次设置暂不可提交，请核验当前选择后重试。' })
          break
        case 'OUTCOME_UNKNOWN':
          sendJson(res, 409, { code: 'OUTCOME_UNKNOWN', message: '无法核对本次保存结果，请重新读取最新沙盒状态。' })
          break
        default:
          sendJson(res, 503, { code: 'SERVICE_UNAVAILABLE', message: '本机沙盒设置服务暂不可用。' })
      }
    } finally {
      if (this.userSandboxSettings === controller) this.userSandboxSettings = undefined
      res.off('close', onClose)
    }
  }

  private async handleManagedCodexApprovalHttp(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST')
      sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', message: '请从原任务提交本次决定。' })
      return
    }
    if (url.search) { sendJson(res, 400, { code: 'INVALID_PARAMS', message: '本次确认不接受查询参数。' }); return }
    if (!verifiedBrowserOrigin(req)) { sendJson(res, 403, { code: 'FORBIDDEN', message: '请在当前管理后台处理原任务。' }); return }
    const bearer = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : ''
    let dispatchedAnswer = false
    try {
      const input = await this.readJsonBody<unknown>(req, 1024).catch(() => { throw new RpcError('INVALID_PARAMS', '无法识别本次决定。') })
      const request = parseAdminManagedCodexApprovalRequest(input)
      if (!bearer || !await this.verifyHumanToken(bearer)) throw new RpcError('FORBIDDEN', '当前人类管理会话已失效。')
      dispatchedAnswer = request.operation === 'answer'
      const result = await this.rpcClient.callModuleManagerSensitive('admin_managed_codex_approval', request, this.config.moduleId,
        { authorizationBearer: bearer, timeoutMs: 85_000 })
      if (!await this.verifyHumanToken(bearer)) throw new RpcError(dispatchedAnswer ? 'OUTCOME_UNKNOWN' : 'FORBIDDEN', '当前管理会话已失效。')
      sendJson(res, 200, parseAdminManagedCodexApprovalResult(result, request))
    } catch (error) {
      if (res.destroyed) return
      const code = (error as { code?: string }).code
      if (code === 'INVALID_PARAMS') sendJson(res, 400, { code, message: '无法识别本次决定，请重新核对当前任务。' })
      else if (code === 'FORBIDDEN') sendJson(res, 403, { code, message: '原确认已失效，请重新核对当前任务。' })
      else if (code === 'CAPACITY_WAIT') sendJson(res, 409, { code, message: '原会话正在处理操作，请稍后查看。' })
      else if (code === 'NOT_READY') sendJson(res, 409, { code, message: '原受管 Codex 会话暂不可用，请查看任务及执行保护状态。' })
      else if (code === 'OUTCOME_UNKNOWN' || dispatchedAnswer) {
        sendJson(res, 409, { code: 'OUTCOME_UNKNOWN', message: '结果待核实，请查看原任务；不要重复提交该决定。' })
      } else sendJson(res, 503, { code: 'SERVICE_UNAVAILABLE', message: '原任务或管理会话暂无法核验，请查看执行保护状态。' })
    }
  }

  private async handleMcpCallStatusHttp(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET')
      sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', message: '工具调用状态仅支持读取。' })
      return
    }
    if (url.search) {
      sendJson(res, 400, { code: 'INVALID_PARAMS', message: '工具调用状态读取无需查询参数。' })
      return
    }
    try {
      const port = await this.ensureAgentPort()
      if (!port) throw new Error('Unavailable')
      const result = await this.rpcClient.callSensitive<Record<string, never>, AgentMcpCallStatusResult>(
        port, 'get_mcp_call_admission_status', {}, this.config.moduleId, { timeoutMs: 4000 })
      const revision = (await this.configMutationCoordinator.current())?.revision
      if (result && typeof result === 'object' && Object.keys(result).sort().join(',') === 'config_revision,paused_server_names'
        && Number.isSafeInteger(result.config_revision) && result.config_revision >= 0 && result.config_revision === revision
        && Array.isArray(result.paused_server_names) && result.paused_server_names.length <= 32
        && result.paused_server_names.every(name => typeof name === 'string' && name.length > 0 && name.length <= 128
          && name.trim() === name && !/[\u0000-\u001f\u007f]/u.test(name))) {
        const paused = new Set(result.paused_server_names)
        const response: McpCallStatusResult = {
          paused_server_ids: this.mcpServerManager.list().filter(entry => entry.enabled && paused.has(entry.name)).map(entry => entry.id),
        }
        sendJson(res, 200, response)
        return
      }
    } catch { this.agentPort = 0 }
    sendJson(res, 503, { code: 'SERVICE_UNAVAILABLE', message: '当前工具调用状态暂无法核验。' })
  }

  private async handleWorkspaceRelocationStatusHttp(req: IncomingMessage, res: ServerResponse, url: URL, intentId?: string): Promise<void> {
    res.setHeader('Cache-Control', 'no-store')
    if (req.method !== 'GET') { sendJson(res, 405, { code: 'WORKSPACE_METHOD_NOT_ALLOWED', message: '作业状态仅支持读取。' }); return }
    try {
      let query: WorkspaceRelocationJobQuery
      try {
        if (url.search) throw new Error('Unexpected query fields')
        query = parseWorkspaceRelocationJobQuery(intentId === undefined ? {} : { intent_id: decodeURIComponent(intentId) })
      } catch { sendJson(res, 400, { code: 'INVALID_PARAMS', message: '作业编号无效。' }); return }
      const result = WorkspaceRelocationStatusResultSchema.safeParse(await this.rpcClient.callModuleManagerSensitive(
        'get_workspace_relocation_status', query, this.config.moduleId, { authorizationBearer: req.headers.authorization!.slice(7), timeoutMs: 30_000 }))
      if (!result.success || query.intent_id && result.data.job && result.data.job.intent_id !== query.intent_id) {
        throw new RpcError('SERVICE_UNAVAILABLE', 'Workspace job observation unavailable')
      }
      sendJson(res, 200, result.data)
    } catch (error) {
      const code = (error as { code?: string }).code
      let status = 503
      if (code === 'UNAUTHORIZED') status = 401
      else if (code === 'FORBIDDEN') status = 403
      else if (code === 'INVALID_PARAMS') status = 400
      sendJson(res, status, { code: status === 503 ? 'SERVICE_UNAVAILABLE' : code, message: '当前作业状态暂时无法核实，请稍后查看；未重发任何作业。' })
    }
  }

  /** Recovery control remains available while the original file-admission fence is closed. */
  private async handleWorkspaceRelocationRecoveryHttp(req: IncomingMessage, res: ServerResponse, url: URL, intentId?: string): Promise<void> {
    res.setHeader('Cache-Control', 'no-store')
    const preview = intentId !== undefined
    if (req.method !== (preview ? 'GET' : 'POST')) { sendJson(res, 405, { code: 'WORKSPACE_METHOD_NOT_ALLOWED', message: '恢复入口方法无效。' }); return }
    try {
      if (url.search) throw new RpcError('INVALID_PARAMS', 'Unexpected query fields')
      const input = preview ? parseWorkspaceRelocationJobQuery({ intent_id: intentId })
        : parseWorkspaceRelocationRecoveryStartRequest(await this.readJsonBody(req, 65536).catch(() => { throw new RpcError('INVALID_PARAMS', 'Invalid JSON') }))
      const raw = await this.rpcClient.callModuleManagerSensitive(preview ? 'preview_workspace_relocation_recovery' : 'start_workspace_relocation_recovery', input,
        this.config.moduleId, { authorizationBearer: req.headers.authorization!.slice(7), timeoutMs: preview ? 30_000 : 120_000 })
      if (preview) {
        const result = WorkspaceRelocationRecoveryPreviewResultSchema.safeParse(raw)
        if (!result.success || result.data.recovery && result.data.recovery.intent_id !== input.intent_id) throw new RpcError('SERVICE_UNAVAILABLE', 'Recovery offer unavailable')
        sendJson(res, 200, result.data)
      } else {
        const result = WorkspaceRelocationRecoveryAcceptedSchema.safeParse(raw)
        if (!result.success || result.data.intent_id !== input.intent_id || result.data.recovery_id !== ('recovery_id' in input ? input.recovery_id : undefined)) throw new RpcError('SERVICE_UNAVAILABLE', 'Recovery receipt unavailable')
        sendJson(res, 202, result.data)
      }
    } catch (error) {
      const code = (error as { code?: string }).code
      const status = code === 'UNAUTHORIZED' ? 401 : code === 'FORBIDDEN' ? 403 : code === 'INVALID_PARAMS' ? 400 : 503
      sendJson(res, status, { code: status === 503 ? 'SERVICE_UNAVAILABLE' : code,
        message: '恢复结果尚未核实，请保留原作业编号并查询进度；未自动重发。' })
    }
  }

  /** Management handoff: this handler must not await its own file-admission drain. */
  private async handleWorkspaceRelocationStartHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('Cache-Control', 'no-store')
    if (req.method !== 'POST') { sendJson(res, 405, { code: 'WORKSPACE_METHOD_NOT_ALLOWED', message: '迁移确认仅支持 POST。' }); return }
    const admit = () => {
      if (this.workspaceWebAccess().isClosed()) throw new RpcError('WORKSPACE_MAINTENANCE', '工作区维护尚未结束。')
      assertWorkspaceExecutionAllowed(path.resolve(this.adminConfig.data_dir, '..'))
    }
    try {
      admit()
      let input: VerifyWorkspaceRelocationStartParams
      try { input = parseWorkspaceRelocationStartRequest(await this.readJsonBody(req, 65536)) }
      catch { sendJson(res, 400, { code: 'INVALID_PARAMS', message: '请重新预检并明确确认本次迁移。' }); return }
      admit()
      const result = WorkspaceRelocationStartResultSchema.safeParse(await this.rpcClient.callModuleManagerSensitive(
        'start_workspace_relocation', input, this.config.moduleId, { authorizationBearer: req.headers.authorization!.slice(7), timeoutMs: 120_000 }))
      if (!result.success || 'accepted' in result.data && result.data.intent_id !== input.intent_id) {
        throw new RpcError('SERVICE_UNAVAILABLE', '迁移接纳回执无法核实。')
      }
      sendJson(res, 'accepted' in result.data ? 202 : 200, result.data)
    } catch (error) {
      const code = (error as { code?: string }).code
      const statuses: Record<string, number> = { UNAUTHORIZED: 401, FORBIDDEN: 403, INVALID_PARAMS: 400,
        WORKSPACE_INVALID_REQUEST: 400, WORKSPACE_DIRECTORY_CONFLICT: 409, WORKSPACE_REVISION_CONFLICT: 409,
        WORKSPACE_RELOCATION_BLOCKED: 409, WORKSPACE_MAINTENANCE: 503 }
      const status = code && Object.prototype.hasOwnProperty.call(statuses, code) ? statuses[code] : undefined
      sendJson(res, status ?? 503, { code: status === undefined ? 'SERVICE_UNAVAILABLE' : code,
        message: code === 'UNAUTHORIZED' ? '请重新登录后查询原作业。' : code === 'WORKSPACE_MAINTENANCE' ? '工作区正在维护，请查看原作业。' : '本次迁移尚未确认，请保留作业编号并查看当前状态；未自动重发。' })
    }
  }

  private async serveStaticFile(pathname: string, res: ServerResponse): Promise<void> {
    const webDir = path.join(__dirname, '../dist/web')
    let filePath = path.join(webDir, pathname)

    // 防止路径遍历
    if (!filePath.startsWith(webDir)) {
      res.writeHead(403)
      res.end('Forbidden')
      return
    }

    try {
      const stat = await fs.stat(filePath)
      if (stat.isFile()) {
        const content = await fs.readFile(filePath)
        const ext = path.extname(filePath).toLowerCase()
        const contentTypes: Record<string, string> = {
          '.html': 'text/html; charset=utf-8',
          '.js': 'application/javascript; charset=utf-8',
          '.css': 'text/css; charset=utf-8',
          '.json': 'application/json; charset=utf-8',
          '.png': 'image/png',
          '.jpg': 'image/jpeg',
          '.svg': 'image/svg+xml',
          '.ico': 'image/x-icon',
          '.woff': 'font/woff',
          '.woff2': 'font/woff2',
        }
        // SPA cache 策略：hashed assets（/assets/*-<hash>.*）immutable 长 cache；
        // 其他（含 index.html）no-cache 强制 revalidate，避免浏览器 heuristic cache
        // 卡住旧 index.html → 引用旧 hash 资源 → 用户看不到新版。
        const isHashedAsset = /^\/assets\/.+-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/.test(pathname)
        const cacheControl = isHashedAsset
          ? 'public, max-age=31536000, immutable'
          : 'no-cache, must-revalidate'
        res.writeHead(200, {
          'Content-Type': contentTypes[ext] || 'application/octet-stream',
          'Cache-Control': cacheControl,
        })
        res.end(content)
        return
      }
    } catch {
      // 文件不存在，继续
    }

    // SPA 回退：返回 index.html
    try {
      const indexPath = path.join(webDir, 'index.html')
      const content = await fs.readFile(indexPath)
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache, must-revalidate',
      })
      res.end(content)
    } catch {
      res.writeHead(404)
      res.end('Web UI not found. Run "npm run build:web" in crabot-admin to build it.')
    }
  }

  private sendSlackOnboardingError(res: ServerResponse, error: unknown): void {
    const value = error as { status?: number; code?: string; message?: string }
    const codes = ['invalid_input', 'session_not_found', 'session_busy', 'session_completed', 'method_not_supported', 'forbidden', 'unknown']
    if ((error instanceof SlackOnboardingHttpError || codes.includes(value?.code ?? '')) && [400, 403, 404, 409, 500].includes(value.status ?? 0)) {
      sendJson(res, value.status!, { code: value.code, error: value.message })
    } else sendJson(res, 500, { code: 'unknown', error: 'Slack 授权操作失败，请检查当前网络/代理及本机权限后重试' })
  }

  private resolveOnboarder(
    res: ServerResponse,
    implementationId: string | null | undefined,
    methodId: string | null | undefined,
  ): Onboarder | null {
    if (!implementationId || !methodId) {
      sendJson(res, 400, { error: 'implementation_id and method_id are required' })
      return null
    }
    const onboarder = this.onboardingManager.get(implementationId, methodId)
    if (!onboarder) {
      sendJson(res, 404, { error: `onboarder not found: ${implementationId}:${methodId}` })
      return null
    }
    return onboarder
  }

  private async readJsonBody<T>(req: IncomingMessage, maxBytes = 10 * 1024 * 1024): Promise<T> {
    return new Promise((resolve, reject) => {
      let body = ''
      let size = 0
      req.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > maxBytes) {
          req.destroy()
          reject(new Error(`Request body too large (max ${maxBytes} bytes)`))
          return
        }
        body += chunk
      })
      req.on('end', () => {
        try {
          resolve(JSON.parse(body) as T)
        } catch (e) {
          reject(new Error('Invalid JSON'))
        }
      })
      req.on('error', reject)
    })
  }

  // ============================================================================
  // 认证 API
  // ============================================================================

  private async verifyAuthenticatedToken(token: string): Promise<JwtPayload | null> {
    const payload = verifyJwt(token, this.jwtSecret)
    if (!payload) return null
    // Only the new desktop claim enters this branch. Legacy internal/password
    // tokens continue through the original verifier with its unchanged epoch rules.
    if (payload.desktop === undefined) return verifyJwtWithEpoch(token, this.jwtSecret, this.adminConfig.data_dir)
    if (payload.sub !== 'admin' || payload.agent_cli || !this.desktopSessions?.validate(payload.desktop, payload.exp)) return null
    const cred = await readCredentials(this.adminConfig.data_dir)
    return payload.e === (cred?.token_epoch ?? 0) ? payload : null
  }

  private async verifyHumanToken(token: string): Promise<JwtPayload | null> {
    const payload = await this.verifyAuthenticatedToken(token)
    return payload?.sub === 'admin' && !payload.agent_cli ? payload : null
  }

  private async currentSystemChatLogin(grant: SystemChatLogin): Promise<boolean> {
    if (!this.systemExecutionTurns || grant.instance_id !== process.env.CRABOT_INSTANCE_ID || grant.exp * 1000 <= Date.now()) return false
    const cred = await readCredentials(this.adminConfig.data_dir)
    if (grant.desktop) return grant.epoch === (cred?.token_epoch ?? 0) && this.desktopSessions?.validate(grant.desktop, grant.exp) === true
    return !!cred && cred.token_epoch === grant.epoch
  }

  private async handleVerifyManagedCodexHuman(params: VerifyManagedCodexHumanParams, context?: RpcHandlerContext): Promise<VerifyManagedCodexHumanResult> {
    return this.verifyCurrentHumanLogin(params, context)
  }

  private async handleVerifyUserSandboxHuman(params: VerifyUserSandboxHumanParams, context?: RpcHandlerContext): Promise<VerifyUserSandboxHumanResult> {
    if (params && typeof params === 'object' && !Array.isArray(params) && Object.keys(params).join(',') === 'challenge_id') {
      if (!isUserSandboxChallengeId(params.challenge_id)) throw new RpcError('INVALID_PARAMS', '无法识别本次沙盒设置挑战。')
      const login = await this.verifyCurrentHumanLogin({}, context)
      if (!this.userSandboxSettings?.isLiveChallenge(params.challenge_id, login.human_session, process.env.CRABOT_MODULE_RUNTIME_ID)) {
        throw new RpcError('FORBIDDEN', '原沙盒设置请求已失效。')
      }
      return login
    }
    return this.verifyCurrentHumanLogin(params as Record<string, never>, context)
  }

  /** Read-only login identity; each caller retains its own task or setting authority. */
  private async verifyCurrentHumanLogin(params: Record<string, never>, context?: RpcHandlerContext): Promise<{ verified: true; human_session: string }> {
    if (!params || typeof params !== 'object' || Array.isArray(params) || Object.keys(params).length !== 0) {
      throw new RpcError('INVALID_PARAMS', '人类会话核验不接受业务参数。')
    }
    const bearer = context?.authorizationBearer
    if (!bearer || !await this.verifyHumanToken(bearer)) throw new RpcError('FORBIDDEN', '当前人类管理会话已失效。')
    return { verified: true, human_session: crypto.createHash('sha256').update(bearer).digest('hex') }
  }

  private async handleVerifyWorkspaceRelocationJobQuery(
    params: WorkspaceRelocationJobQuery, context?: RpcHandlerContext,
  ): Promise<VerifyWorkspaceRelocationJobQueryResult> {
    const snapshot = params && typeof params === 'object' && !Array.isArray(params) ? Object.freeze({ ...params }) : params
    const bearer = context?.authorizationBearer
    if (!bearer || !await this.verifyHumanToken(bearer)) {
      throw new RpcError(this.isNonHumanToken(bearer) ? 'FORBIDDEN' : 'UNAUTHORIZED', 'Human Admin credential required')
    }
    return { verified: true, ...parseWorkspaceRelocationJobQuery(snapshot) }
  }

  private async handleVerifyWorkspaceRelocationStart(
    params: VerifyWorkspaceRelocationStartParams, context?: RpcHandlerContext,
  ): Promise<VerifyWorkspaceRelocationStartResult> {
    const snapshot = params && typeof params === 'object' && !Array.isArray(params) ? Object.freeze({ ...params }) : params
    const bearer = context?.authorizationBearer
    if (!bearer || !await this.verifyHumanToken(bearer)) {
      throw new RpcError(this.isNonHumanToken(bearer) ? 'FORBIDDEN' : 'UNAUTHORIZED', 'Human Admin credential required')
    }
    return { verified: true, ...parseWorkspaceRelocationStartRequest(snapshot) }
  }

  private async handleVerifyWorkspaceRelocationRecoveryRequest(
    params: VerifyWorkspaceRelocationRecoveryRequestParams, context?: RpcHandlerContext,
  ): Promise<VerifyWorkspaceRelocationRecoveryRequestResult> {
    const bearer = context?.authorizationBearer
    if (!bearer || !await this.verifyHumanToken(bearer)) {
      throw new RpcError(this.isNonHumanToken(bearer) ? 'FORBIDDEN' : 'UNAUTHORIZED', 'Human Admin credential required')
    }
    return verifyWorkspaceRecoveryAdmin({ dataDir: path.resolve(this.adminConfig.data_dir, '..'),
      moduleManagerPort: this.rpcClient.moduleManagerTargetPort, modulePort: this.config.port,
      runtimeIdentity: () => ({ instance_id: process.env.CRABOT_INSTANCE_ID, module_id: this.config.moduleId, runtime_id: process.env.CRABOT_MODULE_RUNTIME_ID }) }, params, bearer)
  }

  private async handleVerifyWorkspaceRelocationRequest(
    params: VerifyWorkspaceRelocationRequestParams, context?: RpcHandlerContext,
  ): Promise<VerifyWorkspaceRelocationRequestResult> {
    return { verified: true, ...await this.requireHumanWorkspaceRelocationIntent(params, context) }
  }

  private async handleQuiesceWorkspaceRelocationWeb(
    params: QuiesceWorkspaceRelocationWebParams, context?: RpcHandlerContext,
  ): Promise<QuiesceWorkspaceRelocationWebResult> {
    const proof = await this.requireHumanWorkspaceRelocationIntent(params, context)
    try {
      await this.quiesceWorkspaceWebAccess()
      const { readWorkspaceRelocationIntent } = require('../../scripts/lib/workspace-relocation-intent.mjs')
      const intent = readWorkspaceRelocationIntent(path.resolve(this.adminConfig.data_dir, '..'))
      if (!intent || intent.id !== proof.intent_id || sha256CanonicalJson(intent) !== proof.intent_sha256) throw new Error('Original workspace intent changed')
      return { quiesced: true, ...proof }
    } catch { throw new RpcError('SERVICE_UNAVAILABLE', '管理面请求或文件句柄收口无法核实，已保留原维护保护。') }
  }

  /** Same human and fixed-intent assertion; actions keep their own side effects and result types. */
  private async requireHumanWorkspaceRelocationIntent(
    params: VerifyWorkspaceRelocationRequestParams, context?: RpcHandlerContext,
  ): Promise<VerifyWorkspaceRelocationRequestParams> {
    params = params && typeof params === 'object' && !Array.isArray(params) ? Object.freeze({ ...params }) : params
    const bearer = context?.authorizationBearer
    if (!bearer || !await this.verifyHumanToken(bearer)) {
      throw new RpcError(this.isNonHumanToken(bearer) ? 'FORBIDDEN' : 'UNAUTHORIZED', 'Human Admin credential required')
    }
    if (!params || typeof params !== 'object' || Array.isArray(params) || Object.keys(params).length !== 2
      || !Object.keys(params).every(key => key === 'intent_id' || key === 'intent_sha256')
      || typeof params.intent_id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(params.intent_id)
      || typeof params.intent_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(params.intent_sha256)) {
      throw new RpcError('INVALID_PARAMS', 'Invalid workspace relocation request')
    }
    let intent: { id: string } | null, fingerprint: string | undefined
    try {
      const { readWorkspaceRelocationIntent } = require('../../scripts/lib/workspace-relocation-intent.mjs')
      intent = readWorkspaceRelocationIntent(path.resolve(this.adminConfig.data_dir, '..'))
      if (intent) fingerprint = sha256CanonicalJson(intent)
    } catch { throw new RpcError('SERVICE_UNAVAILABLE', 'Workspace relocation record is unavailable') }
    if (!intent || !fingerprint) throw new RpcError('SERVICE_UNAVAILABLE', 'Workspace relocation record is unavailable')
    if (intent.id !== params.intent_id || fingerprint !== params.intent_sha256) {
      throw new RpcError('FORBIDDEN', 'Workspace relocation request does not match the fixed intent')
    }
    return { intent_id: intent.id, intent_sha256: fingerprint }
  }

  private isNonHumanToken(token: string | undefined): boolean {
    // Denial classification only: this method never grants or forwards authority.
    if (!token) return false
    const payload = verifyJwt(token, this.jwtSecret)
    return !!payload && (payload.sub !== 'admin' || !!payload.agent_cli)
  }

  private async handleLogin(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await this.readJsonBody<LoginRequest>(req)

    const cred = await readCredentials(this.adminConfig.data_dir)
    if (!cred) {
      res.writeHead(503)
      res.end(JSON.stringify({
        error: AdminErrorCode.SERVER_NOT_INITIALIZED,
        message: 'Admin password not configured. Run `crabot start` once on the terminal.',
      }))
      return
    }

    const ok = await verifyPassword(body.password, cred)
    if (!ok) {
      res.writeHead(401)
      res.end(JSON.stringify({
        error: AdminErrorCode.INVALID_PASSWORD,
        message: 'Invalid password',
      }))
      return
    }

    const now = Math.floor(Date.now() / 1000)
    const payload: JwtPayload = {
      sub: 'admin',
      iat: now,
      exp: now + this.adminConfig.token_ttl,
      e: cred.token_epoch,
    }
    const token = signJwt(payload, this.jwtSecret)

    const response: LoginResponse = {
      token,
      expires_at: new Date(payload.exp * 1000).toISOString(),
      is_temp: cred.is_temp,
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(response))
  }

  private async handleGetMe(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // 鉴权已在 dispatcher 拦截（API 前置）；此处只读 credentials.json
    const cred = await readCredentials(this.adminConfig.data_dir)
    const token = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : ''
    const human = await this.verifyHumanToken(token)
    if (!human) { sendJson(res, 403, { error: 'Human Admin credential required' }); return }
    if (!cred && !human.desktop) {
      res.writeHead(503)
      res.end(JSON.stringify({ error: AdminErrorCode.SERVER_NOT_INITIALIZED }))
      return
    }
    const body: MeResponse = { is_temp: cred?.is_temp ?? false, password_configured: !!cred, auth_method: human.desktop ? 'desktop' : 'password' }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(body))
  }

  private async handleChangePassword(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // 拦截器已校验 JWT；这里再读一次 payload 以判断 sub
    const authHeader = req.headers.authorization
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null
    if (!token) {
      res.writeHead(401)
      res.end(JSON.stringify({ error: 'Unauthorized' }))
      return
    }
    const payload = await this.verifyHumanToken(token)
    if (!payload) {
      res.writeHead(403)
      res.end(JSON.stringify({ error: 'Forbidden', message: 'internal-token cannot change human password' }))
      return
    }

    const body = await this.readJsonBody<ChangePasswordRequest>(req)
    if (typeof body.new_password !== 'string' || body.new_password.length < 4) {
      res.writeHead(400)
      res.end(JSON.stringify({
        error: AdminErrorCode.INVALID_PASSWORD,
        message: 'New password must be at least 4 characters.',
      }))
      return
    }

    const cred = await readCredentials(this.adminConfig.data_dir)
    if (!cred) {
      if (payload.desktop) {
        const created = await createCredentialsIfAbsent(this.adminConfig.data_dir,
          await newCredentialsFromPassword(body.new_password, { is_temp: false, changed_via: 'ui' }))
        if (!created) { sendJson(res, 409, { error: 'Browser password was configured concurrently; refresh before changing it' }); return }
        sendJson(res, 200, {})
        return
      }
      res.writeHead(503)
      res.end(JSON.stringify({ error: AdminErrorCode.SERVER_NOT_INITIALIZED }))
      return
    }

    if (cred.is_temp) {
      if (body.old_password !== undefined) {
        const ok = await verifyPassword(body.old_password, cred)
        if (!ok) {
          res.writeHead(401)
          res.end(JSON.stringify({ error: AdminErrorCode.INVALID_OLD_PASSWORD }))
          return
        }
      }
    } else {
      if (typeof body.old_password !== 'string') {
        res.writeHead(400)
        res.end(JSON.stringify({ error: AdminErrorCode.OLD_PASSWORD_REQUIRED }))
        return
      }
      const ok = await verifyPassword(body.old_password, cred)
      if (!ok) {
        res.writeHead(401)
        res.end(JSON.stringify({ error: AdminErrorCode.INVALID_OLD_PASSWORD }))
        return
      }
    }

    const newCred = await rotateCredentials(cred, body.new_password, 'ui')
    await writeCredentials(this.adminConfig.data_dir, newCred)
    res.writeHead(200)
    res.end(JSON.stringify({}))
  }

  // ============================================================================
  // Friend REST API
  // ============================================================================

  private async handleListFriendsApi(
    _req: IncomingMessage,
    res: ServerResponse,
    url: URL
  ): Promise<void> {
    const permission = url.searchParams.get('permission') as FriendPermission | null
    const search = url.searchParams.get('search') ?? undefined
    const page = parseInt(url.searchParams.get('page') ?? '1', 10)
    const pageSize = parseInt(url.searchParams.get('page_size') ?? '20', 10)

    let friends = Array.from(this.friends.values())

    // 过滤
    if (permission) {
      friends = friends.filter((f) => f.permission === permission)
    }
    if (search) {
      const searchLower = search.toLowerCase()
      friends = friends.filter((f) =>
        f.display_name.toLowerCase().includes(searchLower)
      )
    }

    // 分页
    const total = friends.length
    const totalPages = Math.ceil(total / pageSize)
    const offset = (page - 1) * pageSize
    friends = friends.slice(offset, offset + pageSize)

    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      items: friends,
      pagination: {
        page,
        page_size: pageSize,
        total_items: total,
        total_pages: totalPages,
      },
    }))
  }

  private async handleCreateFriendApi(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await this.readJsonBody<CreateFriendParams>(_req)

    try {
      const result = this.handleCreateFriend(body)
      await this.saveData()

      res.writeHead(201, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(result))
    } catch (error) {
      if (error instanceof Error) {
        if (error.message.includes('master already exists')) {
          res.writeHead(400)
          res.end(JSON.stringify({
            error: AdminErrorCode.MASTER_ALREADY_EXISTS,
            message: error.message,
          }))
          return
        }
        if (error.message.includes('Channel identity already in use')) {
          res.writeHead(409)
          res.end(JSON.stringify({
            error: AdminErrorCode.CHANNEL_IDENTITY_IN_USE,
            message: error.message,
          }))
          return
        }
      }
      throw error
    }
  }

  private async handleGetFriendApi(_req: IncomingMessage, res: ServerResponse, friendId: string): Promise<void> {
    try {
      const result = await this.handleGetFriend({ friend_id: friendId })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(result))
    } catch (error) {
      if (error instanceof Error && error.message === 'Friend not found') {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Friend not found' }))
        return
      }
      throw error
    }
  }

  private async handleUpdateFriendApi(req: IncomingMessage, res: ServerResponse, friendId: string): Promise<void> {
    const body = await this.readJsonBody<Partial<UpdateFriendParams>>(req)
    try {
      const result = await this.handleUpdateFriend({ ...body, friend_id: friendId })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(result))
    } catch (error) {
      if (error instanceof Error && error.message === 'Friend not found') {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Friend not found' }))
        return
      }
      throw error
    }
  }

  private async handleDeleteFriendApi(_req: IncomingMessage, res: ServerResponse, friendId: string): Promise<void> {
    try {
      const result = await this.handleDeleteFriend({ friend_id: friendId })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(result))
    } catch (error) {
      if (error instanceof Error) {
        if (error.message === 'Friend not found') {
          res.writeHead(404, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'Friend not found' }))
          return
        }
        if (error.message === 'Cannot delete master friend') {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: AdminErrorCode.CANNOT_DELETE_MASTER, message: error.message }))
          return
        }
      }
      throw error
    }
  }

  private async handleLinkChannelIdentityApi(req: IncomingMessage, res: ServerResponse, friendId: string): Promise<void> {
    const body = await this.readJsonBody<{ channel_identity: ChannelIdentity }>(req)
    try {
      const result = await this.handleLinkChannelIdentity({
        friend_id: friendId,
        channel_identity: body.channel_identity,
      })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(result))
    } catch (error) {
      if (error instanceof Error && error.message === 'Channel identity already in use') {
        res.writeHead(409, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: AdminErrorCode.CHANNEL_IDENTITY_IN_USE, message: error.message }))
        return
      }
      throw error
    }
  }

  private async handleUnlinkChannelIdentityApi(
    _req: IncomingMessage, res: ServerResponse,
    friendId: string, channelId: string, platformUserId: string
  ): Promise<void> {
    try {
      const result = await this.handleUnlinkChannelIdentity({
        friend_id: friendId,
        channel_id: channelId,
        platform_user_id: platformUserId,
      })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(result))
    } catch (error) {
      if (error instanceof Error) {
        if (error.message === 'Friend not found') {
          res.writeHead(404, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'Friend not found' }))
          return
        }
        if (error.message === 'Channel identity not found') {
          res.writeHead(404, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'Channel identity not found' }))
          return
        }
      }
      throw error
    }
  }

  private async handleListPendingMessagesApi(_req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const channelId = url.searchParams.get('channel_id') || undefined
    const page = parseInt(url.searchParams.get('page') ?? '1', 10)
    const pageSize = parseInt(url.searchParams.get('page_size') ?? '20', 10)

    const result = await this.handleListPendingMessages({
      channel_id: channelId,
      pagination: { page, page_size: pageSize },
    })
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(result))
  }

  private async handleApprovePendingMessageApi(req: IncomingMessage, res: ServerResponse, msgId: string): Promise<void> {
    const body = await this.readJsonBody<{ display_name: string; permission_template_id: string }>(req)
    try {
      const result = await this.handleApprovePendingMessage({
        pending_message_id: msgId,
        display_name: body.display_name,
        permission_template_id: body.permission_template_id,
      })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(result))
    } catch (error) {
      if (error instanceof Error && error.message === 'Pending message not found') {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Pending message not found' }))
        return
      }
      throw error
    }
  }

  private async handleRejectPendingMessageApi(_req: IncomingMessage, res: ServerResponse, msgId: string): Promise<void> {
    try {
      const result = await this.handleRejectPendingMessage({ pending_message_id: msgId })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(result))
    } catch (error) {
      if (error instanceof Error && error.message === 'Pending message not found') {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Pending message not found' }))
        return
      }
      throw error
    }
  }

  private async handleListDialogObjectFriendsApi(res: ServerResponse): Promise<void> {
    const items = projectFriendDialogObjects(this.friends.values())
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ items }))
  }

  private async handleListDialogObjectApplicationsApi(res: ServerResponse): Promise<void> {
    const items = projectApplicationDialogObjects(this.pendingMessages.values())
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ items }))
  }

  private async handleAssignDialogObjectApplicationFriendApi(
    req: IncomingMessage,
    res: ServerResponse,
    applicationId: string
  ): Promise<void> {
    const body = await this.readJsonBody<{ friend_id: FriendId }>(req)

    try {
      const result = await this.handleAssignDialogObjectApplicationFriend({
        pending_message_id: applicationId,
        friend_id: body.friend_id,
      })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(result))
    } catch (error) {
      this.writeDialogObjectApplicationActionError(res, error)
    }
  }

  private async handleCreateDialogObjectApplicationFriendApi(
    req: IncomingMessage,
    res: ServerResponse,
    applicationId: string
  ): Promise<void> {
    const body = await this.readJsonBody<{
      display_name: string
      permission_template_id?: string
    }>(req)

    try {
      const result = await this.handleCreateDialogObjectApplicationFriend({
        pending_message_id: applicationId,
        display_name: body.display_name,
        permission_template_id: body.permission_template_id,
      })
      res.writeHead(201, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(result))
    } catch (error) {
      this.writeDialogObjectApplicationActionError(res, error)
    }
  }

  private async handleLinkDialogObjectApplicationMasterApi(
    _req: IncomingMessage,
    res: ServerResponse,
    applicationId: string
  ): Promise<void> {
    try {
      const result = await this.handleLinkDialogObjectApplicationMaster({
        pending_message_id: applicationId,
      })
      res.writeHead(result.created ? 201 : 200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ friend: result.friend }))
    } catch (error) {
      this.writeDialogObjectApplicationActionError(res, error)
    }
  }

  private async handleRejectDialogObjectApplicationApi(
    _req: IncomingMessage,
    res: ServerResponse,
    applicationId: string
  ): Promise<void> {
    try {
      const result = await this.handleRejectDialogObjectApplication({ pending_message_id: applicationId })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(result))
    } catch (error) {
      this.writeDialogObjectApplicationActionError(res, error)
    }
  }

  private async handleListDialogObjectPrivatePoolApi(res: ServerResponse): Promise<void> {
    const sessions = await this.fetchChannelSessionsForDialogObjects('private')
    const items = projectPrivatePoolDialogObjects({
      friends: this.friends.values(),
      pendingMessages: this.pendingMessages.values(),
      sessions,
      sessionConfigs: this.sessionConfigs,
    })

    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ items }))
  }

  private async handleAssignPrivatePoolFriendApi(
    req: IncomingMessage,
    res: ServerResponse,
    sessionId: string
  ): Promise<void> {
    const body = await this.readJsonBody<{ channel_id: ModuleId; friend_id: FriendId }>(req)

    try {
      const result = await this.handleAssignPrivatePoolFriend({
        session_id: sessionId,
        channel_id: body.channel_id,
        friend_id: body.friend_id,
      })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(result))
    } catch (error) {
      if (error instanceof Error) {
        if (error.message === 'Friend not found') {
          res.writeHead(404, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: error.message }))
          return
        }
        if (error.message === 'Channel module not found' || error.message === 'Session not found') {
          res.writeHead(404, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: error.message }))
          return
        }
        if (error.message === 'Channel identity already in use') {
          res.writeHead(409, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: AdminErrorCode.CHANNEL_IDENTITY_IN_USE, message: error.message }))
          return
        }
        if (
          error.message === 'Session channel mismatch' ||
          error.message === 'Session is not private' ||
          error.message === 'Private session has no participants' ||
          error.message === 'Private session identity is ambiguous'
        ) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: error.message }))
          return
        }
      }
      throw error
    }
  }

  private async handleCreatePrivatePoolFriendApi(
    req: IncomingMessage,
    res: ServerResponse,
    sessionId: string
  ): Promise<void> {
    const body = await this.readJsonBody<{
      channel_id: ModuleId
      display_name: string
      permission_template_id?: string
    }>(req)

    try {
      const result = await this.handleCreatePrivatePoolFriend({
        session_id: sessionId,
        channel_id: body.channel_id,
        display_name: body.display_name,
        permission_template_id: body.permission_template_id,
      })
      res.writeHead(201, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(result))
    } catch (error) {
      if (error instanceof Error) {
        if (error.message === 'Channel module not found' || error.message === 'Session not found') {
          res.writeHead(404, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: error.message }))
          return
        }
        if (error.message.startsWith('Channel identity already in use')) {
          res.writeHead(409, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: AdminErrorCode.CHANNEL_IDENTITY_IN_USE, message: error.message }))
          return
        }
        if (
          error.message === 'Session channel mismatch' ||
          error.message === 'Session is not private' ||
          error.message === 'Private session has no participants' ||
          error.message === 'Private session identity is ambiguous'
        ) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: error.message }))
          return
        }
      }
      throw error
    }
  }

  private async handleListDialogObjectGroupsApi(res: ServerResponse): Promise<void> {
    const sessions = await this.fetchChannelSessionsForDialogObjects('group')
    const channelPlatforms = new Map<string, string>()
    for (const inst of this.channelManager.listInstances({ page: 1, page_size: Number.MAX_SAFE_INTEGER }).items) {
      channelPlatforms.set(inst.id, inst.platform)
    }
    const items = projectGroupDialogObjects({
      friends: this.friends.values(),
      sessions,
      sessionConfigs: this.sessionConfigs,
      channelPlatforms,
    })

    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ items }))
  }

  /**
   * 手动触发 channel 的 backfill_history RPC 把指定群历史拉到本地。
   * body 需要带 channel_id 才能定位到正确的 channel module；可选 max_count / after / before。
   */
  private async handleBackfillGroupHistoryApi(
    req: IncomingMessage,
    res: ServerResponse,
    sessionId: string,
  ): Promise<void> {
    const body = await this.readJsonBody<{
      channel_id?: string
      max_count?: number
      after?: string
      before?: string
    }>(req)
    const channelId = body.channel_id?.trim()
    if (!channelId) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'channel_id is required' }))
      return
    }

    try {
      const modules = await this.rpcClient.resolve(
        { module_id: channelId },
        this.config.moduleId,
      )
      if (modules.length === 0) {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: `Channel module not resolvable: ${channelId}` }))
        return
      }

      const channelPort = modules[0].port
      const result = await this.rpcClient.call<
        { session_id: string; max_count?: number; after?: string; before?: string },
        {
          session_id: string
          backfilled_count: number
          skipped_count: number
          has_more: boolean
          oldest_ts?: string
          newest_ts?: string
        }
      >(
        channelPort,
        'backfill_history',
        {
          session_id: sessionId,
          ...(body.max_count !== undefined ? { max_count: body.max_count } : {}),
          ...(body.after ? { after: body.after } : {}),
          ...(body.before ? { before: body.before } : {}),
        },
        this.config.moduleId,
      )

      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(result))
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      res.writeHead(502, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: message }))
    }
  }

  private async fetchChannelSessionsForDialogObjects(
    type: DialogObjectChannelSession['type']
  ): Promise<DialogObjectChannelSession[]> {
    const channelInstances = this.channelManager.listInstances({
      page: 1,
      page_size: Number.MAX_SAFE_INTEGER,
    }).items

    return collectDialogObjectChannelSessions({
      channels: channelInstances,
      type,
      fetchPage: async (instance, page, pageSize, sessionType) => {
        const modules = await this.rpcClient.resolve(
          { module_id: instance.id },
          this.config.moduleId
        )

        if (modules.length === 0) {
          throw new Error(`Channel instance not resolvable: ${instance.id}`)
        }

        const channelPort = modules[0].port
        return this.rpcClient.call<
          {
            type: DialogObjectChannelSession['type']
            pagination: { page: number; page_size: number }
            hydrate_participant_user_ids?: string[]
          },
          {
            items: DialogObjectChannelSession[]
            pagination: {
              page: number
              page_size: number
              total_items: number
              total_pages: number
            }
          }
        >(
          channelPort,
          'get_sessions',
          {
            type: sessionType,
            pagination: { page, page_size: pageSize },
            ...(instance.platform === 'telegram' && sessionType === 'group'
              ? {
                  hydrate_participant_user_ids: this.getMasterPlatformUserIdsForChannel(instance.id),
                }
              : {}),
          },
          this.config.moduleId
        )
      },
      onError: (instance, error) => {
        const message = error instanceof Error ? error.message : String(error)
        console.warn(`[Admin] Dialog object session fetch skipped for ${instance.id}: ${message}`)
      },
    })
  }

  private getMasterPlatformUserIdsForChannel(channelId: ModuleId): string[] {
    return Array.from(this.friends.values())
      .filter((friend) => friend.permission === 'master')
      .flatMap((friend) =>
        friend.channel_identities
          .filter((identity) => identity.channel_id === channelId)
          .map((identity) => identity.platform_user_id)
      )
  }

  private async handleAssignPrivatePoolFriend(params: {
    session_id: string
    channel_id: ModuleId
    friend_id: FriendId
  }): Promise<{ friend: Friend }> {
    const channelIdentity = await this.resolveChannelIdentityFromPrivateSession(params.channel_id, params.session_id)
    const result = await this.handleLinkChannelIdentity({
      friend_id: params.friend_id,
      channel_identity: channelIdentity,
    })
    await this.removePendingMessagesForChannelIdentity(channelIdentity)
    return result
  }

  private async handleCreatePrivatePoolFriend(params: {
    session_id: string
    channel_id: ModuleId
    display_name: string
    permission_template_id?: string
  }): Promise<{ friend: Friend }> {
    const channelIdentity = await this.resolveChannelIdentityFromPrivateSession(params.channel_id, params.session_id)
    const result = this.handleCreateFriend({
      display_name: params.display_name,
      permission: 'normal',
      permission_template_id: params.permission_template_id,
      channel_identities: [channelIdentity],
    })
    await this.removePendingMessagesForChannelIdentity(channelIdentity)
    await this.saveData()
    return result
  }

  private async handleAssignDialogObjectApplicationFriend(params: {
    pending_message_id: string
    friend_id: FriendId
  }): Promise<{ friend: Friend }> {
    const message = this.getPendingMessageOrThrow(params.pending_message_id)
    if (message.intent !== 'apply') {
      throw new Error('Application intent mismatch')
    }

    const channelIdentity = this.getChannelIdentityFromPendingMessage(message)
    const result = await this.handleLinkChannelIdentity({
      friend_id: params.friend_id,
      channel_identity: channelIdentity,
    })
    await this.removePendingMessagesForChannelIdentity(channelIdentity)
    return result
  }

  private async handleCreateDialogObjectApplicationFriend(params: {
    pending_message_id: string
    display_name: string
    permission_template_id?: string
  }): Promise<{ friend: Friend }> {
    const message = this.getPendingMessageOrThrow(params.pending_message_id)
    if (message.intent !== 'apply') {
      throw new Error('Application intent mismatch')
    }

    const channelIdentity = this.getChannelIdentityFromPendingMessage(message)
    const result = this.handleCreateFriend({
      display_name: params.display_name,
      permission: 'normal',
      permission_template_id: params.permission_template_id,
      channel_identities: [channelIdentity],
    })
    await this.removePendingMessagesForChannelIdentity(channelIdentity)
    await this.saveData()
    return result
  }

  private async handleLinkDialogObjectApplicationMaster(params: {
    pending_message_id: string
  }): Promise<{ friend: Friend; created: boolean }> {
    const message = this.getPendingMessageOrThrow(params.pending_message_id)
    if (message.intent !== 'pair') {
      throw new Error('Application intent mismatch')
    }

    const channelIdentity = this.getChannelIdentityFromPendingMessage(message)
    const existingMaster = this.findMasterFriend()

    const result = existingMaster
      ? await this.handleLinkChannelIdentity({
          friend_id: existingMaster.id,
          channel_identity: channelIdentity,
        })
      : this.handleCreateFriend({
          display_name: message.platform_display_name,
          permission: 'master',
          channel_identities: [channelIdentity],
        })

    await this.removePendingMessagesForChannelIdentity(channelIdentity)

    return { friend: result.friend, created: !existingMaster }
  }

  private async handleRejectDialogObjectApplication(params: {
    pending_message_id: string
  }): Promise<{ deleted: true }> {
    const exists = this.pendingMessages.has(params.pending_message_id)
    if (!exists) {
      throw new Error('Pending message not found')
    }

    this.pendingMessages.delete(params.pending_message_id)
    await this.saveData()

    return { deleted: true }
  }

  private async resolveChannelSession(
    channelId: ModuleId,
    sessionId: string,
    hydrateParticipantUserIds?: string[]
  ): Promise<{
    id: string
    channel_id: ModuleId
    type: 'private' | 'group'
    platform_session_id?: string
    title: string
    participants: Array<{ friend_id?: FriendId; platform_user_id: string; role: 'owner' | 'admin' | 'member' }>
  }> {
    const modules = await this.rpcClient.resolve(
      { module_id: channelId },
      this.config.moduleId
    )
    if (modules.length === 0) {
      throw new Error('Channel module not found')
    }

    const result = await this.rpcClient.call<
      { session_id: string; hydrate_participant_user_ids?: string[] },
      {
        session: {
          id: string
          channel_id: ModuleId
          type: 'private' | 'group'
          platform_session_id?: string
          title: string
          participants: Array<{ friend_id?: FriendId; platform_user_id: string; role: 'owner' | 'admin' | 'member' }>
        }
      }
    >(
      modules[0].port,
      'get_session',
      {
        session_id: sessionId,
        ...(hydrateParticipantUserIds && hydrateParticipantUserIds.length > 0
          ? { hydrate_participant_user_ids: hydrateParticipantUserIds }
          : {}),
      },
      this.config.moduleId
    )

    return result.session
  }

  private async listChannelSessions(channelId: ModuleId): Promise<Array<{
    id: string
    channel_id: ModuleId
    type: 'private' | 'group'
    platform_session_id: string
    title: string
  }>> {
    const modules = await this.rpcClient.resolve(
      { module_id: channelId },
      this.config.moduleId
    )
    if (modules.length === 0) {
      throw new Error('Channel module not found')
    }

    type ChannelSessionListResult = {
      items: Array<{
        id: string
        channel_id: ModuleId
        type: 'private' | 'group'
        platform_session_id: string
        title: string
      }>
      pagination: { page: number; page_size: number; total_items: number; total_pages: number }
    }

    const pageSize = 500
    const all: Array<{
      id: string
      channel_id: ModuleId
      type: 'private' | 'group'
      platform_session_id: string
      title: string
    }> = []
    let page = 1
    let totalPages = 1

    do {
      const result = await this.rpcClient.call<
        { pagination: { page: number; page_size: number } },
        ChannelSessionListResult
      >(
        modules[0].port,
        'get_sessions',
        { pagination: { page, page_size: pageSize } },
        this.config.moduleId,
      )
      all.push(...result.items)
      totalPages = Math.max(1, result.pagination.total_pages)
      page++
    } while (page <= totalPages)

    return all
  }

  private async resolveChannelIdentityFromPrivateSession(channelId: ModuleId, sessionId: string): Promise<ChannelIdentity> {
    const session = await this.resolveChannelSession(channelId, sessionId)
    if (session.channel_id !== channelId) {
      throw new Error('Session channel mismatch')
    }

    return extractChannelIdentityFromPrivateSession(session)
  }

  private getChannelIdentityFromPendingMessage(message: Pick<PendingMessage, 'channel_id' | 'platform_user_id' | 'platform_display_name'>): ChannelIdentity {
    return {
      channel_id: message.channel_id,
      platform_user_id: message.platform_user_id,
      platform_display_name: message.platform_display_name,
    }
  }

  private async handleUpsertPendingMessageApi(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await this.readJsonBody<UpsertPendingMessageParams>(req)
    const result = await this.handleUpsertPendingMessage(body)
    res.writeHead(result.created ? 201 : 200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(result))
  }

  // ============================================================================
  // Friend 协议方法
  // =============================================================================

  private async handleListFriends(params: {
    permission?: FriendPermission
    search?: string
    pagination?: { page: number; page_size: number }
  }): Promise<{ items: Friend[]; pagination: { page: number; page_size: number; total_items: number; total_pages: number } }> {
    let friends = Array.from(this.friends.values())

    if (params.permission) {
      friends = friends.filter((f) => f.permission === params.permission)
    }
    if (params.search) {
      const searchLower = params.search.toLowerCase()
      friends = friends.filter((f) =>
        f.display_name.toLowerCase().includes(searchLower)
      )
    }

    const page = params.pagination?.page ?? 1
    const pageSize = params.pagination?.page_size ?? 20
    const total = friends.length
    const totalPages = Math.ceil(total / pageSize)
    const offset = (page - 1) * pageSize
    friends = friends.slice(offset, offset + pageSize)

    return {
      items: friends,
      pagination: {
        page,
        page_size: pageSize,
        total_items: total,
        total_pages: totalPages,
      },
    }
  }

  private async handleGetFriend(params: { friend_id: FriendId }): Promise<{ friend: Friend }> {
    const friend = this.friends.get(params.friend_id)
    if (!friend) {
      throw new Error('Friend not found')
    }
    return { friend }
  }

  private handleCreateFriend(params: CreateFriendParams): { friend: Friend } {
    // 检查是否已存在 master
    if (params.permission === 'master' && this.findMasterFriend()) {
      throw new Error('A master friend already exists')
    }

    // 检查 channel identity 是否已被使用
    if (params.channel_identities) {
      for (const identity of params.channel_identities) {
        this.voiceAdmin.validateIdentity(identity.channel_id, identity.platform_user_id)
        const key = this.getChannelIdentityKey(identity)
        if (this.channelIdentityIndex.has(key)) {
          throw new Error(`Channel identity already in use: ${key}`)
        }
      }
    }

    const now = generateTimestamp()
    const permissionTemplateId = params.permission === 'normal'
      ? (params.permission_template_id ?? 'standard')
      : undefined
    const friend: Friend = {
      id: generateId(),
      display_name: params.display_name,
      permission: params.permission,
      permission_template_id: permissionTemplateId,
      channel_identities: params.channel_identities ?? [],
      created_at: now,
      updated_at: now,
    }

    // 更新索引
    for (const identity of friend.channel_identities) {
      const key = this.getChannelIdentityKey(identity)
      this.channelIdentityIndex.set(key, friend.id)
    }

    this.friends.set(friend.id, friend)
    return { friend }
  }

  private async handleUpdateFriend(params: UpdateFriendParams): Promise<{ friend: Friend }> {
    return this.commitPermissionChange(() => this.applyUpdateFriend(params))
  }

  private async applyUpdateFriend(params: UpdateFriendParams): Promise<{ friend: Friend }> {
    let existing = this.friends.get(params.friend_id)
    if (!existing) {
      throw new Error('Friend not found')
    }

    // 检查 master 权限变更
    if (params.permission === 'master' && existing.permission !== 'master') {
      const existingMaster = Array.from(this.friends.values()).find(
        (f) => f.permission === 'master' && f.id !== params.friend_id
      )
      if (existingMaster) {
        throw new Error('A master friend already exists')
      }
    }

    if (existing.permission === 'master' && params.permission === 'normal' && this.dataLoaded && this.voiceAdmin.owners.hasPendingTarget(existing.id)) {
      await this.voiceAdmin.owners.noteFriendWithdrawal(existing.id)
      existing = this.friends.get(params.friend_id)
      if (!existing) throw new RpcError('CONFLICT', '好友在所有者关联期间发生变化')
    }

    const nextPermission = params.permission ?? existing.permission
    const nextPermissionTemplateId = nextPermission === 'master'
      ? undefined
      : (
          params.permission_template_id !== undefined
            ? params.permission_template_id
            : (existing.permission_template_id ?? 'standard')
        )

    const friend: Friend = {
      ...existing,
      ...(params.display_name !== undefined ? { display_name: params.display_name } : {}),
      permission: nextPermission,
      permission_template_id: nextPermissionTemplateId,
      updated_at: generateTimestamp(),
    }

    const next = new Map(this.friends).set(friend.id, friend)
    await this.persistPermissionStore(this.friendsFilePath, Array.from(next.values()), () => { this.friends.set(friend.id, friend) })
    return { friend }
  }

  private async handleDeleteFriend(params: { friend_id: FriendId }): Promise<{ deleted: true }> {
    return this.commitPermissionChange(() => this.applyDeleteFriend(params))
  }

  private async applyDeleteFriend(params: { friend_id: FriendId }): Promise<{ deleted: true }> {
    let friend = this.friends.get(params.friend_id)
    if (!friend) {
      throw new Error('Friend not found')
    }

    if (friend.permission === 'master') {
      throw new Error('Cannot delete master friend')
    }

    if (this.dataLoaded && this.voiceAdmin.owners.hasPendingTarget(friend.id)) {
      await this.voiceAdmin.owners.noteFriendWithdrawal(friend.id)
      friend = this.friends.get(params.friend_id)
      if (!friend || friend.permission === 'master') throw new RpcError('CONFLICT', '好友在所有者关联期间发生变化')
    }

    // 清理索引
    for (const identity of friend.channel_identities) {
      const key = this.getChannelIdentityKey(identity)
      this.channelIdentityIndex.delete(key)
    }

    this.friends.delete(params.friend_id)
    this.friendPermissionConfigs.delete(params.friend_id)
    this.friendStorageOverrides.delete(params.friend_id)
    await this.saveData()

    return { deleted: true }
  }

  private async handleLinkChannelIdentity(params: {
    friend_id: FriendId
    channel_identity: ChannelIdentity
  }): Promise<{ friend: Friend }> {
    this.voiceAdmin.validateIdentity(params.channel_identity.channel_id, params.channel_identity.platform_user_id)
    const existing = this.friends.get(params.friend_id)
    if (!existing) {
      throw new Error('Friend not found')
    }

    const key = this.getChannelIdentityKey(params.channel_identity)
    if (this.channelIdentityIndex.has(key)) {
      const existingFriendId = this.channelIdentityIndex.get(key)
      if (existingFriendId !== params.friend_id) {
        throw new Error('Channel identity already in use')
      }

      return { friend: existing }
    }

    const friend: Friend = {
      ...existing,
      channel_identities: [...existing.channel_identities, params.channel_identity],
      updated_at: generateTimestamp(),
    }

    this.channelIdentityIndex.set(key, friend.id)
    this.friends.set(friend.id, friend)
    await this.saveData()

    return { friend }
  }

  private async handleUnlinkChannelIdentity(params: {
    friend_id: FriendId
    channel_id: ModuleId
    platform_user_id: string
  }): Promise<{ friend: Friend }> {
    let existing = this.friends.get(params.friend_id)
    if (!existing) {
      throw new Error('Friend not found')
    }

    const key = `${params.channel_id}:${params.platform_user_id}`
    const hasIdentity = existing.channel_identities.some(
      (i) => i.channel_id === params.channel_id && i.platform_user_id === params.platform_user_id
    )

    if (!hasIdentity) {
      throw new Error('Channel identity not found')
    }

    if (this.dataLoaded && this.voiceAdmin.owners.hasPendingTarget(existing.id)) {
      await this.voiceAdmin.owners.noteIdentityUnlink(existing.id, params.channel_id, params.platform_user_id)
      existing = this.friends.get(params.friend_id)
      if (!existing?.channel_identities.some(identity => identity.channel_id === params.channel_id && identity.platform_user_id === params.platform_user_id)) throw new RpcError('CONFLICT', '好友渠道身份在所有者关联期间发生变化')
    }

    const friend: Friend = {
      ...existing,
      channel_identities: existing.channel_identities.filter(
        (i) => !(i.channel_id === params.channel_id && i.platform_user_id === params.platform_user_id)
      ),
      updated_at: generateTimestamp(),
    }

    this.channelIdentityIndex.delete(key)
    this.friends.set(friend.id, friend)
    await this.saveData()

    return { friend }
  }

  private async handleResolveFriend(params: ResolveFriendParams): Promise<{ friend: Friend | null }> {
    const key = `${params.channel_id}:${params.platform_user_id}`
    const friendId = this.channelIdentityIndex.get(key)

    if (!friendId) {
      return { friend: null }
    }

    const friend = this.friends.get(friendId)
    return { friend: friend ?? null }
  }

  // ============================================================================
  // PendingMessage 协议方法
  // ============================================================================

  private async handleListPendingMessages(params: {
    channel_id?: ModuleId
    pagination?: { page: number; page_size: number }
  }): Promise<{ items: PendingMessage[]; pagination: { page: number; page_size: number; total_items: number; total_pages: number } }> {
    let messages = Array.from(this.pendingMessages.values())

    if (params.channel_id) {
      messages = messages.filter((m) => m.channel_id === params.channel_id)
    }

    // 过滤过期消息
    const now = new Date()
    messages = messages.filter((m) => new Date(m.expires_at) > now)

    const page = params.pagination?.page ?? 1
    const pageSize = params.pagination?.page_size ?? 20
    const total = messages.length
    const totalPages = Math.ceil(total / pageSize)
    const offset = (page - 1) * pageSize
    messages = messages.slice(offset, offset + pageSize)

    return {
      items: messages,
      pagination: {
        page,
        page_size: pageSize,
        total_items: total,
        total_pages: totalPages,
      },
    }
  }

  private async handleApprovePendingMessage(params: {
    pending_message_id: string
    display_name: string
    permission_template_id?: string
  }): Promise<{ friend: Friend; notification_sent: boolean }> {
    const message = this.pendingMessages.get(params.pending_message_id)
    if (!message) {
      throw new Error('Pending message not found')
    }

    // 根据 intent 决定权限
    const isPair = message.intent === 'pair'
    const newIdentity: ChannelIdentity = {
      channel_id: message.channel_id,
      platform_user_id: message.platform_user_id,
      platform_display_name: message.platform_display_name,
    }

    let result: { friend: Friend }

    if (isPair) {
      // /pair 意图：如果已有 master，将新 channel identity 追加到已有 master 上
      // 这支持同一个人通过多个 channel（如企业版+个人版飞书）接入同一个 master 账号
      const existingMaster = this.findMasterFriend()
      if (existingMaster) {
        result = await this.handleLinkChannelIdentity({
          friend_id: existingMaster.id,
          channel_identity: newIdentity,
        })
      } else {
        result = this.handleCreateFriend({
          display_name: params.display_name,
          permission: 'master',
          channel_identities: [newIdentity],
        })
      }
    } else {
      result = this.handleCreateFriend({
        display_name: params.display_name,
        permission: 'normal',
        channel_identities: [newIdentity],
        permission_template_id: params.permission_template_id,
      })
    }

    // 删除待授权消息
    this.pendingMessages.delete(params.pending_message_id)
    await this.saveData()

    // TODO: 通过 Channel 发送通知

    return { friend: result.friend, notification_sent: false }
  }

  private async handleRejectPendingMessage(params: {
    pending_message_id: string
  }): Promise<{ deleted: true }> {
    const exists = this.pendingMessages.has(params.pending_message_id)
    if (!exists) {
      throw new Error('Pending message not found')
    }

    this.pendingMessages.delete(params.pending_message_id)
    await this.saveData()

    return { deleted: true }
  }

  private getPendingMessageOrThrow(pendingMessageId: string): PendingMessage {
    const message = this.pendingMessages.get(pendingMessageId)
    if (!message) {
      throw new Error('Pending message not found')
    }
    return message
  }

  private writeDialogObjectApplicationActionError(res: ServerResponse, error: unknown): void {
    if (error instanceof Error) {
      if (error.message === 'Pending message not found') {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: error.message }))
        return
      }
      if (error.message === 'Friend not found') {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: error.message }))
        return
      }
      if (error.message === 'Channel module not found' || error.message === 'Session not found') {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: error.message }))
        return
      }
      if (error.message === 'Channel identity already in use') {
        res.writeHead(409, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: AdminErrorCode.CHANNEL_IDENTITY_IN_USE, message: error.message }))
        return
      }
      if (error.message.startsWith('Channel identity already in use:')) {
        res.writeHead(409, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: AdminErrorCode.CHANNEL_IDENTITY_IN_USE, message: error.message }))
        return
      }
      if (
        error.message === 'Session channel mismatch' ||
        error.message === 'Session is not private' ||
        error.message === 'Private session has no participants' ||
        error.message === 'Private session identity is ambiguous' ||
        error.message === 'Application intent mismatch'
      ) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: error.message }))
        return
      }
    }
    throw error
  }

  private async handleUpsertPendingMessage(params: UpsertPendingMessageParams): Promise<UpsertPendingMessageResult> {
    // 按 (channel_id, platform_user_id) 去重
    const existingEntry = Array.from(this.pendingMessages.values()).find(
      (m) => m.channel_id === params.channel_id && m.platform_user_id === params.platform_user_id
    )

    const now = generateTimestamp()
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()

    if (existingEntry) {
      const updated: PendingMessage = {
        ...existingEntry,
        platform_display_name: params.platform_display_name,
        content_preview: params.content_preview,
        raw_message: params.raw_message,
        intent: params.intent,
        received_at: now,
        expires_at: expiresAt,
      }
      this.pendingMessages.set(updated.id, updated)
      await this.saveData()
      return { pending_message: updated, created: false }
    }

    const pendingMessage: PendingMessage = {
      id: generateId(),
      channel_id: params.channel_id,
      platform_user_id: params.platform_user_id,
      platform_display_name: params.platform_display_name,
      content_preview: params.content_preview,
      raw_message: params.raw_message,
      intent: params.intent,
      received_at: now,
      expires_at: expiresAt,
    }

    this.pendingMessages.set(pendingMessage.id, pendingMessage)
    await this.saveData()
    return { pending_message: pendingMessage, created: true }
  }

  // ============================================================================
  // 消息鉴权网关（protocol-admin.md §3.4.5）
  // ============================================================================

  /**
   * 处理 channel.message_received 事件：鉴权，决定是否发出 channel.message_authorized
   */
  /**
   * P6-D：cutover inventory 直读 legacy 原始文件（agent-implementations.json /
   * agent-instances.json / agent-configs/*.json），unknown + 最小投影，未知字段原样保留。
   * 只服务 marker 未完成时的 archive 迁移；运行时不再把这些记录装进任何 map。
   */
  private async readLegacyAgentInventorySources(): Promise<Array<{ source_kind: 'agent_implementation' | 'agent_instance' | 'agent_config'; source_id: string; raw: unknown }>> {
    const out: Array<{ source_kind: 'agent_implementation' | 'agent_instance' | 'agent_config'; source_id: string; raw: unknown }> = []
    const readArray = async (file: string): Promise<Record<string, unknown>[]> => {
      try {
        const value = JSON.parse(await fs.readFile(file, 'utf8'))
        return Array.isArray(value) ? value.filter((v) => v && typeof v === 'object') : []
      } catch {
        return []
      }
    }
    for (const item of await readArray(path.join(this.adminConfig.data_dir, 'agent-implementations.json'))) {
      const id = typeof item.id === 'string' ? item.id : undefined
      if (id && id !== 'default' && id !== 'crabot-agent') out.push({ source_kind: 'agent_implementation', source_id: id, raw: item })
    }
    for (const item of await readArray(path.join(this.adminConfig.data_dir, 'agent-instances.json'))) {
      const id = typeof item.id === 'string' ? item.id : undefined
      if (id && id !== 'crabot-agent') out.push({ source_kind: 'agent_instance', source_id: id, raw: item })
    }
    try {
      const dir = path.join(this.adminConfig.data_dir, 'agent-configs')
      for (const file of (await fs.readdir(dir)).filter((f) => f.endsWith('.json'))) {
        const value = JSON.parse(await fs.readFile(path.join(dir, file), 'utf8'))
        if (value && typeof value === 'object' && typeof (value as Record<string, unknown>).instance_id === 'string') {
          const id = (value as Record<string, unknown>).instance_id as string
          if (id !== 'crabot-agent') out.push({ source_kind: 'agent_config', source_id: id, raw: value })
        }
      }
    } catch { /* 目录不存在 = 无 legacy config */ }
    return out
  }

  private async readLegacyAgentPackageEntries(): Promise<Array<{ source_id: string; raw: unknown }>> {
    const directory = path.join(this.adminConfig.data_dir, 'installed-modules')
    try {
      const entries = await fs.readdir(directory, { withFileTypes: true })
      const results: Array<{ source_id: string; raw: unknown }> = []
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name === 'crabot-agent') continue
        const packagePath = path.join(directory, entry.name)
        // 收窄 inventory 范围：cutover 归档只针对 legacy Agent 包。manifest 明确声明
        // 非 agent module_type 的包（如 cutover 后安装的 channel/memory 模块）不得进入
        // 归档/fingerprint——否则任何新安装模块都会让 marker 冲突判断 throw，把
        // admin-web 永久锁在 management-only。无法判定类型的保守保留（维持原退役语义）。
        const moduleType = await this.readInstalledModuleType(packagePath)
        if (moduleType !== undefined && moduleType !== 'agent') continue
        let raw: unknown = { package_id: entry.name, package_path: packagePath }
        for (const manifestName of ['crabot-module.yaml', 'crabot-module.yml', 'package.json']) {
          try {
            const manifest = await fs.readFile(path.join(packagePath, manifestName), 'utf8')
            raw = { package_id: entry.name, package_path: packagePath, manifest_name: manifestName, manifest }
            break
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          }
        }
        results.push({ source_id: entry.name, raw })
      }
      return results.sort((left, right) => left.source_id.localeCompare(right.source_id))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }

  /**
   * 读取已安装模块 manifest 声明的 module_type；无法判定（无 manifest / 解析失败 /
   * 未声明）时返回 undefined，由调用方保守处理。
   */
  private async readInstalledModuleType(packagePath: string): Promise<string | undefined> {
    for (const manifestName of ['crabot-module.yaml', 'crabot-module.yml']) {
      try {
        const manifest = await fs.readFile(path.join(packagePath, manifestName), 'utf8')
        const parsed = yaml.load(manifest)
        if (parsed && typeof parsed === 'object' && typeof (parsed as Record<string, unknown>).module_type === 'string') {
          return (parsed as Record<string, unknown>).module_type as string
        }
        return undefined
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined
      }
    }
    return undefined
  }

  private async readLegacyFrontWorkerConfigSources(): Promise<Array<{ source_id: string; raw: unknown }>> {
    const candidates = ['front-agent-config.json', 'worker-agent-config.json', 'front-worker-config.json']
    const results: Array<{ source_id: string; raw: unknown }> = []
    for (const name of candidates) {
      try {
        results.push({ source_id: name, raw: JSON.parse(await fs.readFile(path.join(this.adminConfig.data_dir, name), 'utf8')) })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    return results
  }

  private assertIngressOpen(): void {
    if (!this.cutoverActivated) throw Object.assign(new Error('Core Agent cutover is incomplete'), { code: 'ADMIN_CORE_AGENT_CUTOVER_INCOMPLETE' })
  }

  private originalChannelStore(): SystemChannelIntake {
    const store = this.systemChannelStore
    if (!this.systemExecutionTurns || !this.dataLoaded || !this.systemChannelFriendsVerified || !store || !getProcessRpcPeer()) {
      throw new RpcError('SERVICE_UNAVAILABLE', '本人渠道收件尚未就绪。请核实后台状态和好友数据后重试。')
    }
    return store
  }

  private startSystemChannelIntake(): void {
    if (!this.systemExecutionTurns || !this.dataLoaded || this.systemChannelStore) return
    try {
      this.systemChannelStore = new SystemChannelIntake(path.resolve(this.adminConfig.data_dir), {
        records: 4096, bytes: 8 * 1024 * 1024, lifetimeMs: 24 * 60 * 60 * 1000,
      }, {
        requireCurrent: origin => this.requireSystemChannel(origin),
        classify: async (origin, original) => {
          const decision = await this.systemChannelDecision(origin, original)
          if (decision.state !== 'authorized') return { state: decision.state }
          return { state: 'authorized', authorized: {
            message: decision.message, friend: decision.friend,
            ...(original.crab_display_name !== undefined ? { crab_display_name: original.crab_display_name } : {}),
            ...(original.crab_self_handle !== undefined ? { crab_self_handle: original.crab_self_handle } : {}),
          } }
        },
        onAuthorized: (origin, authorized) => this.publishMessageAuthorizedEvent(
          origin.channel_id, authorized.message, authorized.friend, authorized.crab_display_name, authorized.crab_self_handle,
        ),
        handleControl: async (origin, original) => {
          const decision = await this.systemChannelDecision(origin, original)
          await this.requireSystemChannel(origin)
          return decision.state === 'control' && decision.perform()
        },
      })
    } catch {
      console.error('[Admin] 无法打开本人渠道收件记录。请核对后台数据目录的权限和可用空间，修复后重启后台。')
    }
  }

  private async requireSystemChannel(origin: SystemChannelOrigin): Promise<void> {
    const store = this.originalChannelStore(), peer = getProcessRpcPeer()!
    const instanceId = process.env.CRABOT_INSTANCE_ID, mmPort = Number(process.env.CRABOT_MM_PORT)
    const unavailable = () => new RpcError('SERVICE_UNAVAILABLE', '本人渠道的原运行或插件尚未核实。请核对渠道配置和模块状态。')
    const instance = this.channelManager.getInstance(origin.channel_id)
    const impl = this.channelManager.getImplementation(origin.implementation_id)
    if (!instanceId || !Number.isSafeInteger(mmPort) || mmPort <= 0 || !instance?.module_registered
      || !impl?.installed_path || impl.id === 'channel-voice' || instance.implementation_id !== impl.id) throw unavailable()
    const { modules } = await peer.call<{modules: ResolvedModule[]}>({ target: mmPort, method: 'resolve', source: this.config.moduleId,
      params: { module_id: origin.channel_id } }, 1000)
    if (modules.length !== 1 || modules[0].module_id !== origin.channel_id || modules[0].module_type !== 'channel') throw unavailable()
    const identity = await peer.call<unknown>({ target: modules[0].port, method: 'get_runtime_identity', source: this.config.moduleId, params: {} }, 1400)
    const current = this.channelManager.getImplementation(origin.implementation_id)
    if (this.originalChannelStore() !== store || getProcessRpcPeer() !== peer || this.channelManager.getInstance(origin.channel_id) !== instance
      || current?.installed_path !== impl.installed_path || current.version !== impl.version
      || !isDeepStrictEqual(identity, { instance_id: instanceId, module_id: origin.channel_id, runtime_id: origin.runtime_id })) throw unavailable()
  }

  private async acceptSystemChannelIntake(params: unknown, context?: RpcHandlerContext) {
    if (context?.authorizationBearer || !isAcceptSystemChannelIntakeParams(params)) throw new RpcError('FORBIDDEN', '渠道来源或原件未核实。')
    const store = this.originalChannelStore()
    const result = await store.accept(params)
    if (this.originalChannelStore() !== store) throw new RpcError('SERVICE_UNAVAILABLE', '原后台已停止收件。')
    if (params.intake.action === 'open') this.systemChannelBindings.set(params.origin.channel_id, { origin: params.origin, account: params.intake.account })
    if (this.cutoverActivated) this.systemChannelDispatch?.wake()
    return result
  }

  private async systemChannelDecision(origin: SystemChannelOrigin, original: SystemChannelOriginal) {
    this.originalChannelStore()
    const { message } = original, channel = origin.channel_id, session = message.session
    if (session.channel_id !== channel) throw new RpcError('FORBIDDEN', '原消息会话不符。')
    if (session.type === 'group') {
      const current = await this.resolveChannelSession(channel, session.session_id, this.getMasterPlatformUserIdsForChannel(channel))
      if (current.channel_id !== channel || current.id !== session.session_id || current.type !== 'group'
        || (current.platform_session_id !== undefined && current.platform_session_id !== original.platform_session_id)) {
        throw new RpcError('SERVICE_UNAVAILABLE', '无法核实原群聊与平台会话。')
      }
      if (!sessionHasMasterParticipant(current, this.friends.values())) return { state: 'ignored' } as const
    }
    return this.ordinaryChannelDecision(channel, message, true)
  }

  private ordinaryChannelDecision<T extends ChannelMessageRef>(channel: ModuleId, message: T, verifyPending: boolean) {
    const { platform_user_id: sender, platform_display_name: name } = message.sender
    const friend = this.resolveFriendByChannelIdentity(channel, sender)
    const body = normalizeSlash(message.content.text ?? '')
    const control = (perform: () => Promise<boolean>) => ({ state: 'control', perform }) as const
    if (CLAIM_COMMANDS.has(body)) {
      if (message.session.type !== 'private') return { state: 'ignored' } as const
      if (friend) return control(() => this.replyClaimHint(channel, message.session.session_id, sender, ALREADY_CLAIMED_HINT_TEXT))
      return control(async () => {
        const result = await this.handleUpsertPendingMessage({ channel_id: channel, platform_user_id: sender, platform_display_name: name,
          content_preview: body, intent: CLAIM_PAIR_COMMANDS.has(body) ? 'pair' : 'apply', raw_message: message })
        return !verifyPending || this.confirmChannelPendingMessage(result.pending_message)
      })
    }
    if (friend?.permission === 'master') {
      if (body.startsWith(GOAL_SHOW_PREFIX)) return control(() => this.handleGoalShowSlash(channel, message, body))
      if (body.startsWith(GOAL_CLEAR_PREFIX)) return control(() => this.handleGoalClearSlash(channel, message, body))
      if (body === GOAL_LIST_EXACT) return control(() => this.handleGoalListSlash(channel, message))
      if (body === GOAL_SHOW_BARE || body === GOAL_CLEAR_BARE) return control(() => this.handleGoalSlashMissingId(channel, message, body))
    }
    if (friend) return { state: 'authorized', message: { ...message, sender: { ...message.sender, friend_id: friend.id } }, friend } as const
    if (message.session.type === 'private') return this.isChannelClaimed(channel)
      ? { state: 'ignored' } as const : control(() => this.replyClaimHint(channel, message.session.session_id, sender, UNCLAIMED_HINT_TEXT))
    const now = generateTimestamp()
    const guest: Friend = {
      id: `guest:${channel}:${sender}` as FriendId, display_name: name || sender, permission: 'normal',
      channel_identities: [{ channel_id: channel, platform_user_id: sender, platform_display_name: name || sender }],
      created_at: now, updated_at: now,
    }
    return { state: 'authorized', message, friend: guest } as const
  }

  private async confirmChannelPendingMessage(pending: PendingMessage): Promise<boolean> {
    const file = await fs.open(this.pendingMessagesFilePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
    try {
      const st = await file.stat()
      if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid?.() || st.size < 1 || st.size > 8 * 1024 * 1024) return false
      const bytes = Buffer.alloc(st.size + 1)
      let offset = 0
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
        if (!bytesRead) break
        offset += bytesRead
      }
      if (offset !== st.size) return false
      const entries: unknown = JSON.parse(bytes.subarray(0, offset).toString('utf8'))
      if (!Array.isArray(entries) || entries.filter(entry => isDeepStrictEqual(entry, pending)).length !== 1) return false
      await file.sync()
      const directory = await fs.open(path.dirname(this.pendingMessagesFilePath), fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW)
      try { await directory.sync() } finally { await directory.close() }
      const current = await fs.lstat(this.pendingMessagesFilePath)
      return current.dev === st.dev && current.ino === st.ino && current.ctimeMs === st.ctimeMs && this.pendingMessages.get(pending.id) === pending
    } finally { await file.close() }
  }


  private async handleChannelMessage(channelId: ModuleId, message: ChannelMessageRef, crabDisplayName?: string, crabSelfHandle?: string): Promise<void> {
    if (!this.cutoverActivated) {
      console.warn(`[Admin] dropping channel message during management-only cutover: channel=${channelId}, sender=${message.sender.platform_user_id}`)
      return
    }
    // 群聊：master 不在场直接丢弃
    if (message.session.type !== 'private') {
      const masterInGroup = await this.checkMasterInSession(channelId, message.session.session_id)
      if (!masterInGroup) {
        console.log(`[Admin] ⚠️ Group message dropped: no master in session ${message.session.session_id} on channel ${channelId}`)
        return
      }
    }

    // system_event（如群成员加入）由 channel 模块包装成 ChannelMessage 推过来：
    // 走 master friend 视角的 publishMessageAuthorized，让 agent dispatcher 按场景画像决定要不要回应。
    // 见 base-protocol.md §5.4 system_event 和
    // crabot-docs/superpowers/specs/2026-06-02-channel-system-event-design.md
    if (message.content.type === 'system_event') {
      const master = this.findMasterFriend()
      if (!master) {
        console.log(`[Admin] ⚠️ system_event dropped (no master claimed): channel=${channelId}, session=${message.session.session_id}`)
        return
      }
      const authorizedMessage: ChannelMessageRef = {
        ...message,
        sender: { ...message.sender, friend_id: master.id },
      }
      await this.publishMessageAuthorizedEvent(channelId, authorizedMessage, master, crabDisplayName, crabSelfHandle)
      return
    }

    const decision = this.ordinaryChannelDecision(channelId, message, false)
    if (decision.state === 'control') await decision.perform()
    else if (decision.state === 'authorized') {
      await this.publishMessageAuthorizedEvent(channelId, decision.message, decision.friend, crabDisplayName, crabSelfHandle)
    }
  }

  private isChannelClaimed(channelId: ModuleId): boolean {
    return this.getMasterPlatformUserIdsForChannel(channelId).length > 0
  }

  /**
   * 提示话术节流：同一 (channel, sender) 5 分钟内只回一次，避免被人刷消息打爆。
   * 复用一个 map 给 unclaimed / already-claimed 两种话术，因为对单一发信人来说同时
   * 只可能命中其中一种语义。
   */
  private readonly claimHintReplies: Map<string, number> = new Map()
  private static readonly CLAIM_HINT_TTL_MS = 5 * 60 * 1000
  // 防止 Map 无界增长：超过 cap 时按插入顺序删最早项 + 顺手扫一次过期项
  private static readonly CLAIM_HINT_CACHE_MAX = 5000

  private async replyClaimHint(
    channelId: ModuleId,
    sessionId: string,
    platformUserId: string,
    text: string,
  ): Promise<boolean> {
    const key = `${channelId}:${platformUserId}`
    const now = Date.now()
    const last = this.claimHintReplies.get(key) ?? 0
    if (now - last < AdminModule.CLAIM_HINT_TTL_MS) return true
    this.evictStaleClaimHintEntries(now)
    this.claimHintReplies.set(key, now)

    try {
      const modules = await this.rpcClient.resolve({ module_id: channelId }, this.config.moduleId)
      if (modules.length === 0) {
        console.warn(`[Admin] replyClaimHint: channel module ${channelId} not resolvable`)
        return false
      }
      const result = await this.rpcClient.call<unknown, { platform_message_id?: string; sent_at?: string }>(
        modules[0].port,
        'send_message',
        {
          session_id: sessionId,
          content: { type: 'text', text },
        },
        this.config.moduleId,
      )
      return Boolean(result?.platform_message_id && result.sent_at)
    } catch (err) {
      console.warn(`[Admin] replyClaimHint failed for ${channelId}/${platformUserId}:`, err)
      return false
    }
  }

  private evictStaleClaimHintEntries(now: number): void {
    const map = this.claimHintReplies
    if (map.size < AdminModule.CLAIM_HINT_CACHE_MAX) return
    for (const [k, ts] of map) {
      if (now - ts >= AdminModule.CLAIM_HINT_TTL_MS) map.delete(k)
    }
    while (map.size >= AdminModule.CLAIM_HINT_CACHE_MAX) {
      const oldest = map.keys().next().value
      if (oldest === undefined) break
      map.delete(oldest)
    }
  }

  /**
   * 根据 (channelId, platformUserId) 在内存中查找 Friend
   */
  private resolveFriendByChannelIdentity(channelId: ModuleId, platformUserId: string): Friend | null {
    const key = `${channelId}:${platformUserId}`
    const friendId = this.channelIdentityIndex.get(key)
    if (!friendId) return null
    return this.friends.get(friendId) ?? null
  }

  private async checkMasterInSession(channelId: ModuleId, sessionId: string): Promise<boolean> {
    try {
      const session = await this.resolveChannelSession(
        channelId,
        sessionId,
        this.getMasterPlatformUserIdsForChannel(channelId)
      )
      if (session.type === 'private') {
        return true
      }
      return sessionHasMasterParticipant(session, this.friends.values())
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.warn(`[Admin] Failed to resolve session-level master gate for ${channelId}/${sessionId}: ${message}`)
      return false
    }
  }

  /**
   * 发布 channel.message_authorized 事件
   */
  private async publishMessageAuthorizedEvent(
    channelId: ModuleId,
    message: ChannelMessageRef,
    friend: Friend,
    crabDisplayName?: string,
    crabSelfHandle?: string
  ): Promise<void> {
    const event: Event = {
      id: generateId(),
      type: 'channel.message_authorized',
      source: this.config.moduleId,
      payload: {
        channel_id: channelId,
        message,
        friend,
        ...(crabDisplayName !== undefined ? { crab_display_name: crabDisplayName } : {}),
        ...(crabSelfHandle !== undefined ? { crab_self_handle: crabSelfHandle } : {}),
      },
      timestamp: generateTimestamp(),
    }
    await this.rpcClient.publishEvent(event, this.config.moduleId)
  }

  // ============================================================================
  // 辅助方法（PendingMessage 区域）
  // ============================================================================

  private getChannelIdentityKey(identity: ChannelIdentity): string {
    return `${identity.channel_id}:${identity.platform_user_id}`
  }

  private async removePendingMessagesForChannelIdentity(identity: ChannelIdentity): Promise<void> {
    let removed = false

    for (const [messageId, message] of this.pendingMessages.entries()) {
      if (message.channel_id === identity.channel_id && message.platform_user_id === identity.platform_user_id) {
        this.pendingMessages.delete(messageId)
        removed = true
      }
    }

    if (removed) {
      await this.saveData()
    }
  }

  private async loadData(): Promise<void> {
    try {
      const friendsData = await fs.readFile(this.friendsFilePath, 'utf-8')
      const friendsArray = JSON.parse(friendsData) as Friend[]
      for (const friend of friendsArray) {
        // 兼容旧数据：ChannelIdentity 缺少 platform_display_name 时使用 platform_user_id
        const migratedFriend: Friend = {
          ...friend,
          channel_identities: friend.channel_identities.map((ci) => ({
            ...ci,
            platform_display_name: ci.platform_display_name || ci.platform_user_id,
          })),
        }
        this.friends.set(migratedFriend.id, migratedFriend)
        for (const identity of migratedFriend.channel_identities) {
          const key = this.getChannelIdentityKey(identity)
          this.channelIdentityIndex.set(key, friend.id)
        }
      }
      console.log(`[Admin] Loaded ${this.friends.size} friends`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.systemChannelFriendsVerified = false
      console.log('[Admin] No existing friends data, starting fresh')
    }

    try {
      const templatesData = await fs.readFile(this.templatesFilePath, 'utf-8')
      const templatesArray = JSON.parse(templatesData) as PermissionTemplate[]
      this.permissionTemplateManager.loadFromArray(templatesArray)
      console.log(`[Admin] Loaded ${this.permissionTemplateManager.size} permission templates`)
    } catch {
      console.log('[Admin] No existing templates data')
    }

    try {
      const pendingData = await fs.readFile(this.pendingMessagesFilePath, 'utf-8')
      const pendingArray = JSON.parse(pendingData) as Array<Omit<PendingMessage, 'intent'> & { intent?: 'pair' | 'apply' }>
      const now = new Date()
      for (const msg of pendingArray) {
        // 跳过过期消息
        if (new Date(msg.expires_at) > now) {
          // 兼容旧数据：缺少 intent 时默认 apply
          const migrated: PendingMessage = { ...msg, intent: msg.intent ?? 'apply' }
          this.pendingMessages.set(migrated.id, migrated)
        }
      }
      console.log(`[Admin] Loaded ${this.pendingMessages.size} pending messages`)
    } catch {
      console.log('[Admin] No existing pending messages data')
    }

    this.sessionConfigs = await loadGroupSessionConfigs(this.sessionConfigsFilePath)
    console.log(`[Admin] Loaded ${this.sessionConfigs.size} group session configs`)

    try {
      const friendPermissionConfigsData = await fs.readFile(this.friendPermissionConfigsFilePath, 'utf-8')
      const entries = parseFriendPermissionRecords(JSON.parse(friendPermissionConfigsData))
      this.friendPermissionConfigs.clear()
      this.friendStorageOverrides.clear()
      for (const entry of entries) {
        const friend = this.friends.get(entry.friend_id)
        if (!friend) {
          continue
        }
        if (entry.config) this.friendPermissionConfigs.set(entry.friend_id, this.normalizeFriendPermissionConfig(friend, entry.config))
        else this.friendStorageOverrides.set(entry.friend_id, entry.storage_override)
      }
      console.log(`[Admin] Loaded ${this.friendPermissionConfigs.size} friend permission configs`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const schema = await fs.lstat(path.join(this.adminConfig.data_dir, 'SCHEMA_VERSION')).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw error
      })
      if (schema) throw new Error('Admin 权限文件缺失，已保留原数据；请核验备份后恢复')
      console.log('[Admin] No existing friend permission configs data')
    }

    try {
      const schedulesData = await fs.readFile(this.schedulesFilePath, 'utf-8')
      const schedulesArray = JSON.parse(schedulesData) as Schedule[]
      if (this.systemExecutionTurns && (!Array.isArray(schedulesArray)
        || schedulesArray.some(s => !s?.id || !s.trigger) || new Set(schedulesArray.map(s => s.id)).size !== schedulesArray.length)) {
        throw new Error('无法核实原定时计划。')
      }
      for (const schedule of schedulesArray) {
        this.schedules.set(schedule.id, schedule)
      }
      console.log(`[Admin] Loaded ${this.schedules.size} schedules`)

      // 一次性迁移 legacy task_template.input.target_* → target_session（幂等，跑失败 no-op）
      await this.runScheduleMigration()
    } catch (error) {
      if (this.systemExecutionTurns && (error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.schedulesUnreadable = true
        console.error('[Admin] 无法读取原定时计划，已暂停定时服务。请核对 schedules.json 和访问权限后重启实例。')
      } else {
        console.log('[Admin] No existing schedules data')
      }
    }

    // Legacy Admin tasks are no longer executable in v3. Any persisted non-terminal
    // entry is historical state from the retired AgentHandler loop and must be
    // finalized locally instead of being resumed through a second truth source.
    try {
      const tasksData = await fs.readFile(this.tasksFilePath, 'utf-8')
      const loaded = JSON.parse(tasksData) as Task[]

      // 修正历史脏数据，并把已退役 legacy loop 的非终态记录本地收口为 failed。
      let repairCount = 0
      let retiredInflightCount = 0
      const legacyActiveStatuses: ReadonlySet<TaskStatus> = new Set([
        'pending', 'planning', 'executing', 'waiting_human', 'waiting',
      ])
      const repairedTasks = loaded.map((t) => {
        const { task: repaired, fixes } = repairTaskInvariants(t)
        if (fixes.length > 0) {
          repairCount++
          console.warn(`[Admin] Repaired task ${t.id} on load: fixed ${fixes.join(', ')}`)
        }
        if (!legacyActiveStatuses.has(repaired.status)) return repaired
        retiredInflightCount++
        return applyDerivedFields(repaired, 'failed', generateTimestamp(), {
          error: 'legacy Admin task execution retired in Agent v3',
        })
      })

      // 兜底：所有 task 必须满足不变量。修不掉的说明 repair 实现有漏洞或磁盘数据
      // 异常严重（如 status=waiting_human 但 waiting_human_at 缺失，无法凭空回填），
      // 此时立刻抛错暴露问题，比起静默运行更安全
      for (const t of repairedTasks) {
        assertTaskInvariants(t)
        this.tasks.set(t.id, t)
      }

      console.log(
        `[Admin] Loaded ${this.tasks.size} tasks` +
        (repairCount > 0 ? `, repaired ${repairCount} legacy dirty task(s)` : '') +
        (retiredInflightCount > 0 ? `, failed ${retiredInflightCount} retired in-flight task(s)` : ''),
      )
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        console.log('[Admin] No existing tasks data')
      } else {
        throw err  // assert 抛错或其他读取异常，不能静默
      }
    }
  }

  /**
   * 一次性迁移历史 schedule：把 task_template.input.target_channel_id / target_session_id
   * 提升为顶层 target_session 字段（Task 10 引入）。
   *
   * 幂等：已迁移过的 schedule 直接跳过；session.type 查不到时保留 input.target_* 兜底，
   * 下次启动重试。
   *
   * 注意：本方法在 loadData 内调用，此时 RPC client 已就绪但 channel 模块可能还未启动。
   * 失败 schedule 会保留 input.target_* 字段，等下次启动（channel 起来后）补迁移。
   */
  private async runScheduleMigration(): Promise<void> {
    const sessionTypeLookup: SessionTypeLookup = async (channelId, sessionId) => {
      try {
        const session = await this.resolveChannelSession(channelId as ModuleId, sessionId)
        return session.type
      } catch {
        return undefined
      }
    }

    let migratedCount = 0
    for (const schedule of Array.from(this.schedules.values())) {
      const migrated = await migrateScheduleTargetSession(schedule, sessionTypeLookup)
      const repaired = await this.repairScheduleTargetSessionReference(migrated)
      if (repaired !== schedule) {
        this.schedules.set(repaired.id, repaired)
        migratedCount++
      }
    }
    if (migratedCount > 0) {
      const schedulesArray = Array.from(this.schedules.values())
      await this.atomicWriteFile(
        this.schedulesFilePath,
        JSON.stringify(schedulesArray, null, 2),
      )
      console.log(
        `[Admin] Migrated ${migratedCount} schedule(s) to target_session field`,
      )
    }
  }

  private async repairScheduleTargetSessionReference(schedule: Schedule): Promise<Schedule> {
    const verifyOriginal = this.systemExecutionTurns && !schedule.is_builtin && !schedule.script
    const targetSessionLookup: TargetSessionRepairLookup = async (channelId, sessionId, platformSessionId, scheduleForLookup) => {
      const expectedType = scheduleForLookup?.target_session?.type
      if (platformSessionId && expectedType) {
        try {
          const sessions = await this.listChannelSessions(channelId as ModuleId)
          const matches = sessions.filter(
            (s) => s.platform_session_id === platformSessionId && s.type === expectedType,
          )
          const match = matches[0]
          if (verifyOriginal && (matches.length !== 1 || match.channel_id !== channelId)) return undefined
          if (match) {
            return {
              session_id: match.id,
              platform_session_id: match.platform_session_id,
              type: match.type,
            }
          }
          return undefined
        } catch {
          return undefined
        }
      }

      try {
        const session = await this.resolveChannelSession(channelId as ModuleId, sessionId)
        if (verifyOriginal && (session.id !== sessionId || session.channel_id !== channelId)) return undefined
        return {
          session_id: session.id,
          type: session.type,
          ...(session.platform_session_id ? { platform_session_id: session.platform_session_id } : {}),
        }
      } catch {
        return undefined
      }
    }

    return repairScheduleTargetSession(schedule, targetSessionLookup)
  }

  /**
   * 原子写入文件：先写临时文件，再 rename（避免进程被杀时文件损坏）
   */
  private async atomicWriteFile(filePath: string, content: string): Promise<void> {
    if (!filePath) {
      throw new Error('atomicWriteFile: filePath must be a non-empty string')
    }
    const tempPath = `${filePath}.tmp`
    await fs.writeFile(tempPath, content, 'utf-8')
    await fs.rename(tempPath, filePath)
  }

  private async saveData(): Promise<void> {
    // 关键防御：数据未加载完成时 saveData 会把空 Map 序列化覆盖磁盘真实数据
    // 典型触发场景：SIGINT 在 onStart 早期（loadData 之前）到达 → onStop → saveData
    if (!this.dataLoaded) {
      console.warn('[Admin] saveData skipped: data not loaded yet')
      return
    }

    // 串行化：等待前一个 saveData 完成后再执行，防止并发 atomicWriteFile 在 write(.tmp) + rename 上竞态
    // 竞态现象：两个 saveData 先后 writeFile(friends.json.tmp)，然后先后 rename → 第二个 rename 拿到 ENOENT
    while (this.saveDataLock) {
      await this.saveDataLock
    }

    const promise = this.saveDataImpl()
    this.saveDataLock = promise
    try {
      await promise
    } finally {
      if (this.saveDataLock === promise) {
        this.saveDataLock = null
      }
    }
  }

  /** saveData 的实际实现，由 saveData 串行化调用 */
  private async saveDataImpl(): Promise<void> {
    const friendsArray = Array.from(this.friends.values())
    await this.atomicWriteFile(this.friendsFilePath, JSON.stringify(friendsArray, null, 2))

    const templatesArray = this.permissionTemplateManager.toArray()
    await this.atomicWriteFile(this.templatesFilePath, JSON.stringify(templatesArray, null, 2))

    const pendingArray = Array.from(this.pendingMessages.values())
    await this.atomicWriteFile(this.pendingMessagesFilePath, JSON.stringify(pendingArray, null, 2))

    const sessionConfigsArray = serializeGroupSessionConfigs(this.sessionConfigs)
    await this.atomicWriteFile(this.sessionConfigsFilePath, JSON.stringify(sessionConfigsArray, null, 2))

    const friendPermissionConfigsArray = serializeFriendPermissionRecords(this.friendPermissionConfigs, this.friendStorageOverrides)
    await this.atomicWriteFile(this.friendPermissionConfigsFilePath, JSON.stringify(friendPermissionConfigsArray, null, 2))

    if (!this.schedulesUnreadable) {
      const schedulesArray = Array.from(this.schedules.values())
      await this.atomicWriteFile(this.schedulesFilePath, JSON.stringify(schedulesArray, null, 2))
      try { this.systemScheduleStore?.retireAfterSave(this.schedulesFilePath, Date.now(), schedulesArray) }
      catch { console.warn('[Admin] 无法核实定时计划已保存，保留受理记录。请核对计划文件和可用空间。') }
    }

    await this.saveTasks()
  }

  /**
   * 单独的 tasks 落盘——比 saveData 轻得多。
   * 每个 task 变更都调一次（mutation 频率高，不能拖累其它六个文件）。
   */
  private async saveTasks(): Promise<void> {
    if (!this.dataLoaded) return

    // 串行化：等待前一个 saveTasks 完成后再执行——atomicWriteFile 在 write(.tmp) + rename 两步间
    // 不可并发（两个并发 saveTasks 各写 tasks.json.tmp 后 rename，后到的 rename 拿 ENOENT）。
    while (this.saveTasksLock) {
      await this.saveTasksLock
    }

    const promise = this.saveTasksImpl()
    this.saveTasksLock = promise
    try {
      await promise
    } finally {
      if (this.saveTasksLock === promise) {
        this.saveTasksLock = null
      }
    }
  }

  private async saveTasksImpl(): Promise<void> {
    const tasksArray = Array.from(this.tasks.values())
    await this.atomicWriteFile(this.tasksFilePath, JSON.stringify(tasksArray, null, 2))
  }

  /**
   * 写入 task 的统一入口：set + 落盘原子绑定，杜绝"改了内存忘了落盘"。
   * 所有 handler*Task / handle*TaskGoal / handleCancelTask 都走这里。
   *
   * @deprecated **P7 cutover 时删除**（protocol-agent-v3 §7）。v3 把 task 的真相源从 admin 的
   * `tasks.json` 迁到 agent 的台账（`LedgerStore`），admin 退化成只读代理，不再有 task 写路径。
   * 替代者：agent 侧 `LedgerStore` 的写入（由 `WorkerHarness` 的状态迁移驱动）。
   * P5 只加注记、**行为不变**——本阶段 admin 仍是 task 的写真相源。
   */
  private async upsertTask(task: Task): Promise<void> {
    this.tasks.set(task.id, task)
    await this.saveTasks()
  }

  private async initSystemTemplates(): Promise<void> {
    this.permissionTemplateManager.initSystemTemplates()
    await this.saveData()
  }

  // ============================================================================
  // Task 协议方法
  // ============================================================================

  private async handleCreateTask(params: CreateTaskParams): Promise<{ task: Task }> {
    const now = generateTimestamp()
    const taskId = params.id ?? generateId()
    if (params.id && this.tasks.has(params.id)) {
      throw new Error(AdminErrorCode.TASK_ALREADY_EXISTS)
    }
    const initialMessages: TaskMessage[] = params.initial_message
      ? [{
          id: generateId(),
          role: params.initial_message.role ?? 'human',
          content: params.initial_message.content,
          timestamp: now,
          ...(params.initial_message.source ? { source: params.initial_message.source } : {}),
        }]
      : []

    const task: Task = {
      id: taskId,
      status: 'pending',
      priority: params.priority ?? 'normal',
      title: params.title,
      source: params.source,
      worker_agent_id: undefined,
      plan: undefined,
      input: params.input,
      output: undefined,
      error: undefined,
      messages: initialMessages,
      tags: params.tags ?? [],
      created_at: now,
      updated_at: now,
      started_at: undefined,
      completed_at: undefined,
      expires_at: params.expires_at,
    }

    await this.upsertTask(task)

    // 发布事件
    this.publishAdminEvent('admin.task_created', { task })

    return { task }
  }

  /**
   * Trigger a manager-native memory graph rebuild.  This intentionally does not
   * create an Admin Task: the old task lifecycle cannot observe manager-owned
   * workers and would otherwise remain pending forever.
   */
  private async handleRebuildMemoryGraph(): Promise<{ accepted: true }> {
    const description =
      '你必须在当前 manager episode 直接完成长期记忆图谱的覆盖式重建，不要派 worker，也不要调用 Skill（本指令已经内联完整建链规则）：\n'
      + '1) 用 mcp__crab-memory__list_entries({ status: "confirmed", limit, offset }) 翻页遍历全部 confirmed 条目；\n'
      + '2) 对每条 N，用 mcp__crab-memory__search_long_term({ query: <N 的 brief>, filters: { status: "confirmed" }, k: 5 }) 找候选；默认不连，只有具体且有信息量的关系才连；\n'
      + '3) relation 只能是 refines（N 细化候选）、depends_on（N 依赖候选）、part_of（N 是候选的一部分）、related（确有跨条目引用价值时的最后兜底）；严禁仅因同项目/同主题/相似就连，近重复不连，related 对称关系只保留一个方向，不重复 source_cases/invalidated_by 已表达的边；\n'
      + '4) 对每一条 N 都调用 mcp__crab-memory__set_memory_links({ id: <N.id>, links: [...] }) 覆盖完整新列表，无有效关系时必须传 links:[] 以清掉旧边；\n'
      + '5) 完成后报告遍历条目数、清空条目数、新建链接数和 relation 分布。'
    await this.callAgentRpc('trigger_schedule', {
      schedule_id: 'memory-graph-rebuild',
      trigger_id: generateId(),
      schedule_name: '重建长期记忆图谱',
      title: '重建长期记忆图谱',
      description,
      target_session: {
        channel_id: 'admin-web',
        session_id: 'system-tasks',
        type: 'private',
      },
      is_builtin: true,
    })
    return { accepted: true }
  }

  private async handleGetTask(params: GetTaskParams): Promise<{ task: Task }> {
    const task = this.tasks.get(params.task_id)
    if (!task) {
      throw new Error(AdminErrorCode.TASK_NOT_FOUND)
    }
    return { task }
  }

  // ============================================================================
  // TaskGoal 协议方法（spec: 2026-05-23-goal-mode-design.md §3）
  // ============================================================================

  private async handleSetTaskGoal(
    params: SetTaskGoalParams,
  ): Promise<SetTaskGoalResult> {
    const task = this.tasks.get(params.task_id)
    if (!task) throw new Error(AdminErrorCode.TASK_NOT_FOUND)
    // 反 specification-gaming 的"active goal 不可自改"锁，已移到 engine 侧 set_task_goal 工具的
    // "改目标券"门控（人类 supplement 到达才发券，worker 无券不能重设）。admin 这里不再硬拒——
    // 它只是唯一调用方（worker 工具）的执行端；终态（blocked/cleared/complete/budget_limited）
    // 重设续作也走这条路。
    // spec: 2026-05-26-goal-audit-loop-completion §2.3
    const now = generateTimestamp()
    const goal = buildNewTaskGoal({
      objective: params.objective,
      acceptance_criteria: params.acceptance_criteria,
      ...(params.token_budget !== undefined ? { token_budget: params.token_budget } : {}),
    }, now)
    task.goal = goal
    task.updated_at = now
    await this.upsertTask(task)
    this.publishAdminEvent('admin.task_updated', { task })
    return { task }
  }

  private async handleAppendTaskGoalAuditEntry(
    params: AppendTaskGoalAuditEntryParams,
  ): Promise<AppendTaskGoalAuditEntryResult> {
    const task = this.tasks.get(params.task_id)
    if (!task) throw new Error(AdminErrorCode.TASK_NOT_FOUND)
    if (!task.goal) throw new Error(`task ${params.task_id} 没有 goal，无法追加 audit 历史`)
    const now = generateTimestamp()
    task.goal = appendAuditEntry(task.goal, params.entry, now)

    // 系统兜底：连续 N 次 audit fail 且 failed_criteria 集合一致 → 自动 transition blocked
    // spec: 2026-05-23-goal-mode-design §2.7 / 2026-05-26-goal-audit-loop-completion §2.2
    if (shouldAutoBlock(task.goal, TASK_GOAL_BLOCKED_THRESHOLD)) {
      task.goal = transitionGoalStatus(task.goal, 'blocked', now)
    }

    task.updated_at = now
    await this.upsertTask(task)
    this.publishAdminEvent('admin.task_updated', { task })
    return { task }
  }

  private async handleIncrementTaskGoalTokens(
    params: IncrementTaskGoalTokensParams,
  ): Promise<IncrementTaskGoalTokensResult> {
    const task = this.tasks.get(params.task_id)
    if (!task) throw new Error(AdminErrorCode.TASK_NOT_FOUND)
    if (!task.goal) return { task } // noop：无 goal 不累加
    const now = generateTimestamp()
    const nextGoal = incrementTokens(task.goal, params.delta, now)
    if (nextGoal === task.goal) {
      // 非 active goal：incrementTokens 返回原 goal 引用，无实际变更，跳过 touch + event
      return { task }
    }
    task.goal = nextGoal
    task.updated_at = now
    await this.upsertTask(task)
    this.publishAdminEvent('admin.task_updated', { task })
    return { task }
  }

  private async handleCompleteTaskGoal(
    params: CompleteTaskGoalParams,
  ): Promise<CompleteTaskGoalResult> {
    const task = this.tasks.get(params.task_id)
    if (!task) throw new Error(AdminErrorCode.TASK_NOT_FOUND)
    if (!task.goal) throw new Error(`task ${params.task_id} 没有 goal，无法 complete`)
    const now = generateTimestamp()
    task.goal = transitionGoalStatus(task.goal, 'complete', now)
    task.updated_at = now
    await this.upsertTask(task)
    this.publishAdminEvent('admin.task_updated', { task })
    return { task }
  }

  private async handleClearTaskGoal(
    params: ClearTaskGoalParams,
  ): Promise<ClearTaskGoalResult> {
    const task = this.tasks.get(params.task_id)
    if (!task) throw new Error(AdminErrorCode.TASK_NOT_FOUND)
    if (!task.goal) {
      // 无 goal 视为幂等成功，不抛错
      return { task }
    }
    if (task.goal.status !== 'active') {
      throw new Error(`task ${params.task_id} 的 goal 当前 status=${task.goal.status}，不可清除`)
    }
    const now = generateTimestamp()
    task.goal = transitionGoalStatus(task.goal, 'cleared', now)
    task.updated_at = now
    await this.upsertTask(task)
    this.publishAdminEvent('admin.task_updated', { task })
    return { task }
  }

  /**
   * `/目标 <task-id>`：显示某 task 的 goal 详情。
   * Spec: 2026-05-25-goal-slash-commands-design.md §4.1 / §5.2
   */
  private async handleGoalShowSlash(
    channelId: ModuleId,
    message: ChannelMessageRef,
    body: string,
  ): Promise<boolean> {
    const input = body.slice(GOAL_SHOW_PREFIX.length).trim()
    const activeTasks = this.listActiveTasksForChannelSession(
      channelId,
      message.session.session_id,
    )
    let text: string
    if (input.length === 0) {
      text = formatMissingIdResponse('/目标', activeTasks)
    } else {
      const r = resolveTaskByShortIdPrefix(input, activeTasks)
      if (r.kind === 'invalid-input') {
        text = `[系统响应 /目标 ${input}]\n${r.reason}`
      } else if (r.kind === 'not-found') {
        text = formatGoalShowNotFound(input, activeTasks)
      } else if (r.kind === 'ambiguous') {
        text = formatGoalShowNotFound(input, r.candidates)
      } else {
        text = r.task.goal
          ? formatGoalShowResponse(input, r.task)
          : formatGoalShowNoGoal(input, r.task)
      }
    }
    return this.sendSlashResponse(channelId, message.session.session_id, text)
  }

  /**
   * `/清除目标 <task-id>`：清除某 task 的 goal。
   * Spec: 2026-05-25-goal-slash-commands-design.md §4.2 / §5.2
   */
  private async handleGoalClearSlash(
    channelId: ModuleId,
    message: ChannelMessageRef,
    body: string,
  ): Promise<boolean> {
    const input = body.slice(GOAL_CLEAR_PREFIX.length).trim()
    const activeTasks = this.listActiveTasksForChannelSession(
      channelId,
      message.session.session_id,
    )
    let text: string
    if (input.length === 0) {
      text = formatMissingIdResponse('/清除目标', activeTasks)
    } else {
      const r = resolveTaskByShortIdPrefix(input, activeTasks)
      if (r.kind === 'invalid-input') {
        text = `[系统响应 /清除目标 ${input}]\n${r.reason}`
      } else if (r.kind === 'not-found') {
        text = `[系统响应 /清除目标 ${input}]\n未找到 task ${input}（前缀匹配无果）。`
      } else if (r.kind === 'ambiguous') {
        text = formatGoalClearAmbiguous(input, r.candidates)
      } else if (!r.task.goal) {
        text = `[系统响应 /清除目标 ${input}]\n该 task 没有 goal，无需清除。`
      } else if (r.task.goal.status !== 'active') {
        text = formatGoalClearAlreadyTerminal(input, r.task.goal.status)
      } else {
        try {
          await this.handleClearTaskGoal({ task_id: r.task.id })
          text = formatGoalClearResponse(input, r.task.id)
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          text = `[系统响应 /清除目标 ${input}]\n清除失败：${msg}`
        }
      }
    }
    return this.sendSlashResponse(channelId, message.session.session_id, text)
  }

  /**
   * `/目标列表`：列出当前 channel + session 的 active task。
   * Spec: 2026-05-25-goal-slash-commands-design.md §4.3 / §5.2
   */
  private async handleGoalListSlash(
    channelId: ModuleId,
    message: ChannelMessageRef,
  ): Promise<boolean> {
    const activeTasks = this.listActiveTasksForChannelSession(
      channelId,
      message.session.session_id,
    )
    const text = formatGoalListResponse(activeTasks)
    return this.sendSlashResponse(channelId, message.session.session_id, text)
  }

  /** `/目标` 或 `/清除目标`（漏 id）的引导话术 */
  private async handleGoalSlashMissingId(
    channelId: ModuleId,
    message: ChannelMessageRef,
    body: string,
  ): Promise<boolean> {
    const command = body === GOAL_SHOW_BARE ? '/目标' : '/清除目标'
    const activeTasks = this.listActiveTasksForChannelSession(
      channelId,
      message.session.session_id,
    )
    const text = formatMissingIdResponse(command, activeTasks)
    return this.sendSlashResponse(channelId, message.session.session_id, text)
  }

  /**
   * 取"当前 channel + session 的活跃任务清单"——跟 agent dispatcher fetchActiveTasks
   * 同一规则（spec 2026-05-19 §3.2 + protocol-agent-v2.md §5.1）。
   *
   * 过滤规则：
   * - status ∈ {pending, planning, executing, waiting_human}
   * - source.channel_id + source.session_id 完全匹配
   * - 排除 trigger_type='scheduled'
   */
  private listActiveTasksForChannelSession(
    channelId: ModuleId,
    sessionId: string,
  ): Task[] {
    const ACTIVE_STATUSES: ReadonlySet<TaskStatus> = new Set([
      'pending', 'planning', 'executing', 'waiting_human',
    ])
    return Array.from(this.tasks.values()).filter((t) => {
      if (!ACTIVE_STATUSES.has(t.status)) return false
      if (t.source.channel_id !== channelId) return false
      if (t.source.session_id !== sessionId) return false
      if (t.source.trigger_type === 'scheduled') return false
      return true
    })
  }

  /**
   * 通用：发送 [系统响应 ...] 话术给 channel 的 session。
   * 跟 replyClaimHint 的范式一致但不走 5 分钟节流（slash 是 master 主动操作，要立刻响应）。
   */
  private async sendSlashResponse(
    channelId: ModuleId,
    sessionId: string,
    text: string,
  ): Promise<boolean> {
    try {
      const modules = await this.rpcClient.resolve(
        { module_id: channelId },
        this.config.moduleId,
      )
      if (modules.length === 0) {
        console.warn(`[Admin] sendSlashResponse: channel module ${channelId} not resolvable`)
        return false
      }
      const result = await this.rpcClient.call<unknown, { platform_message_id?: string; sent_at?: string }>(
        modules[0].port,
        'send_message',
        { session_id: sessionId, content: { type: 'text', text } },
        this.config.moduleId,
      )
      return Boolean(result?.platform_message_id && result.sent_at)
    } catch (err) {
      console.warn(`[Admin] sendSlashResponse failed for ${channelId}:`, err)
      return false
    }
  }

  private async handleListTasks(params: ListTasksParams): Promise<{ items: Task[]; pagination: { page: number; page_size: number; total_items: number; total_pages: number } }> {
    let tasks = Array.from(this.tasks.values())

    // 过滤
    if (params.filter) {
      const filter = params.filter

      if (filter.status) {
        const statuses = Array.isArray(filter.status) ? filter.status : [filter.status]
        tasks = tasks.filter((t) => statuses.includes(t.status))
      }
      if (filter.priority) {
        const priorities = Array.isArray(filter.priority) ? filter.priority : [filter.priority]
        tasks = tasks.filter((t) => priorities.includes(t.priority))
      }
      if (filter.worker_agent_id) {
        tasks = tasks.filter((t) => t.worker_agent_id === filter.worker_agent_id)
      }
      if (filter.source_channel_id) {
        tasks = tasks.filter((t) => t.source.channel_id === filter.source_channel_id)
      }
      if (filter.source_session_id) {
        tasks = tasks.filter((t) => t.source.session_id === filter.source_session_id)
      }
      if (filter.source_friend_id) {
        tasks = tasks.filter((t) => t.source.friend_id === filter.source_friend_id)
      }
      if (filter.tags && filter.tags.length > 0) {
        tasks = tasks.filter((t) => filter.tags!.some((tag) => t.tags.includes(tag)))
      }
      if (filter.search) {
        const searchLower = filter.search.toLowerCase()
        // spec 2026-06-09-task-trace-tool-unification.md §4.2:
        // 旧字段 t.description 已删；改匹 title + task.messages[].content
        // （"按聊天细节词查找已结束 task"的命中字段）
        tasks = tasks.filter(
          (t) =>
            t.title.toLowerCase().includes(searchLower) ||
            t.messages.some((m) => m.content.toLowerCase().includes(searchLower))
        )
      }
      if (filter.created_after) {
        tasks = tasks.filter((t) => t.created_at >= filter.created_after!)
      }
      if (filter.created_before) {
        tasks = tasks.filter((t) => t.created_at <= filter.created_before!)
      }
    }

    // 排序
    if (params.sort) {
      const { field, order } = params.sort
      tasks.sort((a, b) => {
        let comparison = 0
        switch (field) {
          case 'created_at':
            comparison = a.created_at.localeCompare(b.created_at)
            break
          case 'updated_at':
            comparison = a.updated_at.localeCompare(b.updated_at)
            break
          case 'priority': {
            const priorityOrder: Record<TaskPriority, number> = { low: 0, normal: 1, high: 2, urgent: 3 }
            comparison = priorityOrder[a.priority] - priorityOrder[b.priority]
            break
          }
          case 'status': {
            const statusOrder: Record<TaskStatus, number> = {
              pending: 0, planning: 1, executing: 2, waiting_human: 3, waiting: 4,
              completed: 5, failed: 6, cancelled: 7
            }
            comparison = statusOrder[a.status] - statusOrder[b.status]
            break
          }
        }
        return order === 'desc' ? -comparison : comparison
      })
    } else {
      // 默认按创建时间倒序
      tasks.sort((a, b) => b.created_at.localeCompare(a.created_at))
    }

    // 分页
    const page = params.page ?? 1
    const pageSize = params.page_size ?? 20
    const total = tasks.length
    const totalPages = Math.ceil(total / pageSize)
    const offset = (page - 1) * pageSize
    tasks = tasks.slice(offset, offset + pageSize)

    return {
      items: tasks,
      pagination: {
        page,
        page_size: pageSize,
        total_items: total,
        total_pages: totalPages,
      },
    }
  }

  /**
   * 所有 task 状态变更的统一入口。维护派生字段、校验状态机、断言不变量、发布事件。
   *
   * **In-place mutation**：本方法用 `Object.assign(task, applyDerivedFields(task,...))`
   * 把派生字段写回入参 `task`，保留对象引用——`this.tasks.get(id)` 拿到的引用、
   * RPC 返回的 `{ task }` 引用、外层 caller 持有的引用都会同时反映新状态。
   * 不要按 `applyDerivedFields` 的纯函数语义复制一份去做事——会跟内存 Map 失同步。
   *
   * 不持久化（upsertTask 由调用方负责）。不发额外事件（admin.task_cancelled 由
   * cancel 路径自行追发）。
   *
   * 任何直接 mutate task.status 的新代码 = bug。如发现需要绕过本方法的场景，
   * 优先检查是不是 VALID_TRANSITIONS 缺一条；不是的话再考虑加 opt。
   */
  /**
   * @deprecated **P7 cutover 时删除**（protocol-agent-v3 §5.2 / §9.2）。task 状态机在 v3 里
   * 属于 agent 台账，替代者是 `WorkerHarness` 的状态迁移（写台账 + 由 agent 发
   * `agent.task_status_changed`）。本方法体内的 `admin.task_status_changed` 发布点即 v3 要
   * 退役的两处 task 事件发布点之二（另一处在 `handleReviveTaskForSupplement`）。
   * P5 只加注记、**行为不变**。
   */
  private applyStatusTransition(
    task: Task,
    newStatus: TaskStatus,
    opts: {
      error?: string
      pendingQuestion?: string | null
    } = {},
  ): void {
    const oldStatus = task.status
    if (!VALID_TRANSITIONS[oldStatus].includes(newStatus)) {
      // 静默会让 caller（含 bestEffortRpc）吞错——SSOT 重整后约定：所有拒绝必须可见，
      // 否则 drift 会累积。caller 决定要不要重试 / 走 reconciliation 兜底，但本层必须记录。
      console.warn(
        `[Admin] applyStatusTransition rejected: task=${task.id} ${oldStatus} → ${newStatus} not in VALID_TRANSITIONS`
      )
      throw new Error(AdminErrorCode.INVALID_STATUS_TRANSITION)
    }

    const next = applyDerivedFields(task, newStatus, generateTimestamp(), {
      error: opts.error,
      pendingQuestion: opts.pendingQuestion,
    })
    Object.assign(task, next)
    assertTaskInvariants(task)

    this.publishAdminEvent('admin.task_status_changed', {
      task_id: task.id,
      old_status: oldStatus,
      new_status: newStatus,
    })

    // Master Chat 状态卡推送：admin-web 来源任务的所有状态变更都经此咽喉
    if (task.source.channel_id === 'admin-web') {
      this.chatManager?.pushTaskUpdate(buildChatTaskSnapshot(task))
    }
  }

  private async handleUpdateTaskStatus(params: UpdateTaskStatusParams): Promise<{ task: Task }> {
    const task = this.tasks.get(params.task_id)
    if (!task) {
      throw new Error(AdminErrorCode.TASK_NOT_FOUND)
    }

    this.applyStatusTransition(task, params.status, {
      error: params.error,
      pendingQuestion: params.pending_question,
    })

    // 应用层副作用（不属于状态机）
    if (params.result) {
      task.result = params.result
    }

    await this.upsertTask(task)

    // 任务完成时推进关联 Schedule 的 watermark
    if (params.status === 'completed') {
      const scheduleId = task.input?.schedule_id
      if (typeof scheduleId === 'string') {
        const schedule = this.schedules.get(scheduleId)
        if (schedule) {
          // 优先用任务声明的窗口终点（input.ingestion_time_end，触发时渲染的 {{datetime}}）。
          // 用 completed_at 会把任务执行期间 [触发时刻, 完成时刻) 入库的条目
          // 永久排除在后续增量窗口之外。
          const windowEnd = task.input?.ingestion_time_end
          const updated: Schedule = {
            ...schedule,
            watermark: typeof windowEnd === 'string' && windowEnd
              ? windowEnd
              : task.completed_at ?? task.updated_at,
            updated_at: task.updated_at,
          }
          this.schedules.set(scheduleId, updated)
          this.saveData().catch(() => {})
        }
      }
    }

    return { task }
  }

  private async handleUpdateTaskOutcome(params: {
    task_id: TaskId
    outcome_brief?: string
    process_highlights?: string[]
  }): Promise<{ task: Task }> {
    const task = this.tasks.get(params.task_id)
    if (!task) {
      throw new Error(AdminErrorCode.TASK_NOT_FOUND)
    }
    // task.result 必须存在：调用方应当先 update_task_status('completed'|'failed') 写入 outcome+finished_at，
    // 再调本方法 patch outcome_brief/process_highlights。缺失说明调用顺序错了，宁可显式报错也不要静默假设 outcome。
    if (!task.result) {
      throw new Error('update_task_outcome called before task.result was initialized (caller must update_task_status first)')
    }
    task.result = {
      ...task.result,
      ...(params.outcome_brief !== undefined ? { outcome_brief: params.outcome_brief } : {}),
      ...(params.process_highlights !== undefined ? { process_highlights: params.process_highlights } : {}),
    }
    task.updated_at = generateTimestamp()
    await this.upsertTask(task)
    return { task }
  }

  private async handleAssignWorker(params: AssignWorkerParams): Promise<{ task: Task }> {
    const task = this.tasks.get(params.task_id)
    if (!task) {
      throw new Error(AdminErrorCode.TASK_NOT_FOUND)
    }

    if (task.worker_agent_id && task.worker_agent_id !== params.worker_agent_id) {
      throw new Error(AdminErrorCode.TASK_ALREADY_ASSIGNED)
    }

    task.worker_agent_id = params.worker_agent_id
    task.updated_at = generateTimestamp()

    await this.upsertTask(task)

    // 发布事件
    this.publishAdminEvent('admin.task_assigned', {
      task_id: task.id,
      worker_agent_id: params.worker_agent_id,
    })

    return { task }
  }

  private async handleUpdatePlan(params: UpdatePlanParams): Promise<{ task: Task }> {
    const task = this.tasks.get(params.task_id)
    if (!task) {
      throw new Error(AdminErrorCode.TASK_NOT_FOUND)
    }

    task.plan = params.plan
    task.updated_at = generateTimestamp()

    await this.upsertTask(task)

    // 发布事件
    this.publishAdminEvent('admin.task_plan_updated', {
      task_id: task.id,
      plan: params.plan,
    })

    if (task.source.channel_id === 'admin-web') {
      this.chatManager?.pushTaskUpdate(buildChatTaskSnapshot(task))
    }

    return { task }
  }

  private async handleAppendMessage(params: AppendMessageParams): Promise<{ message: TaskMessage }> {
    const task = this.tasks.get(params.task_id)
    if (!task) {
      throw new Error(AdminErrorCode.TASK_NOT_FOUND)
    }

    const message: TaskMessage = {
      id: generateId(),
      role: params.role,
      content: params.content,
      timestamp: generateTimestamp(),
      ...(params.source ? { source: params.source } : {}),
      ...(params.agent_intent ? { agent_intent: params.agent_intent } : {}),
    }

    task.messages.push(message)
    task.updated_at = generateTimestamp()

    await this.upsertTask(task)

    // worker 回复消息的任务归属反向回填：agent 出站成功后调本方法记录 task.messages，
    // source.platform_message_id 即聊天 message_id（admin-web 伪 channel send_message 的返回值）
    if (
      task.source.channel_id === 'admin-web' &&
      params.role === 'agent' &&
      params.source?.platform_message_id
    ) {
      this.chatManager?.tagMessageTask(params.source.platform_message_id, task.id).catch(() => {})
    }

    return { message }
  }

  private async handleGetTaskMessages(params: GetTaskMessagesParams): Promise<{ items: TaskMessage[]; pagination: { page: number; page_size: number; total_items: number; total_pages: number } }> {
    const task = this.tasks.get(params.task_id)
    if (!task) {
      throw new Error(AdminErrorCode.TASK_NOT_FOUND)
    }

    let messages = [...task.messages]

    // 过滤消息角色
    if (params.role && params.role.length > 0) {
      messages = messages.filter((m) => params.role!.includes(m.role))
    }

    // 分页
    const page = params.page ?? 1
    const pageSize = params.page_size ?? 20
    const total = messages.length
    const totalPages = Math.ceil(total / pageSize)
    const offset = (page - 1) * pageSize
    messages = messages.slice(offset, offset + pageSize)

    return {
      items: messages,
      pagination: {
        page,
        page_size: pageSize,
        total_items: total,
        total_pages: totalPages,
      },
    }
  }

  private async handleGetTaskStats(): Promise<TaskStats> {
    const tasks = Array.from(this.tasks.values())

    const stats: TaskStats = {
      total: tasks.length,
      by_status: {
        pending: 0,
        planning: 0,
        executing: 0,
        waiting_human: 0,
        waiting: 0,
        completed: 0,
        failed: 0,
        cancelled: 0,
      },
      by_priority: {
        low: 0,
        normal: 0,
        high: 0,
        urgent: 0,
      },
    }

    for (const task of tasks) {
      stats.by_status[task.status]++
      stats.by_priority[task.priority]++
    }

    return stats
  }

  /**
   * spec §4.4: 按 task 个数清理。
   *
   * 1. 拉终态 task (status ∈ {completed, failed, cancelled}) + 有 completed_at
   * 2. 按 completed_at 倒序取第 max_count 个的 completed_at 作为 cutoff
   * 3. 删 cutoff 之前的所有 task 持久化条目 + 透传 agent cleanup_old_traces_by_count
   *    （估算 max_count * 3 trace 作为粗略 boundary —— 真正按日期粒度精确清理需要 agent 加新 RPC,
   *    本 Phase 3 用近似版本，等使用反馈再优化）
   * 4. 活跃 task 不计入配额、不删
   */
  private async handleCleanupOldTasksByCount(params: CleanupOldTasksByCountParams): Promise<CleanupOldTasksByCountResult> {
    this.assertIngressOpen()
    const maxCount = params.max_count
    const dryRun = params.dry_run ?? false
    if (!Number.isFinite(maxCount) || maxCount < 1) {
      return { affected_count: 0, affected_bytes: 0, deleted_trace_ids: [] }
    }

    const terminalTasks = Array.from(this.tasks.values())
      .filter((t) => t.status === 'completed' || t.status === 'failed' || t.status === 'cancelled')
      .filter((t) => t.completed_at != null)
      .sort((a, b) => (b.completed_at ?? '').localeCompare(a.completed_at ?? ''))

    if (terminalTasks.length <= maxCount) {
      return { affected_count: 0, affected_bytes: 0, deleted_trace_ids: [] }
    }

    const boundary = terminalTasks[maxCount - 1]
    const cutoff = boundary.completed_at!
    const tasksToDelete = terminalTasks.filter((t) => (t.completed_at ?? '') < cutoff)

    // P6-A §9.6：agent 侧 cleanup_old_traces_by_count 已退役；本方法只做本地 task 持久化清理。
    if (!dryRun) {
      for (const t of tasksToDelete) {
        this.tasks.delete(t.id)
      }
      await this.saveTasks()
    }

    return {
      affected_count: tasksToDelete.length,
      affected_bytes: 0,
      deleted_trace_ids: [],
    }
  }

  async runWaitingHumanTimeoutScan(): Promise<void> {
    const now = Date.now()
    const expiredTasks: Task[] = []
    for (const task of this.tasks.values()) {
      if (task.status !== 'waiting_human') continue
      if (!task.waiting_human_at) continue  // 防御：若字段缺失跳过
      const waitingAt = new Date(task.waiting_human_at).getTime()
      if (now - waitingAt < AdminModule.WAITING_HUMAN_TIMEOUT_MS) continue
      expiredTasks.push(task)
    }

    for (const task of expiredTasks) {
      // Legacy Admin task 只在本地归档中落 failed；v3 没有可按该 task id 叫停的 Agent worker。
      // 人类事后回复由 manager/ledger 新路径处理，不再复活旧 ResumeCheckpoint loop。
      try {
        await this.handleUpdateTaskStatus({
          task_id: task.id,
          status: 'failed',
          error: '超时未收到人类回复（24h），任务自动失败',
        })
      } catch (err) {
        console.error(`[Admin] Failed to timeout task ${task.id}:`, err)
      }
    }
  }

  /**
   * 永久删除 task（spec 2026-06-09 §4.3 后续 — UI 清理"测试消息"堆积的辅助 RPC）。
   *
   * 仅允许删除终态归档记录；活跃 task（pending/planning/executing/waiting_human/waiting）拒绝删。
   * legacy Admin task cancellation RPC 已退役，不再通过 Admin task id 控制 Agent worker。
   *
   * agent 侧的 trace 数据不受影响（仍在 traces-*.jsonl）；要清 trace 走 cleanup_old_tasks_by_count。
   */
  private async handleDeleteTask(params: { task_id: string }): Promise<{ deleted: boolean }> {
    const task = this.tasks.get(params.task_id)
    if (!task) {
      throw new Error(AdminErrorCode.TASK_NOT_FOUND)
    }
    const isActive = task.status === 'pending' || task.status === 'planning'
      || task.status === 'executing' || task.status === 'waiting_human' || task.status === 'waiting'
    if (isActive) {
      throw new Error('TASK_STILL_ACTIVE: 活跃 task 不能直接删除，请等待其进入终态')
    }
    this.tasks.delete(params.task_id)
    await this.saveTasks()
    // 不 publish admin.task_deleted 事件 —— 该事件不在 AdminEventPayloads enum；
    // 订阅者无人监听 task 删除（cancelTask 也只发 admin.task_cancelled）。
    return { deleted: true }
  }

  // ============================================================================
  // Schedule 协议方法
  // ============================================================================

  /**
   * 校验 target_session 字段。
   *
   * 当前只做轻量校验：
   * - channel_id / session_id 非空
   * - type 必须是 'private' | 'group'
   *
   * channel 注册存在性 / channel 侧 session 存在性 / type 一致性 校验延后（follow-up）。
   * 因为 schedule 可能在 channel 还未启动时创建（先配后用），过严校验会阻塞合法场景。
   */
  private validateTargetSession(target: ScheduleTargetSession): void {
    if (!target.channel_id || typeof target.channel_id !== 'string') {
      throw new Error('target_session.channel_id is required and must be a non-empty string')
    }
    if (!target.session_id || typeof target.session_id !== 'string') {
      throw new Error('target_session.session_id is required and must be a non-empty string')
    }
    if (target.type !== 'private' && target.type !== 'group') {
      throw new Error(`target_session.type must be 'private' or 'group', got: ${String(target.type)}`)
    }
  }

  private normalizeScheduleScript(input: ScheduleScriptInput): ScheduleScript {
    if (Object.prototype.hasOwnProperty.call(input, 'source_sha256')) {
      throw new Error('INVALID_PARAMS')
    }
    if (typeof input.source !== 'string' || input.source.trim().length === 0) {
      throw new Error('INVALID_PARAMS')
    }
    if (Buffer.byteLength(input.source, 'utf8') > 64 * 1024) {
      throw new Error('INVALID_PARAMS')
    }
    const timeout = input.timeout_seconds ?? 120
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 600) {
      throw new Error('INVALID_PARAMS')
    }
    if (input.deliver_result !== undefined && typeof input.deliver_result !== 'boolean') {
      throw new Error('INVALID_PARAMS')
    }
    if (input.deliver_condition !== undefined
      && (typeof input.deliver_condition !== 'string'
        || !SCHEDULE_SCRIPT_DELIVER_CONDITIONS.has(input.deliver_condition))) {
      throw new Error('INVALID_PARAMS')
    }
    const deliverResult = input.deliver_result ?? false
    if (!deliverResult && input.deliver_condition !== undefined && input.deliver_condition !== 'always') {
      throw new Error('INVALID_PARAMS')
    }
    return {
      source: input.source,
      source_sha256: crypto.createHash('sha256').update(input.source, 'utf8').digest('hex'),
      timeout_seconds: timeout,
      deliver_result: deliverResult,
      ...(deliverResult ? { deliver_condition: input.deliver_condition ?? 'always' } : {}),
    }
  }

  private scheduleView(schedule: Schedule, includeSource = false): ScheduleView {
    if (!schedule.script) return { ...schedule }
    const { source, ...script } = schedule.script
    return { ...schedule, script: includeSource ? { ...script, source } : script }
  }

  private async handleCreateSchedule(params: CreateScheduleParams): Promise<{ schedule: ScheduleView }> {
    this.assertIngressOpen()
    this.assertSchedulesReadable()
    // 验证 cron 表达式
    if (params.trigger.type === 'cron') {
      if (!this.isValidCronExpression(params.trigger.expression)) {
        throw new Error(AdminErrorCode.INVALID_CRON_EXPRESSION)
      }
    }

    // 验证 once 触发时间
    if (params.trigger.type === 'once') {
      const ts = new Date(params.trigger.execute_at).getTime()
      if (Number.isNaN(ts)) {
        throw new Error(`Invalid execute_at: "${params.trigger.execute_at}" is not a valid ISO 8601 date`)
      }
    }
    if (params.trigger.type === 'interval'
      && (!Number.isFinite(params.trigger.seconds) || params.trigger.seconds <= 0)) {
      throw new Error('INVALID_PARAMS')
    }

    const targetSession = params.target_session ?? {
      channel_id: 'admin-web' as ModuleId,
      session_id: 'system-tasks' as SessionId,
      type: 'private' as const,
    }
    this.validateTargetSession(targetSession)

    const isAdminChatMaster = isAdminChatMasterIdentity(params.creator_friend_id, targetSession)
    if (params.creator_friend_id !== undefined
      && !isAdminChatMaster
      && !this.friends.has(params.creator_friend_id)) {
      throw new Error(`creator_friend_id ${params.creator_friend_id} not found`)
    }

    const hasTemplate = params.task_template !== undefined
    const hasScript = params.script !== undefined
    if (hasTemplate === hasScript) throw new Error('INVALID_PARAMS')

    const now = generateTimestamp()
    const schedule: Schedule = {
      id: generateId(),
      name: params.name,
      description: params.description,
      enabled: params.enabled ?? true,
      trigger: params.trigger,
      ...(params.task_template ? { task_template: params.task_template } : {}),
      ...(params.script ? { script: this.normalizeScheduleScript(params.script) } : {}),
      last_triggered_at: undefined,
      next_trigger_at: this.calculateNextTriggerTime(params.trigger),
      execution_count: 0,
      last_task_id: undefined,
      creator_friend_id: params.creator_friend_id,
      created_at: now,
      updated_at: now,
      target_session: targetSession,
    }

    this.schedules.set(schedule.id, schedule)
    this.scheduleEngine.add(schedule)
    await this.saveData()

    // 发布事件
    const view = this.scheduleView(schedule)
    this.publishAdminEvent('admin.schedule_created', { schedule: view })

    return { schedule: view }
  }

  private async handleGetSchedule(params: GetScheduleParams): Promise<{ schedule: ScheduleView }> {
    const schedule = this.schedules.get(params.schedule_id)
    if (!schedule) {
      throw new Error(AdminErrorCode.SCHEDULE_NOT_FOUND)
    }
    return { schedule: this.scheduleView(schedule, params.include_script_source === true) }
  }

  private async handleListSchedules(
    params: ListSchedulesParams,
  ): Promise<{ items: ScheduleView[]; pagination: { page: number; page_size: number; total_items: number; total_pages: number } }> {
    return this.listSchedules(params)
  }

  private async listSchedules(
    params: ListSchedulesParams,
    visible: (schedule: Schedule) => boolean = () => true,
  ): Promise<{ items: ScheduleView[]; pagination: { page: number; page_size: number; total_items: number; total_pages: number } }> {
    let schedules = Array.from(this.schedules.values()).filter(visible)

    // 过滤
    if (params.filter) {
      if (params.filter.enabled !== undefined) {
        schedules = schedules.filter((s) => s.enabled === params.filter!.enabled)
      }
      if (params.filter.trigger_type) {
        schedules = schedules.filter((s) => s.trigger.type === params.filter!.trigger_type)
      }
      if (params.filter.search) {
        const searchLower = params.filter.search.toLowerCase()
        schedules = schedules.filter(
          (s) =>
            s.name.toLowerCase().includes(searchLower) ||
            (s.description?.toLowerCase().includes(searchLower) ?? false)
        )
      }
    }

    // 按创建时间倒序
    schedules.sort((a, b) => b.created_at.localeCompare(a.created_at))

    // 分页
    const page = params.page ?? 1
    const pageSize = params.page_size ?? 20
    const total = schedules.length
    const totalPages = Math.ceil(total / pageSize)
    const offset = (page - 1) * pageSize
    schedules = schedules.slice(offset, offset + pageSize)

    return {
      items: schedules.map((schedule) => this.scheduleView(schedule)),
      pagination: {
        page,
        page_size: pageSize,
        total_items: total,
        total_pages: totalPages,
      },
    }
  }

  private async handleUpdateSchedule(params: UpdateScheduleParams): Promise<{ schedule: ScheduleView }> {
    this.assertIngressOpen()
    this.assertSchedulesReadable()
    const existing = this.schedules.get(params.schedule_id)
    if (!existing) {
      throw new Error(AdminErrorCode.SCHEDULE_NOT_FOUND)
    }

    if (Object.prototype.hasOwnProperty.call(params, 'target_session')
      || Object.prototype.hasOwnProperty.call(params, 'creator_friend_id')
      || Object.prototype.hasOwnProperty.call(params, 'is_builtin')) {
      throw new Error('INVALID_PARAMS')
    }
    const existingKind = existing.script ? 'script' : 'instruction'
    if (params.expected_content_kind !== undefined && params.expected_content_kind !== existingKind) {
      throw new RpcError('ADMIN_SCHEDULE_CONTENT_CHANGED', 'Schedule content changed')
    }

    if (this.isManagedBuiltinSchedule(existing)) {
      const expectedTrigger = this.getManagedBuiltinTrigger(existing.task_template!.type!)
      if (params.trigger !== undefined
        && JSON.stringify(params.trigger) !== JSON.stringify(expectedTrigger)) {
        throw new Error('INVALID_PARAMS')
      }
      if (params.task_template !== undefined
        && params.task_template?.type !== existing.task_template!.type) {
        throw new Error('INVALID_PARAMS')
      }
    }

    if (params.trigger !== undefined) {
      if (params.trigger.type === 'cron' && !this.isValidCronExpression(params.trigger.expression)) {
        throw new Error(AdminErrorCode.INVALID_CRON_EXPRESSION)
      }
      if (params.trigger.type === 'once' && Number.isNaN(new Date(params.trigger.execute_at).getTime())) {
        throw new Error('INVALID_PARAMS')
      }
      if (params.trigger.type === 'interval'
        && (!Number.isFinite(params.trigger.seconds) || params.trigger.seconds <= 0)) {
        throw new Error('INVALID_PARAMS')
      }
    }

    let taskTemplate = existing.task_template
    let script = existing.script
    if (params.task_template !== undefined) taskTemplate = params.task_template ?? undefined
    if (params.script !== undefined) script = params.script === null ? undefined : this.normalizeScheduleScript(params.script)
    if ((taskTemplate !== undefined) === (script !== undefined)) throw new Error('INVALID_PARAMS')

    const merged: Schedule = {
      ...existing,
      ...(params.name !== undefined ? { name: params.name } : {}),
      ...(params.description !== undefined ? { description: params.description } : {}),
      ...(params.enabled !== undefined ? { enabled: params.enabled } : {}),
      ...(params.trigger !== undefined ? { trigger: params.trigger } : {}),
      task_template: taskTemplate,
      script,
      target_session: existing.target_session ?? {
        channel_id: 'admin-web' as ModuleId,
        session_id: 'system-tasks' as SessionId,
        type: 'private' as const,
      },
      updated_at: generateTimestamp(),
    }
    const schedule: Schedule = {
      ...merged,
      next_trigger_at: this.calculateNextTriggerTime(merged.trigger),
    }

    if (this.systemExecutionTurns && params.enabled === false) await this.cancelSystemSchedule(existing)
    this.schedules.set(schedule.id, schedule)

    // 同步调度引擎
    if (params.enabled !== undefined && params.enabled !== existing.enabled) {
      if (params.enabled) {
        this.scheduleEngine.enable(schedule.id, schedule)
      } else {
        this.scheduleEngine.disable(schedule.id)
      }
    } else {
      this.scheduleEngine.update(schedule.id, schedule)
    }

    await this.saveData()

    // 发布事件
    const view = this.scheduleView(schedule)
    this.publishAdminEvent('admin.schedule_updated', { schedule: view })

    return { schedule: view }
  }

  private async handleDeleteSchedule(params: DeleteScheduleParams): Promise<{ deleted: true }> {
    this.assertIngressOpen()
    this.assertSchedulesReadable()
    const schedule = this.schedules.get(params.schedule_id)
    if (!schedule) {
      throw new Error(AdminErrorCode.SCHEDULE_NOT_FOUND)
    }

    if (schedule.is_builtin) {
      throw new Error('Cannot delete builtin schedule. Use update to disable it instead.')
    }

    if (this.systemExecutionTurns) await this.cancelSystemSchedule(schedule)
    this.scheduleEngine.remove(params.schedule_id)
    this.schedules.delete(params.schedule_id)
    await this.saveData()

    // 发布事件
    this.publishAdminEvent('admin.schedule_deleted', { schedule_id: params.schedule_id })

    return { deleted: true }
  }

  /**
   * 立即触发。普通 Schedule 的 `trigger_schedule` 仍是 manager fire-and-forget；
   * builtin memory_maintenance 由 Agent 先持久化 system task，再返回 task_id。
   */
  private async handleTriggerNow(params: TriggerNowParams): Promise<{
    accepted: true
    task_id?: string
  }> {
    this.assertSchedulesReadable()
    const schedule = this.schedules.get(params.schedule_id)
    if (!schedule) {
      throw new Error(AdminErrorCode.SCHEDULE_NOT_FOUND)
    }
    if (params.expected_content_kind !== undefined
      && params.expected_content_kind !== (schedule.script ? 'script' : 'instruction')) {
      throw new RpcError('ADMIN_SCHEDULE_CONTENT_CHANGED', 'Schedule content changed')
    }

    // 走统一触发链路（RPC → Agent trigger_schedule）
    const result = await this.handleScheduleTrigger(schedule)
    if (!result) {
      throw new Error('Schedule trigger failed: Agent not available or RPC error')
    }

    return {
      accepted: true,
      ...(result.task_id ? { task_id: result.task_id } : {}),
    }
  }

  // ============================================================================
  // Schedule 触发回调
  // ============================================================================

  private async handleConsumeDailyReflectionTrigger(
    params: { proof: string; payload_sha256: string },
    context?: RpcHandlerContext,
  ): Promise<{ consumed: true }> {
    const bearer = context?.authorizationBearer
    if (!bearer) throw new RpcError('UNAUTHORIZED', 'Missing runtime credential')
    await this.rpcClient.callModuleManagerSensitive(
      'verify_core_agent_runtime', { expected_module_id: 'crabot-agent' }, this.config.moduleId,
      { authorizationBearer: bearer },
    )
    if (!params || typeof params.proof !== 'string' || typeof params.payload_sha256 !== 'string'
      || this.dailyReflectionTriggers.get(params.proof) !== params.payload_sha256) {
      throw new RpcError('FORBIDDEN', 'Invalid daily reflection trigger proof')
    }
    this.dailyReflectionTriggers.delete(params.proof)
    return { consumed: true }
  }

  private async handleCompleteDailyReflection(
    params: CompleteDailyReflectionParams,
    context?: RpcHandlerContext,
  ): Promise<CompleteDailyReflectionResult> {
    const bearer = context?.authorizationBearer
    if (!bearer) throw new RpcError('UNAUTHORIZED', 'Missing runtime credential')
    await this.rpcClient.callModuleManagerSensitive(
      'verify_core_agent_runtime', { expected_module_id: 'crabot-agent' }, this.config.moduleId,
      { authorizationBearer: bearer },
    )
    if (!this.dataLoaded) throw new RpcError('UNAVAILABLE', 'Schedule data is not loaded')
    if (!params || typeof params.schedule_id !== 'string' || !params.schedule_id.trim()
      || typeof params.trigger_id !== 'string' || !params.trigger_id.trim()
      || typeof params.window_start !== 'string' || typeof params.window_end !== 'string'
      || !Number.isFinite(Date.parse(params.window_start)) || !Number.isFinite(Date.parse(params.window_end))
      || Date.parse(params.window_end) <= Date.parse(params.window_start) || Date.parse(params.window_end) > Date.now()
      || (params.expected_watermark !== undefined && (
        typeof params.expected_watermark !== 'string'
        || !Number.isFinite(Date.parse(params.expected_watermark))
        || Date.parse(params.expected_watermark) >= Date.parse(params.window_start)
      ))) {
      throw new RpcError('INVALID_PARAMS', 'Invalid daily reflection window')
    }
    const completion = (this.dailyReflectionCompletionLock ?? Promise.resolve()).catch(() => undefined).then(async () => {
      const schedule = this.schedules.get(params.schedule_id as ScheduleId)
      if (!schedule || !schedule.is_builtin || schedule.script || schedule.task_template?.type !== 'daily_reflection') {
        throw new RpcError('FORBIDDEN', 'Schedule is not builtin daily reflection')
      }
      const watermark = schedule.watermark ?? schedule.created_at
      const expectedBase = params.expected_watermark ?? params.window_start
      if (watermark !== expectedBase && watermark !== params.window_end) {
        throw new RpcError('CONFLICT', 'Daily reflection watermark changed')
      }
      const status = watermark === params.window_end ? 'already_applied' as const : 'applied' as const
      const updated = { ...schedule, watermark: params.window_end, updated_at: generateTimestamp() }
      this.schedules.set(schedule.id, updated)
      try {
        await this.saveData()
      } catch (error) {
        // Keep unrelated concurrent schedule edits; only undo this unconfirmed watermark.
        const current = this.schedules.get(schedule.id)
        if (current?.watermark === params.window_end) {
          this.schedules.set(schedule.id, { ...current, watermark: schedule.watermark })
        }
        throw error
      }
      if (this.schedules.get(schedule.id)?.watermark !== params.window_end) {
        throw new RpcError('CONFLICT', 'Daily reflection watermark changed during confirmation')
      }
      return { status, watermark: params.window_end }
    })
    this.dailyReflectionCompletionLock = completion
    try {
      return await completion
    } finally {
      if (this.dailyReflectionCompletionLock === completion) this.dailyReflectionCompletionLock = undefined
    }
  }

  private assertSchedulesReadable(): void {
    if (this.schedulesUnreadable) throw new RpcError('SERVICE_UNAVAILABLE', '请核实定时计划文件和访问权限后重启实例。')
  }

  private wakeSystemIntakes(): void {
    void this.systemScheduleDispatch?.wake()
    this.systemChannelDispatch?.wake()
    this.chatManager?.wakeSystemText()
  }

  private startSchedules(): void {
    if (this.systemExecutionTurns) {
      this.startSystemChannelIntake()
      this.systemTurns ??= new SystemExecutionTurn(
        params => this.rpcClient.callModuleManagerSensitive('system_execution_turn', params, this.config.moduleId, { timeoutMs: 2000 }),
        () => this.wakeSystemIntakes(),
      )
      if (this.cutoverActivated) this.chatManager?.startSystemTextDispatch(this.systemTurns)
      if (this.systemChannelStore && !this.systemChannelDispatch) {
        this.systemChannelDispatch = new SystemChannelDispatch(this.systemChannelStore, this.systemTurns,
          params => this.rpcClient.callModuleManagerSensitive('system_channel_handoff', params, this.config.moduleId, { timeoutMs: 4000 }),
          stage => console.warn(`[Admin] 渠道交接尚未核实（${stage}）。请核对原渠道和 Agent 模块状态，已尝试的消息只核对原结果。`))
        this.systemChannelDispatch.wake()
      }
    }
    if (this.schedulesUnreadable) return
    if (this.systemExecutionTurns && !this.systemScheduleDispatch) {
      const turns = this.systemTurns!
      let store: SystemScheduleIntake | undefined
      try {
        store = new SystemScheduleIntake(path.resolve(this.adminConfig.data_dir), {
          records: this.systemScheduleLimit, bytes: 8 * 1024 * 1024, lifetimeMs: 24 * 60 * 60 * 1000,
        })
        const review = store.restore(this.schedules, Date.now())
        if (review.attempted.length || review.expired.length) {
          console.warn(`[Admin] 定时交接待核实 ${review.attempted.length} 项，过期 ${review.expired.length} 项。请核对原任务记录，不会自动重发。`)
        }
        this.systemScheduleStore = store
        this.systemScheduleDispatch = this.createSystemScheduleDispatch(store, turns)
        void this.systemScheduleDispatch.wake()
      } catch {
        this.systemScheduleStore = undefined
        store?.close()
        console.error('[Admin] 无法核实本人定时受理记录，普通定时指令已暂停。请核对后台数据目录权限、原件和剩余空间后重启实例。')
      }
    }
    this.scheduleEngine.startAll(Array.from(this.schedules.values()))
  }

  private createSystemScheduleDispatch(store: SystemScheduleIntake, turns: SystemExecutionTurn): SystemScheduleDispatch {
    const guidance = {
      store: '无法核实定时记录。请保留原件，检查后台数据目录的权限、可用空间和相关日志。',
      prepare: '未能确认派发条件。请核对 Agent 状态、计划有效期、原会话和创建人权限。',
      turn: '未能确认执行机会仍有效。请检查执行保护和原任务记录。',
      send: '未确认 Agent 是否接收。请核对原任务和会话回复，系统不会自动重发。',
      confirm: 'Agent 已接收，后台未能确认记录已保存。请检查可用空间并核对原任务，系统不会自动重发。',
      event: 'Agent 已接收，触发通知发布失败。请核对原任务和会话回复，勿重复提交。',
      finish: '未确认执行机会已归还。请等待原服务核实或到期，若持续出现请检查执行保护。',
    }
    return new SystemScheduleDispatch(store, turns, {
      current: id => this.cutoverActivated ? this.schedules.get(id) : undefined,
      prepare: async plan => {
        const port = await this.ensureAgentPort()
        if (!port || !await this.authorizeSystemSchedule(plan, store)) return
        if (this.agentPort === port) return port
      },
      send: async (port, item) => {
        const s = item.schedule
        try {
          // An attempted RPC must not take the normal Agent reconnect-and-retry path.
          const result = await this.rpcClient.call<unknown, { accepted: true }>(port, 'trigger_schedule', {
            schedule_id: s.id, trigger_id: item.trigger_id, schedule_name: s.name,
            ...item.instruction, target_session: s.target_session,
            ...(s.creator_friend_id ? { creator_friend_id: s.creator_friend_id } : {}),
          }, this.config.moduleId)
          if (result?.accepted !== true) throw new Error('未收到原 Agent 的接收确认。')
        } catch (error) {
          if (error instanceof RpcCallError && error.code === 'AGENT_SCHEDULE_AUTH_REVOKED'
            && error.details?.disable_schedule === true) await this.revokeSystemSchedule(s, store)
          throw error
        }
      },
      confirmed: item => this.publishAdminEvent('admin.schedule_triggered', {
        schedule_id: item.schedule.id, trigger_id: item.trigger_id, trigger_type: item.schedule.trigger.type,
      }),
      report: stage => console.warn(`[Admin] 定时处理未完成（${stage}）。${guidance[stage]}`),
    })
  }

  private async stopSystemSchedules(): Promise<void> {
    const dispatch = this.systemScheduleDispatch
    const store = this.systemScheduleStore
    const turns = this.systemTurns, channel = this.systemChannelDispatch, channelStore = this.systemChannelStore
    this.systemChannelDispatch = undefined
    this.systemChannelStore = undefined
    this.systemChannelBindings.clear()
    this.systemScheduleDispatch = undefined
    this.systemScheduleStore = undefined
    this.scheduleAdmissions.clear()
    this.systemTurns = undefined
    try { await Promise.all([dispatch?.stop(), channel?.stop(), this.chatManager?.stopSystemTextDispatch(), turns?.stop()]) }
    catch { console.warn('[Admin] 定时执行机会归还未确认，等待原服务核实或到期。') }
    finally { store?.close(); channelStore?.close() }
  }

  private async cancelSystemSchedule(plan: Schedule): Promise<void> {
    if (!this.systemExecutionTurns || plan.is_builtin || plan.script || plan.task_template?.type === 'memory_curate') return
    if (!this.systemScheduleDispatch) throw new RpcError('SERVICE_UNAVAILABLE', '无法核实待办，请修复定时受理记录后再试。')
    await this.systemScheduleDispatch.cancel(plan.id)
    if (this.schedules.get(plan.id) !== plan) throw new RpcError('ADMIN_SCHEDULE_CONTENT_CHANGED', '定时计划已变化，请刷新后再试。')
  }

  private async revokeSystemSchedule(plan: Schedule, store: SystemScheduleIntake): Promise<void> {
    const current = this.schedules.get(plan.id)
    if (!current || this.systemScheduleStore !== store || !sameSchedulePlan(plan, current)) return
    await this.cancelSystemSchedule(current)
    if (this.systemScheduleStore !== store || !current.enabled) return
    this.scheduleEngine.disable(current.id)
    this.schedules.set(current.id, { ...current, enabled: false, updated_at: generateTimestamp() })
    await this.saveData()
  }

  private async authorizeSystemSchedule(plan: Schedule, store: SystemScheduleIntake): Promise<boolean> {
    const target = plan.target_session, creator = plan.creator_friend_id
    if (!target?.channel_id || !target.session_id || !['private', 'group'].includes(target.type)) return false
    const adminMaster = target.channel_id === 'admin-web' && target.session_id === 'admin-chat' && creator === 'master'
    if (target.type === 'private' && !adminMaster && (!creator || !this.friends.has(creator))) {
      await this.revokeSystemSchedule(plan, store)
      return false
    }
    const context = { channel_id: target.channel_id, session_id: target.session_id, session_type: target.type }
    try {
      await resolvePermissionSessionTarget(context, {
        channelIds: () => [],
        getSession: async (channel, session) => {
          const original = await this.resolveChannelSession(channel, session)
          if (target.platform_session_id && target.platform_session_id !== original.platform_session_id) {
            throw new Error('定时目标与原会话不符。')
          }
          return original
        },
      })
    } catch (error) {
      if (error instanceof RpcError && error.code === 'NOT_FOUND') await this.revokeSystemSchedule(plan, store)
      return false
    }
    const permissions = await this.resolvePrincipalPermissions({
      ...context, ...(target.type === 'private' ? { sender_friend_id: creator } : {}),
    })
    if (permissions.sources?.fallback || !permissions.resolved?.cli_access) return false
    if (permissions.resolved.cli_access.schedule === 'write') return true
    await this.revokeSystemSchedule(plan, store)
    return false
  }

  private async admitSystemSchedule(timer: Schedule, scheduledFor: string): Promise<void> {
    const store = this.systemScheduleStore, plan = this.schedules.get(timer.id)
    if (!store || !this.cutoverActivated || !plan?.enabled || !sameSchedulePlan(timer, plan)) return
    if (this.admittingSchedules >= this.systemScheduleLimit) {
      console.warn('[Admin] 本次定时未受理，正在核验的定时指令已满。请检查渠道响应和触发频率。')
      return
    }
    // Follow only our own plan updates. A user edit invalidates the old callbacks.
    const prior = this.scheduleAdmissions.get(plan.id)
    const batch = prior?.current === plan ? prior : { current: plan, tail: Promise.resolve() }
    const work = batch.tail.then(() => this.recordSystemSchedule(store, batch, scheduledFor))
    batch.tail = work
    this.scheduleAdmissions.set(plan.id, batch)
    this.admittingSchedules++
    try { await work }
    finally {
      this.admittingSchedules--
      if (this.scheduleAdmissions.get(plan.id)?.tail === work) this.scheduleAdmissions.delete(plan.id)
    }
  }

  private async recordSystemSchedule(store: SystemScheduleIntake, batch: { current: Schedule }, scheduledFor: string): Promise<void> {
    const plan = batch.current
    if (this.systemScheduleStore !== store || !this.cutoverActivated || !plan.enabled || this.schedules.get(plan.id) !== plan) return
    try {
      const repaired = plan.target_session?.channel_id === 'admin-web' ? plan : await this.repairScheduleTargetSessionReference(plan)
      if (this.systemScheduleStore !== store || this.schedules.get(plan.id) !== plan) return
      if (repaired !== plan) {
        batch.current = repaired
        this.schedules.set(plan.id, repaired)
        if (repaired.trigger.type !== 'once') this.scheduleEngine.update(plan.id, repaired)
        await this.saveData()
      }
      if (!await this.authorizeSystemSchedule(repaired, store)) {
        console.warn('[Admin] 未受理本次定时指令，请核对原会话和创建权限。')
        return
      }
      if (this.systemScheduleStore === store && store.needsRetirement(Date.now())) await this.saveData()
      if (this.systemScheduleStore !== store || !this.cutoverActivated || this.schedules.get(plan.id) !== repaired) return
      const item = store.admit(repaired, scheduledFor, Date.now(), this.calculateNextTriggerTime(repaired.trigger))
      if (!isDeepStrictEqual(item.schedule, JSON.parse(JSON.stringify(repaired)))) return
      batch.current = item.applied
      this.schedules.set(plan.id, item.applied)
      if (!item.applied.enabled) this.scheduleEngine.disable(plan.id)
      await this.saveData()
      if (this.systemScheduleStore === store) void this.systemScheduleDispatch?.wake()
    } catch {
      console.error('[Admin] 无法核实本次定时受理。请核对原计划、会话权限、待核记录和可用空间后重启实例。')
    }
  }

  /**
   * ScheduleEngine 到点时调用的回调
   * 替换模板变量 → RPC 调 Agent `trigger_schedule` → 更新 Schedule 状态
   *
   * **P7/J cutover**：普通 Schedule 从 `create_task_from_schedule` 切到
   * `trigger_schedule` 后仍只唤醒 manager，不产生同步 task_id。唯一例外是
   * `is_builtin=true && task_template.type=memory_maintenance`：Admin 透传既有模板
   * 元数据，由 Agent 先持久化 system task，再直接执行 Memory maintenance。
   */
  private async handleScheduleTrigger(schedule: Schedule): Promise<{
    accepted: true
    task_id?: string
  } | void> {
    this.assertIngressOpen()
    const repairedSchedule = await this.repairScheduleTargetSessionReference(schedule)
    if (repairedSchedule !== schedule) {
      this.schedules.set(repairedSchedule.id, repairedSchedule)
      schedule = repairedSchedule
    }

    const now = new Date()
    const triggerId = generateId()

    const template = schedule.task_template
    const targetSession = schedule.target_session ?? {
      channel_id: 'admin-web' as ModuleId,
      session_id: 'system-tasks' as SessionId,
      type: 'private' as const,
    }

    // 找到 Agent 模块并 RPC 调用
    try {
      const port = await this.ensureAgentPort()
      if (!port) {
        console.error(`[Admin] No agent module found, skipping schedule trigger for ${schedule.id} (${schedule.name})`)
        return
      }

      const directMaintenance = schedule.is_builtin === true
        && template?.type === 'memory_maintenance'
      const builtinDailyReflection = schedule.is_builtin === true
        && template?.type === 'daily_reflection'
      const retiredMemoryCurate = template?.type === 'memory_curate'
      const instruction = renderScheduleInstruction(schedule, now)
      const payload = {
        schedule_id: schedule.id,
        trigger_id: triggerId,
        schedule_name: schedule.name,
        ...(instruction ? { title: instruction.title, description: instruction.description } : {}),
        target_session: targetSession,
        ...(schedule.creator_friend_id ? { creator_friend_id: schedule.creator_friend_id } : {}),
        ...(schedule.is_builtin ? { is_builtin: schedule.is_builtin } : {}),
        ...(directMaintenance || builtinDailyReflection || retiredMemoryCurate ? {
          task_type: template!.type,
        } : {}),
        ...(builtinDailyReflection ? { reflection_window: buildDailyReflectionWindow(schedule.watermark ?? schedule.created_at, now) } : {}),
        ...(instruction ? {
          priority: instruction.priority,
          input: instruction.input,
          tags: instruction.tags,
        } : {}),
        ...(schedule.script ? {
          script: {
            ...schedule.script,
            ...(schedule.script.deliver_result
              ? { deliver_condition: schedule.script.deliver_condition ?? 'always' }
              : {}),
          },
        } : {}),
      }
      let triggerResult: { accepted: true; task_id?: string }
      if (builtinDailyReflection) {
        const proof = crypto.randomBytes(32).toString('hex')
        const wirePayload = JSON.parse(JSON.stringify(payload)) as typeof payload
        this.dailyReflectionTriggers.set(proof, sha256CanonicalJson(wirePayload))
        try {
          triggerResult = await this.rpcClient.callSensitive(port, 'trigger_schedule',
            { ...wirePayload, reflection_proof: proof }, this.config.moduleId)
        } finally {
          this.dailyReflectionTriggers.delete(proof)
        }
      } else {
        triggerResult = await this.rpcClient.call(port, 'trigger_schedule', payload, this.config.moduleId)
      }

      // 更新 Schedule 状态（不可变模式）
      const nowIso = generateTimestamp()
      const currentSchedule = this.schedules.get(schedule.id) ?? schedule
      const updated: Schedule = {
        ...currentSchedule,
        last_triggered_at: nowIso,
        execution_count: currentSchedule.execution_count + 1,
        next_trigger_at: this.calculateNextTriggerTime(schedule.trigger),
        ...(triggerResult.task_id ? { last_task_id: triggerResult.task_id } : {}),
        updated_at: nowIso,
      }
      this.schedules.set(schedule.id, updated)

      // Once 类型触发后自动 disable
      if (schedule.trigger.type === 'once') {
        const disabled: Schedule = { ...updated, enabled: false }
        this.schedules.set(schedule.id, disabled)
        this.scheduleEngine.disable(schedule.id)
      }

      // 持久化状态变更（fire-and-forget，不阻塞触发链路）
      this.saveData().catch(() => {})

      this.publishAdminEvent('admin.schedule_triggered', {
        schedule_id: schedule.id,
        trigger_id: triggerId,
        trigger_type: schedule.trigger.type,
        ...(triggerResult.task_id ? { task_id: triggerResult.task_id as TaskId } : {}),
      })
      return {
        accepted: true,
        ...(triggerResult.task_id ? { task_id: triggerResult.task_id } : {}),
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      console.error(`[Admin] Schedule trigger RPC failed for ${schedule.id} (${schedule.name}): ${msg}`)
      if (error instanceof RpcCallError
        && error.code === 'AGENT_SCHEDULE_AUTH_REVOKED'
        && error.details?.disable_schedule === true) {
        const current = this.schedules.get(schedule.id)
        if (current?.enabled) {
          this.schedules.set(schedule.id, { ...current, enabled: false, updated_at: generateTimestamp() })
          this.scheduleEngine.disable(schedule.id)
          await this.saveData()
        }
      }
      return
    }
  }

  // ============================================================================
  // 事件发布
  // ============================================================================

  private async publishAdminEventDurable<K extends keyof AdminEventPayloads>(
    type: K,
    payload: AdminEventPayloads[K]
  ): Promise<void> {
    const event = {
      id: generateId(),
      type,
      source: this.config.moduleId,
      payload,
      timestamp: generateTimestamp(),
    }
    await this.rpcClient.publishEvent(event as Event, this.config.moduleId)
  }

  private publishAdminEvent<K extends keyof AdminEventPayloads>(
    type: K,
    payload: AdminEventPayloads[K]
  ): void {
    const event = {
      id: generateId(),
      type,
      source: this.config.moduleId,
      payload,
      timestamp: generateTimestamp(),
    }
    this.rpcClient.publishEvent(event as Event, this.config.moduleId).catch((err: unknown) => {
      console.error(`[Admin] Failed to publish event ${type}:`, err)
    })
  }

  // ============================================================================
  // Schedule 辅助方法
  // ============================================================================

  private isValidCronExpression(expression: string): boolean {
    // 简单验证：检查是否至少有 5 个字段
    const parts = expression.trim().split(/\s+/)
    return parts.length >= 5
  }

  private calculateNextTriggerTime(trigger: ScheduleTrigger): string | undefined {
    switch (trigger.type) {
      case 'interval': {
        const next = new Date(Date.now() + trigger.seconds * 1000)
        return next.toISOString()
      }
      case 'once': {
        return trigger.execute_at
      }
      case 'cron': {
        const cron = new Cron(trigger.expression, { timezone: trigger.timezone })
        const next = cron.nextRun()
        cron.stop()
        return next?.toISOString()
      }
      default:
        return undefined
    }
  }

  private isManagedBuiltinSchedule(schedule: Pick<Schedule, 'is_builtin' | 'task_template'>): boolean {
    return schedule.is_builtin === true
      && (schedule.task_template?.type === 'daily_reflection'
        || schedule.task_template?.type === 'memory_maintenance')
  }

  private getManagedBuiltinTrigger(taskType: string): ScheduleTrigger {
    const baseHour = taskType === 'daily_reflection' ? 2 : 4
    const rawOffset = Number(process.env.CRABOT_PORT_OFFSET ?? '0')
    const delayMinutes = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset / 100) : 0
    const totalMinutes = baseHour * 60 + delayMinutes
    return {
      type: 'cron',
      expression: `${totalMinutes % 60} ${Math.floor(totalMinutes / 60) % 24} * * *`,
      timezone: 'Asia/Shanghai',
    }
  }

  /** 确保内置 Schedule 存在。首次启动时创建，后续启动收敛受管字段。 */
  private async ensureBuiltinSchedules(): Promise<void> {
    let retiredMemoryCurates = 0
    for (const [id, schedule] of this.schedules) {
      if (schedule.is_builtin && schedule.task_template?.type === 'memory_curate') {
        this.schedules.delete(id)
        retiredMemoryCurates += 1
      }
    }
    const SEEDS: Array<Pick<Schedule, 'name' | 'description' | 'trigger' | 'task_template'>> = [
      {
        name: '每日反思',
        description: '每天凌晨 2 点自动执行反思，分析前一天任务执行情况，提炼经验写入长期记忆。',
        trigger: this.getManagedBuiltinTrigger('daily_reflection'),
        task_template: {
          type: 'daily_reflection',
          title: '每日反思 — {{date}}',
          description: '这是主控直接执行的每日反思，不调用 Skill，也不把记忆写入委派给执行器。这是一次唤醒，不代表开始新周期；先用 list_reflection_records 核对固定周期与持久进度，未完成则续办，不能用本次触发时间替换旧周期。标准流程：1）用 list_reflection_records 翻完本周期目录，用 read_reflection_record 读完所选记录，筛选失败、异常轮数、负面反馈和可复用成功经验；可委派普通执行器分析单条 trace，但它只返回结论；有价值的新结论带 task/trace 来源写入 inbox 并在本轮核验，不强行产出记忆；2）用 list_entries(status:"inbox",sort:"ingestion_time_asc") 读取待审候选；正常候选逐项核验，缺少 inbox_entered_at 的历史候选保留原有人工确认迁移流程，不在本轮自动重判或清理；3）有价值 fact/concept 先做 PE 比对再 promote_inbox_entry，lesson case 也用 promote_inbox_entry；4）重复、无价值或证据不足候选用 delete_memory 移 trash，不把“留待下次”作为常规结果；5）同 scenario、同 outcome 的至少三条 confirmed lesson case 用 promote_to_rule，source case 保持 confirmed 但 maturity=retired；6）近期新增、变更及本轮召回涉及的 confirmed 记忆按专用正文增量建链，先读取并保留旧 links，无新增不清空；7）先完成当前可推进事项，局部缺口不阻止其他可做工作；只剩真实阻塞或取证缺口时才以 partial 收口，全部条件满足才报 completed。单独调用 finish_daily_reflection，按真实结果填写 outcome、pending_items 和 evidence_refs；提交后由宿主校验并确认水位，不把退出标记当完成证明；等待分析结果且暂无可推进事项时结束本轮等通知，不把等待当作完成。不得调用 run_maintenance(all)；机械维护只由凌晨 04:00 的 memory_maintenance 执行。只在有符合既有阈值的人类可读发现时调用 send_daily_reflection_summary 一句摘要；它只投递到 Admin Web 系统任务线程，禁止外发 trace、Evolution Mode 或数字明细。',
          priority: 'low',
          tags: ['daily_reflection', 'builtin'],
        },
      },
      {
        name: '记忆维护',
        description: '每天凌晨 4 点跑 memory.run_maintenance(scope=all)，做观察期到期检查 / stale 老化 / trash 清理。',
        trigger: this.getManagedBuiltinTrigger('memory_maintenance'),
        task_template: {
          type: 'memory_maintenance',
          title: '记忆维护 — {{date}}',
          description: '调用 memory 模块 run_maintenance({scope: "all"}) RPC。',
          priority: 'low',
          tags: ['memory_maintenance', 'builtin'],
        },
      },
    ]

    // 两个受管日任务以 is_builtin + task_template.type 为身份；其余 builtin
    // 延续按名称识别。重复项只保留 created_at 最早的原记录与统计。
    const identityOf = (schedule: Schedule): string => this.isManagedBuiltinSchedule(schedule)
      ? `type:${schedule.task_template!.type}`
      : `name:${schedule.name}`
    const builtinByIdentity = new Map<string, Schedule[]>()
    for (const schedule of this.schedules.values()) {
      if (!schedule.is_builtin) continue
      const identity = identityOf(schedule)
      const group = builtinByIdentity.get(identity) ?? []
      group.push(schedule)
      builtinByIdentity.set(identity, group)
    }
    for (const [identity, group] of builtinByIdentity) {
      if (group.length <= 1) continue
      const [keep, ...drop] = [...group].sort((a, b) =>
        a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id),
      )
      for (const duplicate of drop) this.schedules.delete(duplicate.id)
      console.warn(`[Admin] Collapsed ${drop.length} duplicate builtin schedule(s) for "${identity}", kept ${keep.id}`)
    }

    const findExisting = (seed: Pick<Schedule, 'name' | 'task_template'>): Schedule | undefined => {
      const managedType = seed.task_template!.type === 'daily_reflection'
        || seed.task_template!.type === 'memory_maintenance'
      return Array.from(this.schedules.values()).find(schedule => schedule.is_builtin && (
        managedType
          ? schedule.task_template?.type === seed.task_template!.type
          : schedule.name === seed.name
      ))
    }

    for (const seed of SEEDS) {
      const current = findExisting(seed)
      if (!current) continue

      if (this.isManagedBuiltinSchedule(current)) {
        // 系统 offset 决定受管 trigger；每日反思的 workflow 也必须同步为
        // Manager-owned 指令，其余用户可见字段和运行统计保持原值。
        const triggerChanged = JSON.stringify(current.trigger) !== JSON.stringify(seed.trigger)
        const dailyDescriptionChanged = seed.task_template!.type === 'daily_reflection'
          && current.task_template!.description !== seed.task_template!.description
        if (triggerChanged || dailyDescriptionChanged) {
          this.schedules.set(current.id, {
            ...current,
            ...(triggerChanged ? {
              trigger: seed.trigger,
              next_trigger_at: this.calculateNextTriggerTime(seed.trigger),
            } : {}),
            ...(dailyDescriptionChanged ? {
              task_template: { ...current.task_template!, description: seed.task_template!.description },
            } : {}),
            updated_at: generateTimestamp(),
          })
        }
        continue
      }

      // 非受管 builtin 仍只同步其 seed 执行体。
      if (JSON.stringify(current.task_template) !== JSON.stringify(seed.task_template)) {
        this.schedules.set(current.id, {
          ...current,
          task_template: seed.task_template,
          updated_at: generateTimestamp(),
        })
        console.log(`[Admin] Resynced builtin schedule task_template for "${seed.name}"`)
      }
    }

    for (const seed of SEEDS) {
      if (findExisting(seed)) continue
      const now = generateTimestamp()
      const id = generateId()
      const schedule: Schedule = {
        id,
        ...seed,
        enabled: true,
        is_builtin: true,
        execution_count: 0,
        next_trigger_at: this.calculateNextTriggerTime(seed.trigger),
        created_at: now,
        updated_at: now,
      }
      this.schedules.set(id, schedule)
    }
    await this.saveData()
    if (retiredMemoryCurates > 0) {
      console.log(`[Admin] Retired ${retiredMemoryCurates} builtin memory_curate schedule(s)`)
    }
    console.log('[Admin] Builtin schedules ensured: daily-reflection / memory-maintenance')
  }

  // ============================================================================
  // Schedule REST API
  // ============================================================================

  private scheduleVisibleToAgent(schedule: Schedule, auth: AgentCliWebAuth): boolean {
    if (auth.masterPrivate) return true
    const target = schedule.target_session ?? {
      channel_id: 'admin-web' as ModuleId,
      session_id: 'system-tasks' as SessionId,
      type: 'private' as const,
    }
    if (target.channel_id !== auth.context.target_session.channel_id
      || target.session_id !== auth.context.target_session.session_id
      || target.type !== auth.context.target_session.type) return false
    return target.type === 'group' || schedule.creator_friend_id === auth.context.creator_friend_id
  }

  private scheduleForAgent(id: string, auth: AgentCliWebAuth): Schedule {
    const schedule = this.schedules.get(id)
    if (!schedule || !this.scheduleVisibleToAgent(schedule, auth)) {
      throw new Error(AdminErrorCode.SCHEDULE_NOT_FOUND)
    }
    return schedule
  }

  private requireAgentShell(auth: AgentCliWebAuth): void {
    if (!auth.shell) throw new RpcError('FORBIDDEN', 'Schedule script requires shell permission')
  }

  private async handleListSchedulesApi(
    _req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    auth?: AgentCliWebAuth,
  ): Promise<void> {
    const params: ListSchedulesParams = {
      page: parseInt(url.searchParams.get('page') ?? '1', 10),
      page_size: parseInt(url.searchParams.get('page_size') ?? '50', 10),
      filter: {},
    }
    const enabled = url.searchParams.get('enabled')
    if (enabled !== null) params.filter!.enabled = enabled === 'true'
    const triggerType = url.searchParams.get('trigger_type')
    if (triggerType) params.filter!.trigger_type = triggerType as ScheduleTriggerType
    const search = url.searchParams.get('search')
    if (search) params.filter!.search = search

    const result = await this.listSchedules(
      params,
      auth ? (schedule) => this.scheduleVisibleToAgent(schedule, auth) : undefined,
    )
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(result))
  }

  private async handleCreateScheduleApi(
    req: IncomingMessage,
    res: ServerResponse,
    auth?: AgentCliWebAuth,
  ): Promise<void> {
    try {
      const params = await this.readJsonBody<CreateScheduleParams & Record<string, unknown>>(req)
      if (Object.prototype.hasOwnProperty.call(params, 'creator_friend_id')
        || Object.prototype.hasOwnProperty.call(params, 'is_builtin')) throw new Error('INVALID_PARAMS')
      let effectiveParams: CreateScheduleParams
      if (auth) {
        if (params.script) this.requireAgentShell(auth)
        const requestedTarget = params.target_session
        if (requestedTarget && !sameScheduleTarget(requestedTarget, auth.context.target_session)
          && !auth.masterPrivate) throw new RpcError('FORBIDDEN', 'Cross-session Schedule access denied')
        effectiveParams = {
          ...params,
          target_session: requestedTarget ?? auth.context.target_session,
          ...(auth.context.creator_friend_id ? { creator_friend_id: auth.context.creator_friend_id } : {}),
        }
      } else {
        const master = this.findMasterFriend()
        effectiveParams = {
          ...params,
          target_session: params.target_session ?? {
            channel_id: 'admin-web' as ModuleId,
            session_id: 'system-tasks' as SessionId,
            type: 'private',
          },
          ...(master ? { creator_friend_id: master.id } : {}),
        }
      }
      const result = await this.handleCreateSchedule(effectiveParams)
      res.writeHead(201, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(result))
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'create failed' }))
    }
  }

  private findMasterFriend(): Friend | undefined {
    for (const friend of this.friends.values()) {
      if (friend.permission === 'master') return friend
    }
    return undefined
  }

  // ============================================================================
  // Channel onboarding 自动认主 + 引导推送
  // ============================================================================

  private normalizeAuthorizedIdentity(
    identity?: { platform_user_id?: unknown; platform_display_name?: unknown },
  ): { platform_user_id: string; platform_display_name?: string } | undefined {
    if (!identity || typeof identity.platform_user_id !== 'string') return undefined
    const platformUserId = identity.platform_user_id.trim()
    if (!platformUserId) return undefined
    const displayName = typeof identity.platform_display_name === 'string'
      ? identity.platform_display_name.trim()
      : ''
    return {
      platform_user_id: platformUserId,
      ...(displayName ? { platform_display_name: displayName } : {}),
    }
  }

  private async ensureVerifiedOnboardingMaster(
    channelId: ModuleId,
    identity: { platform_user_id?: unknown; platform_display_name?: unknown },
  ): Promise<{ friend_id: FriendId; display_name: string } | undefined> {
    const normalized = this.normalizeAuthorizedIdentity(identity)
    if (!normalized) return undefined
    const linked = this.resolveFriendByChannelIdentity(channelId, normalized.platform_user_id)
    if (linked && linked.permission !== 'master') {
      console.warn(
        `[Admin] onboarding auto-master blocked (channel=${channelId}): identity ${normalized.platform_user_id} already bound to non-master friend ${linked.id}`,
      )
      return undefined
    }
    const master = this.findMasterFriend()
    const conflict = master?.channel_identities.find(
      item => item.channel_id === channelId && item.platform_user_id !== normalized.platform_user_id,
    )
    if (conflict) {
      console.warn(
        `[Admin] onboarding auto-master blocked (channel=${channelId}): existing master ${master!.id} already bound to different identity ${conflict.platform_user_id}`,
      )
      return undefined
    }
    return this.ensureMasterForOnboarding(channelId, normalized.platform_user_id, normalized.platform_display_name)
  }

  /**
   * 扫码 onboarding 完成后，把 (channel_id, owner_open_id) 写入 master Friend。
   * 没有 master 则创建一个；有则合并 channel_identities。
   * 不抛错（设计目标：onboarding 锦上添花，不阻塞 finish）。
   */
  private async ensureMasterForOnboarding(
    channelId: ModuleId,
    ownerOpenId: string,
    ownerDisplayName?: string,
  ): Promise<{ friend_id: FriendId; display_name: string; created: boolean } | undefined> {
    try {
      const existing = this.findMasterFriend()
      const now = generateTimestamp()
      if (!existing) {
        // 新建时采用平台已提供的昵称；飞书未提供时仍由完成卡片引导填写。
        const displayName = ownerDisplayName ?? ONBOARDING_MASTER_DEFAULT_DISPLAY_NAME
        const initialIdentity: ChannelIdentity = {
          channel_id: channelId,
          platform_user_id: ownerOpenId,
          platform_display_name: displayName,
        }
        const friend: Friend = {
          id: generateId(),
          display_name: displayName,
          permission: 'master',
          channel_identities: [initialIdentity],
          created_at: now,
          updated_at: now,
        }
        this.channelIdentityIndex.set(this.getChannelIdentityKey(initialIdentity), friend.id)
        this.friends.set(friend.id, friend)
        await this.saveData()
        console.log(`[Admin] onboarding: master friend ${friend.id} 已创建 (channel=${channelId})`)
        return { friend_id: friend.id, display_name: friend.display_name, created: true }
      }
      // 有 master：channel_identity 的 platform_display_name 优先复用 master 现有 display_name，
      // 保持跨渠道一致；现有 display_name 为空时回退到新渠道授权昵称。
      const merge = mergeMasterChannelIdentity(
        existing.channel_identities,
        channelId,
        ownerOpenId,
        existing.display_name || ownerDisplayName || undefined,
      )
      if (!merge.changed) {
        // A preceding persistence failure can leave the identity in memory; retry must still persist it.
        await this.saveData()
        return { friend_id: existing.id, display_name: existing.display_name, created: false }
      }
      if (merge.removedIdentity) {
        this.channelIdentityIndex.delete(this.getChannelIdentityKey(merge.removedIdentity))
      }
      const updated: Friend = {
        ...existing,
        channel_identities: merge.identities,
        updated_at: now,
      }
      for (const identity of merge.identities) {
        this.channelIdentityIndex.set(this.getChannelIdentityKey(identity), updated.id)
      }
      this.friends.set(updated.id, updated)
      await this.saveData()
      console.log(`[Admin] onboarding: master friend ${updated.id} 已合并新 channel identity (channel=${channelId})`)
      return { friend_id: updated.id, display_name: updated.display_name, created: false }
    } catch (err) {
      console.warn(`[Admin] onboarding ensureMaster failed (channel=${channelId}):`, err)
      return undefined
    }
  }

  /**
   * 给 master 私聊推送 onboarding 引导文案（含 scope_grant_url）。
   * 整段不抛错；任何步骤失败都 return false，caller 据此决定是否走 fallback UI。
   */
  private async pushOnboardingGuide(
    channelId: ModuleId,
    ownerOpenId: string,
    scopeGrantUrl: string,
    opts: { readyTimeoutMs?: number; pollIntervalMs?: number; platformName?: string } = {},
  ): Promise<boolean> {
    const readyTimeoutMs = opts.readyTimeoutMs ?? 5000
    const pollIntervalMs = opts.pollIntervalMs ?? 200
    const deadline = Date.now() + readyTimeoutMs
    let modulePort: number | undefined
    while (Date.now() < deadline) {
      try {
        const modules = await this.rpcClient.resolve({ module_id: channelId }, this.config.moduleId)
        const mod = modules[0]
        if (mod && mod.status === 'running' && typeof mod.port === 'number') {
          modulePort = mod.port
          break
        }
      } catch {
        // resolve 失败也算未就绪，继续轮询
      }
      await new Promise((r) => setTimeout(r, pollIntervalMs))
    }
    if (!modulePort) {
      console.warn(`[Admin] onboarding push: channel ${channelId} 未在 ${readyTimeoutMs}ms 内就绪，跳过私聊推送`)
      return false
    }
    try {
      const sessionResp = await this.rpcClient.call<
        { platform_user_id: string },
        { session: { id: string } }
      >(
        modulePort,
        'find_or_create_private_session',
        { platform_user_id: ownerOpenId },
        this.config.moduleId,
      )
      const sessionId = sessionResp?.session?.id
      if (!sessionId) {
        console.warn(`[Admin] onboarding push: find_or_create_private_session 未返回 session.id`)
        return false
      }
      await this.rpcClient.call(
        modulePort,
        'send_message',
        {
          session_id: sessionId,
          content: { type: 'text', text: buildOnboardingPushMessage(scopeGrantUrl, opts.platformName) },
        },
        this.config.moduleId,
      )
      console.log(`[Admin] onboarding push: scope_grant_url 已通过 ${channelId} 私聊推送给 ${ownerOpenId}`)
      return true
    } catch (err) {
      console.warn(`[Admin] onboarding push to ${ownerOpenId} via ${channelId} failed:`, err)
      return false
    }
  }

  private async handleGetScheduleApi(
    _req: IncomingMessage,
    res: ServerResponse,
    id: string,
    url: URL,
    auth?: AgentCliWebAuth,
  ): Promise<void> {
    try {
      if (auth) this.scheduleForAgent(id, auth)
      const includeSource = url.searchParams.get('include_script_source') === 'true'
      if (auth && includeSource) this.requireAgentShell(auth)
      const result = await this.handleGetSchedule({ schedule_id: id, include_script_source: includeSource })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(result))
    } catch (err) {
      const status = err instanceof RpcError && err.code === 'FORBIDDEN'
        ? 403
        : err instanceof Error && err.message.includes('NOT_FOUND') ? 404 : 400
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'get failed' }))
    }
  }

  private async handleUpdateScheduleApi(
    req: IncomingMessage,
    res: ServerResponse,
    id: string,
    auth?: AgentCliWebAuth,
  ): Promise<void> {
    try {
      const body = await this.readJsonBody<Omit<UpdateScheduleParams, 'schedule_id'> & Record<string, unknown>>(req)
      if (Object.prototype.hasOwnProperty.call(body, 'expected_content_kind')
        || Object.prototype.hasOwnProperty.call(body, 'target_session')
        || Object.prototype.hasOwnProperty.call(body, 'creator_friend_id')
        || Object.prototype.hasOwnProperty.call(body, 'is_builtin')) throw new Error('INVALID_PARAMS')
      if (auth) {
        const schedule = this.scheduleForAgent(id, auth)
        if (schedule.is_builtin) throw new RpcError('FORBIDDEN', 'Builtin Schedule is read-only')
        const pureScriptDisable = schedule.script !== undefined
          && Object.keys(body).length === 1 && body.enabled === false
        if ((schedule.script && !pureScriptDisable) || body.script) this.requireAgentShell(auth)
      }
      const result = await this.handleUpdateSchedule({ ...body, schedule_id: id })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(result))
    } catch (err) {
      const status = err instanceof RpcError && err.code === 'FORBIDDEN'
        ? 403
        : err instanceof Error && err.message.includes('NOT_FOUND') ? 404 : 400
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'update failed' }))
    }
  }

  private async handleDeleteScheduleApi(
    _req: IncomingMessage,
    res: ServerResponse,
    id: string,
    auth?: AgentCliWebAuth,
  ): Promise<void> {
    try {
      if (auth) {
        const schedule = this.scheduleForAgent(id, auth)
        if (schedule.is_builtin) throw new RpcError('FORBIDDEN', 'Builtin Schedule is read-only')
      }
      await this.handleDeleteSchedule({ schedule_id: id })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ deleted: true }))
    } catch (err) {
      const status = err instanceof RpcError && err.code === 'FORBIDDEN'
        ? 403
        : err instanceof Error && err.message.includes('NOT_FOUND') ? 404 : 400
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'delete failed' }))
    }
  }

  private async handleTriggerNowApi(
    _req: IncomingMessage,
    res: ServerResponse,
    id: string,
    auth?: AgentCliWebAuth,
  ): Promise<void> {
    try {
      if (auth) {
        const schedule = this.scheduleForAgent(id, auth)
        if (schedule.is_builtin) throw new RpcError('FORBIDDEN', 'Builtin Schedule is read-only')
        if (schedule.script) this.requireAgentShell(auth)
      }
      const result = await this.handleTriggerNow({ schedule_id: id })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(result))
    } catch (err) {
      const status = err instanceof RpcError && err.code === 'FORBIDDEN'
        ? 403
        : err instanceof Error && err.message.includes('NOT_FOUND') ? 404 : 500
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'trigger failed' }))
    }
  }

  // ============================================================================
  // Model Provider REST API
  // ============================================================================

  /** 序列化 provider 给前端：剥离敏感的 oauth_credential，派生安全的 oauth_info */
  private sanitizeProviderForApi(provider: ModelProvider): Record<string, unknown> {
    const { oauth_credential, ...rest } = provider
    return {
      ...rest,
      ...(oauth_credential ? {
        oauth_info: {
          email: oauth_credential.email,
          expires_at: oauth_credential.expires_at,
          account_id: oauth_credential.account_id,
        },
      } : {}),
    }
  }

  private async handleListProvidersApi(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    const providers = this.modelProviderManager.listProviders()
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      items: providers.map(p => this.sanitizeProviderForApi(p)),
      pagination: {
        page: 1,
        page_size: 100,
        total_items: providers.length,
        total_pages: 1
      }
    }))
  }

  private async handleCreateProviderApi(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await this.readJsonBody<CreateModelProviderParams>(req)
    const provider = await this.modelProviderManager.createProvider(body)

    this.publishAdminEvent('admin.model_provider_created', { provider })

    res.writeHead(201, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(provider))
  }

  private async handleGetProviderApi(_req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
    const provider = this.modelProviderManager.getProvider(id)
    if (!provider) {
      res.writeHead(404)
      res.end(JSON.stringify({ error: 'Provider not found' }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(this.sanitizeProviderForApi(provider)))
  }

  private async handleUpdateProviderApi(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
    const body = await this.readJsonBody<UpdateModelProviderParams>(req)
    const provider = await this.modelProviderManager.updateProvider(id, body)

    this.publishAdminEvent('admin.model_provider_updated', { provider })

    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(provider))

    // provider 连接信息可能变了：把全局默认的最新连接信息推给 memory，把整套 agent 配置重推一遍。
    // 不判断本次改的是不是全局默认 provider —— agent model_config 可能引用任何 provider。
    this.syncGlobalConfigToMemoryModules().catch((err: Error) => {
      console.warn('[Admin] syncGlobalConfigToMemoryModules after provider update failed:', err.message)
    })
  }

  private async handleDeleteProviderApi(_req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
    await this.modelProviderManager.deleteProvider(id)

    this.publishAdminEvent('admin.model_provider_deleted', { provider_id: id })

    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ deleted: true }))

    this.syncGlobalConfigToMemoryModules().catch((err: Error) => {
      console.warn('[Admin] syncGlobalConfigToMemoryModules after provider delete failed:', err.message)
    })
  }

  private async handleImportFromVendorApi(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await this.readJsonBody<ImportFromVendorParams>(req)
    const result = await this.modelProviderManager.importFromVendor(body)

    // OAuth vendor：自动关联最近一次 OAuth 登录的 credential
    if (result.provider.auth_type === 'oauth' && this.lastOAuthResult) {
      await this.modelProviderManager.setOAuthCredential(result.provider.id, {
        access_token: this.lastOAuthResult.access_token,
        refresh_token: this.lastOAuthResult.refresh_token,
        expires_at: this.lastOAuthResult.expires_at,
        account_id: this.lastOAuthResult.account_id,
        email: this.lastOAuthResult.email,
      })
      this.lastOAuthResult = null

      // OAuth 凭证已 attach，用 access_token 拉取真实模型列表
      try {
        const refreshed = await this.modelProviderManager.refreshModels(result.provider.id)
        result.models = refreshed.models
        result.provider.models = refreshed.models
      } catch (err) {
        console.warn(`[Admin] OAuth provider 模型列表刷新失败（继续使用默认列表）:`, err)
      }
    }

    this.publishAdminEvent('admin.model_provider_created', { provider: result.provider })

    res.writeHead(201, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(result))

    // vendor 导入完成（包含 OAuth credential / 模型列表刷新），下游 agent / memory 可能正等着用
    this.syncGlobalConfigToMemoryModules().catch((err: Error) => {
      console.warn('[Admin] syncGlobalConfigToMemoryModules after vendor import failed:', err.message)
    })
  }

  private async handleTestProviderApi(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
    const body = await this.readJsonBody<{ model_id?: string }>(req).catch(() => ({} as { model_id?: string }))
    const result = await this.modelProviderManager.testProviderModel(id, body.model_id)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(result))
  }

  private async handleValidateDraftProviderApi(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await this.readJsonBody<CreateModelProviderParams>(req)
    const result = await this.modelProviderManager.validateDraftProvider(body)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(result))
  }

  private async handleRefreshModelsApi(_req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
    const result = await this.modelProviderManager.refreshModels(id)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(result))
  }

  private async handleGetProviderReferencesApi(_req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
    const result = this.modelProviderManager.getProviderReferences(id)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(result))
  }

  private async handleListPresetVendorsApi(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    const vendors = getPresetVendors()
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      items: vendors,
      pagination: {
        page: 1,
        page_size: 100,
        total_items: vendors.length,
        total_pages: 1
      }
    }))
  }

  private async handleGetGlobalConfigApi(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    const config = this.modelProviderManager.getGlobalConfig()
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ config }))
  }

  /** §3.19.5：只读投影活跃容器，不复用会解析凭据/刷新 OAuth 的 runtime pull。 */
  private handleGetAgentModelConfigApi(res: ServerResponse): void {
    const stored = this.agentManager.getConfig('crabot-agent')
    const allowed = new Set(CORE_AGENT_DEFINITION.model_roles.map(role => role.key))
    const models = Object.fromEntries(Object.entries(stored?.model_config ?? {}).map(([key, ref]) => {
      if (!allowed.has(key) || typeof ref.provider_id !== 'string' || typeof ref.model_id !== 'string') throw new Error('Core model reference is invalid')
      return [key, { provider_id: ref.provider_id, model_id: ref.model_id }]
    }))
    const result: GetAgentModelConfigResult = { config: stored ? { agent_id: 'crabot-agent', models,
      ...(stored.thinking ? { thinking: stored.thinking } : {}) } : null }
    sendJson(res, 200, result)
  }

  private async handleUpdateGlobalConfigApi(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await this.readJsonBody<Partial<GlobalModelConfig>>(req)
    // 手动改图像 slot 视为用户设定，锁定不被 autoConfigureImageSlot 覆盖（前端会显式带 true，此为兜底）
    if (
      (body.default_image_provider_id !== undefined || body.default_image_model_id !== undefined) &&
      body.image_slot_user_set === undefined
    ) {
      body.image_slot_user_set = true
    }
    const config = await this.modelProviderManager.updateGlobalConfig(body)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ config }))

    // 后台推送新配置到所有模块（不阻塞响应）
    this.syncGlobalConfigToMemoryModules().catch((err: Error) => {
      console.warn('[Admin] syncGlobalConfigToMemoryModules failed:', err.message)
    })
  }

  private async handleGetSystemVersionApi(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    await wrapJsonHandler(res, '获取版本信息失败', async () => this.versionService.getState())
  }

  private async handleCheckSystemVersionApi(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    await wrapJsonHandler(res, '检查更新失败', async () => this.versionService.check())
  }

  private async handleStartUpgradeApi(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (requiresDesktopUpdater(CRABOT_HOME)) {
      sendJson(res, 409, { code: 'DESKTOP_MANAGED_INSTALLATION', error: DESKTOP_UPGRADE_REASON })
      return
    }
    const state = await this.versionService.check()
    const verdict = canUpgrade(state)
    if (!verdict.ok) {
      sendJson(res, 409, { error: verdict.reason ?? '当前不支持一键升级' })
      return
    }
    if (isUpgradeInProgress(this.adminConfig.data_dir)) {
      sendJson(res, 409, { error: '升级已在进行中' })
      return
    }
    sendJson(res, 200, startUpgrade(CRABOT_HOME, this.adminConfig.data_dir, state.current_version))
  }

  private async handleGetProxyConfigApi(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    const config = this.modelProviderManager.getProxyConfig()
    const systemProxyUrl = config.mode === 'system' ? ProxyManager.resolveSystemProxyUrl() : null
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ config, system_proxy_url: systemProxyUrl }))
  }

  private async handleUpdateProxyConfigApi(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { mode, custom_url } = await this.readJsonBody<ProxyConfig>(req)
    const proxyConfig: ProxyConfig = { mode, custom_url }

    await this.modelProviderManager.updateProxyConfig(proxyConfig)
    proxyManager.updateConfig(proxyConfig)

    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ config: proxyConfig }))

    // 后台推送到所有模块
    this.pushProxyConfigToAllModules(proxyConfig).catch((err: Error) => {
      console.warn('[Admin] pushProxyConfigToAllModules failed:', err.message)
    })
  }

  // ============================================================================
  // OAuth API Handlers
  // ============================================================================

  private oauthLoginPromise: Promise<import('./oauth/openai-codex-oauth.js').OAuthLoginResult> | null = null
  private lastOAuthResult: import('./oauth/openai-codex-oauth.js').OAuthLoginResult | null = null

  private async handleOAuthChatGPTLogin(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    const oauthMod = await import('./oauth/openai-codex-oauth.js')

    this.lastOAuthResult = null

    const flowPromise = oauthMod.waitForOAuthCallback()
    this.oauthLoginPromise = flowPromise

    // 在等待回调的同时，先用一个 race 拿到 listen 阶段的错误（PORT_IN_USE 等）
    // listen 失败时 promise 立即 reject；listen 成功时 promise 不会立刻 settle
    // 因此用 setImmediate 让 listen 事件循环先跑一轮
    await new Promise((r) => setImmediate(r))

    // 探测：如果 flowPromise 已经因 PORT_IN_USE 失败，捕获并返回 409
    let listenError: unknown = null
    flowPromise.catch((err) => { listenError = err })
    await new Promise((r) => setImmediate(r))

    const listenErrorCode = (listenError as { code?: string } | null)?.code
    if (listenErrorCode === 'PORT_IN_USE') {
      this.oauthLoginPromise = null
      res.writeHead(409, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        error: '端口 1455 被占用，可能是另一个 Crabot 实例正在进行 ChatGPT 登录。请先在那个实例完成或取消登录后重试。',
      }))
      return
    }

    // 自验证：确认 server 能响应
    const ok = await oauthMod.selfCheckCallbackServer()
    if (!ok) {
      oauthMod.cancelOAuthFlow()
      this.oauthLoginPromise = null
      res.writeHead(503, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'OAuth callback server 自验证失败，无法继续登录' }))
      return
    }

    const authUrl = oauthMod.getOAuthAuthUrl()
    if (!authUrl) {
      oauthMod.cancelOAuthFlow()
      this.oauthLoginPromise = null
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Failed to generate auth URL' }))
      return
    }

    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ auth_url: authUrl }))

    // 后台等待回调完成，保存结果
    flowPromise
      .then((result) => { this.lastOAuthResult = result })
      .catch(() => { /* 状态通过 /status 查询 */ })
  }

  private async handleOAuthChatGPTManualCallback(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const oauthMod = await import('./oauth/openai-codex-oauth.js')

    let body: { redirect_url?: string } | null = null
    try {
      body = await this.readJsonBody<{ redirect_url?: string }>(req)
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'Invalid JSON' }))
      return
    }

    const input = body?.redirect_url?.trim()
    if (!input) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: '请粘贴授权回调 URL' }))
      return
    }

    if (!this.oauthLoginPromise) {
      res.writeHead(409, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: '当前没有进行中的 OAuth 登录流程，请先点击"登录"按钮' }))
      return
    }

    try {
      const result = await oauthMod.submitManualCallback(input)
      this.lastOAuthResult = result
      this.oauthLoginPromise = null
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ status: 'success', email: result.email, account_id: result.account_id }))
    } catch (err) {
      // 校验错误（缺 code / state mismatch）submitManualCallback 不会清 pending flow，
      // 这里也就保留 oauthLoginPromise，让用户改了粘贴内容直接重提；token 兑换失败才会真正终结流程
      if (!oauthMod.isOAuthPending()) {
        this.oauthLoginPromise = null
      }
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }))
    }
  }

  private async handleOAuthChatGPTImport(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const oauthMod = await import('./oauth/openai-codex-oauth.js')

    let body: { auth_json?: string } | null = null
    try {
      body = await this.readJsonBody<{ auth_json?: string }>(req)
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'Invalid JSON' }))
      return
    }

    const text = body?.auth_json?.trim()
    if (!text) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: '请上传或粘贴 auth.json 内容' }))
      return
    }

    // 第一层：结构 + JWT 解析
    let parsed: import('./oauth/openai-codex-oauth.js').OAuthLoginResult
    try {
      parsed = oauthMod.parseCodexAuthJson(text)
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }))
      return
    }

    // 第二层：服务端实战校验（拉一次 /models）
    if (!parsed.account_id) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'auth.json 缺少 account_id' }))
      return
    }
    try {
      await oauthMod.validateChatGPTAccessToken(parsed.access_token, parsed.account_id)
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }))
      return
    }

    // 校验通过：取消任何 pending 扫码流程，把 result 写入 lastOAuthResult，
    // 后续 createProvider/importFromVendor 流程会消费它（与扫码登录路径完全一致）。
    oauthMod.cancelOAuthFlow()
    this.oauthLoginPromise = null
    this.lastOAuthResult = parsed

    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      status: 'success',
      email: parsed.email,
      account_id: parsed.account_id,
      expires_at: parsed.expires_at,
    }))
  }

  private async handleOAuthChatGPTStatus(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { isOAuthPending } = await import('./oauth/openai-codex-oauth.js')

    if (!this.oauthLoginPromise) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ status: 'idle' }))
      return
    }

    if (isOAuthPending()) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ status: 'pending' }))
      return
    }

    // Flow 已完成
    try {
      const result = await this.oauthLoginPromise
      this.oauthLoginPromise = null
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        status: 'success',
        email: result.email,
        account_id: result.account_id,
        expires_at: result.expires_at,
      }))
    } catch (err) {
      this.oauthLoginPromise = null
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
      }))
    }
  }

  private async handleOAuthChatGPTLogout(_req: IncomingMessage, res: ServerResponse, providerId: string): Promise<void> {
    try {
      await this.modelProviderManager.clearOAuthCredential(providerId)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ success: true }))
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }))
    }
  }

  private async handleOAuthChatGPTTokenInfo(_req: IncomingMessage, res: ServerResponse, providerId: string): Promise<void> {
    const credential = this.modelProviderManager.getOAuthCredential(providerId)
    if (!credential) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ logged_in: false }))
      return
    }

    const isExpired = Date.now() > credential.expires_at
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      logged_in: true,
      email: credential.email,
      account_id: credential.account_id,
      expires_at: credential.expires_at,
      is_expired: isExpired,
    }))
  }

  // ============================================================================
  // Config Status
  // ============================================================================

  private async handleGetConfigStatusApi(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    const missing: string[] = []
    const warnings: string[] = []

    // 检查全局配置
    const globalConfig = this.modelProviderManager.getGlobalConfig()
    if (!globalConfig.default_llm_provider_id || !globalConfig.default_llm_model_id) {
      missing.push('全局 LLM 模型未配置')
    }

    // 检查 Provider 是否存在
    if (globalConfig.default_llm_provider_id) {
      const provider = this.modelProviderManager.getProvider(globalConfig.default_llm_provider_id)
      if (!provider) {
        warnings.push(`LLM Provider ${globalConfig.default_llm_provider_id} 不存在`)
      }
    }

    // 检查 Memory 模块状态
    try {
      const memoryStatus = await this.checkMemoryStatus()
      if (!memoryStatus.configured) {
        warnings.push('Memory 模块未配置')
      }
    } catch (error) {
      warnings.push('Memory 模块不可达')
    }

    const status = {
      configured: missing.length === 0,
      missing,
      warnings,
    }

    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(status))
  }

  private async checkMemoryStatus(): Promise<{ configured: boolean }> {
    try {
      const memoryPort = await this.getMemoryPort()
      const result = await this.rpcClient.call<{}, { configured: boolean }>(
        memoryPort,
        'get_status',
        {},
        'admin-web'
      )
      return result
    } catch {
      return { configured: false }
    }
  }

  // ============================================================================
  // Agent Implementation 协议方法
  // ============================================================================

  private async handleListAgentImplementations(params: ListAgentImplementationsParams): Promise<{
    items: AgentImplementation[]
    pagination: { page: number; page_size: number; total_items: number; total_pages: number }
  }> {
    const page = params.page ?? 1
    const pageSize = params.page_size ?? 20
    const core = CORE_AGENT_DEFINITION
    const items = core && (!params.type || core.type === params.type) && (!params.engine || core.engine === params.engine) ? [core] : []
    return { items: items.slice((page - 1) * pageSize, page * pageSize), pagination: { page, page_size: pageSize, total_items: items.length, total_pages: Math.ceil(items.length / pageSize) } }
  }

  private async handleGetAgentImplementation(params: { implementation_id: string }): Promise<{
    implementation: AgentImplementation
  }> {
    if (params.implementation_id !== 'default' && params.implementation_id !== 'crabot-agent') throw new Error(`Implementation not found: ${params.implementation_id}`)
    const impl = this.agentManager.getImplementation(params.implementation_id)
    if (!impl) {
      throw new Error(`Implementation not found: ${params.implementation_id}`)
    }
    return { implementation: impl }
  }

  // ============================================================================
  // Agent Instance 协议方法
  // ============================================================================

  private async handleListAgentInstances(params: ListAgentInstancesParams): Promise<{
    items: AgentInstance[]
    pagination: { page: number; page_size: number; total_items: number; total_pages: number }
  }> {
    const page = params.page ?? 1
    const pageSize = params.page_size ?? 20
    const core = this.agentManager.getInstance('crabot-agent')
    const items = core && (!params.implementation_id || core.implementation_id === params.implementation_id) && (params.auto_start === undefined || core.auto_start === params.auto_start) ? [core] : []
    return { items: items.slice((page - 1) * pageSize, page * pageSize), pagination: { page, page_size: pageSize, total_items: items.length, total_pages: Math.ceil(items.length / pageSize) } }
  }

  private async handleGetAgentInstance(params: { instance_id: string }): Promise<{
    instance: AgentInstance
  }> {
    if (params.instance_id !== 'crabot-agent') throw new Error(`Instance not found: ${params.instance_id}`)
    const instance = this.agentManager.getInstance(params.instance_id)
    if (!instance) {
      throw new Error(`Instance not found: ${params.instance_id}`)
    }
    return { instance }
  }

  private sleepForCoreAgentReady(delayMs: number): Promise<void> {
    return new Promise((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const wake = () => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        if (this.cutoverWakeSleep === wake) this.cutoverWakeSleep = null
        resolve()
      }
      this.cutoverWakeSleep?.()
      this.cutoverWakeSleep = wake
      timer = setTimeout(wake, delayMs)
      timer.unref?.()
    })
  }

  private wakeCoreAgentCutover(): void {
    this.cutoverWakeSleep?.()
    if (!this.cutoverActivated && this.managementOnly) {
      this.cutoverRetryTrigger?.()
    }
  }

  private stopCoreAgentCutoverRetry(): void {
    this.cutoverRetryStopped = true
    if (this.cutoverRetryTimer) {
      clearTimeout(this.cutoverRetryTimer)
      this.cutoverRetryTimer = undefined
    }
    this.cutoverRetryTrigger = null
    this.cutoverWakeSleep?.()
  }

  private async waitForCoreAgentReady(options: { attempts?: number; delayMs?: number } = {}): Promise<void> {
    const attempts = options.attempts ?? 30
    const delayMs = options.delayMs ?? 500
    let lastReason = 'core Agent has not registered'
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (this.cutoverRetryStopped) {
        lastReason = 'admin module stopped'
        break
      }
      try {
        const port = await this.ensureAgentPort()
        if (!port) throw new Error('core Agent port unavailable')
        const health = await this.rpcClient.call<{}, { status?: string; details?: { llm_status?: string } }>(port, 'health', {}, this.config.moduleId)
        if (health.status === 'healthy' && health.details?.llm_status === 'ready') return
        lastReason = `core Agent health=${health.status ?? 'unknown'} configured=${health.details?.llm_status ?? 'unknown'}`
      } catch (error) {
        lastReason = error instanceof Error ? error.message : String(error)
      }
      if (this.cutoverRetryStopped) {
        lastReason = 'admin module stopped'
        break
      }
      if (attempt + 1 < attempts) {
        await this.sleepForCoreAgentReady(delayMs)
        if (this.cutoverRetryStopped) {
          lastReason = 'admin module stopped'
          break
        }
      }
    }
    throw new Error(`Core Agent readiness timed out: ${lastReason}`)
  }

  /** Serialized single-flight retry loop for pending core Agent cutover recovery. */
  scheduleCoreAgentCutoverRetry(options: { retryDelayMs?: number; onRecovered?: () => void } = {}): void {
    if (this.cutoverActivated || !this.managementOnly || this.cutoverRetryStopped || this.cutoverRetryTrigger) return
    const retryDelayMs = options.retryDelayMs ?? 5_000
    let inFlight = false
    let wakeRequested = false

    const armTimer = () => {
      if (this.cutoverActivated || this.cutoverRetryStopped || inFlight || this.cutoverRetryTimer) return
      this.cutoverRetryTimer = setTimeout(() => {
        this.cutoverRetryTimer = undefined
        void runAttempt()
      }, retryDelayMs)
      this.cutoverRetryTimer.unref?.()
    }

    const runAttempt = async (): Promise<void> => {
      if (this.cutoverActivated || this.cutoverRetryStopped) {
        this.cutoverRetryTrigger = null
        return
      }
      if (inFlight) {
        wakeRequested = true
        return
      }
      if (this.cutoverRetryTimer) {
        clearTimeout(this.cutoverRetryTimer)
        this.cutoverRetryTimer = undefined
      }
      inFlight = true
      try {
        await this.completeCoreAgentCutover()
      } catch (retryError) {
        console.error('Core Agent cutover retry failed:', retryError)
      } finally {
        inFlight = false
      }
      if (this.cutoverActivated) {
        if (this.cutoverRetryTimer) {
          clearTimeout(this.cutoverRetryTimer)
          this.cutoverRetryTimer = undefined
        }
        this.cutoverRetryTrigger = null
        options.onRecovered?.()
        return
      }
      if (this.cutoverRetryStopped) {
        this.cutoverRetryTrigger = null
        return
      }
      if (wakeRequested) {
        wakeRequested = false
        void runAttempt()
        return
      }
      armTimer()
    }

    this.cutoverRetryTrigger = () => { void runAttempt() }
    armTimer()
  }

  async completeCoreAgentCutover(): Promise<void> {
    if (this.cutoverActivated || !this.managementOnly) return
    if (this.cutoverAttempt) return this.cutoverAttempt
    this.cutoverRecoveryReason = null
    this.cutoverAttempt = this.completeCoreAgentCutoverAttempt()
      .catch((error) => {
        if (!this.workspaceStartupActivation) {
          this.configInvalidationPublicationEnabled = false
          this.cutoverRecoveryReason = this.classifyCutoverRecoveryReason(error)
        }
        throw error
      })
      .finally(() => { this.cutoverAttempt = null })
    return this.cutoverAttempt
  }

  private classifyCutoverRecoveryReason(error: unknown): string {
    const code = (error as { code?: unknown })?.code
    if (code === 'WORKSPACE_MAINTENANCE') return 'workspace maintenance is waiting for authenticated recovery'
    if (code === 'MODULE_MANAGER_CUTOVER_STOP_FAILED') return 'legacy Agent process tree could not be stopped; retry after recovery'
    if (code === 'MODULE_MANAGER_CUTOVER_CONFLICT') return 'core Agent cutover inventory conflicts with durable marker'
    const message = error instanceof Error ? error.message : String(error)
    if (message.startsWith('Core Agent readiness timed out:')) return 'waiting for core Agent health and authenticated configuration'
    if (message.includes('archive') || message.includes('cutover marker')) return 'legacy Agent archive or cutover marker requires recovery'
    return 'core Agent cutover requires operator recovery before retry'
  }

  private async reconcileCoreAgentCutoverRecord(
    archive: { fingerprint: string; record_count: number },
    completionError: unknown,
  ): Promise<unknown> {
    let response: { record: unknown }
    try {
      response = await this.rpcClient.callModuleManager<Record<string, never>, { record: unknown }>(
        'get_core_agent_cutover_record', {}, this.config.moduleId,
      )
    } catch {
      throw completionError
    }
    const result = response.record as {
      admin_archive_fingerprint?: unknown
      admin_archived_record_count?: unknown
    }
    if (result?.admin_archive_fingerprint !== archive.fingerprint || result?.admin_archived_record_count !== archive.record_count) throw completionError
    return result
  }

  private async completeCoreAgentCutoverAttempt(): Promise<void> {
    const packageEntries = await this.readLegacyAgentPackageEntries()
    const frontWorkerConfigs = await this.readLegacyFrontWorkerConfigSources()
    const deletedIds = await this.legacyArchiveStore.deletedArchiveIds()
    const sources = [
      // P6-D：cutover inventory 直读 legacy 原始文件（unknown + 最小投影），不经运行时 map。
      ...(await this.readLegacyAgentInventorySources()),
      ...packageEntries.map((entry) => ({ source_kind: 'installed_package' as const, source_id: entry.source_id, raw: entry.raw })),
      ...frontWorkerConfigs.map((entry) => ({ source_kind: 'agent_config' as const, source_id: `legacy-${entry.source_id}`, raw: entry.raw })),
    ]
    // tombstone 过滤（§3.3 item 4）：用户显式删除过的 archive 不得被残留源文件复活。
    const filtered = sources.filter((source) => !deletedIds.has(`${source.source_kind}:${source.source_id}`))
    // archive() 合并时对已归档记录的内容变化抛事实冲突（重新进入 gate）；新增条目只扩展只读归档。
    const archive = await this.cutoverStore.archive(filtered)
    const existing = await this.cutoverStore.loadMarker()
    // marker 已提交 cutover 拓扑：提交后的每次重启都必须用已提交的 fingerprint/count 与 MM
    // 握手（MM record 按该值对账）。cutover 之后新增的 legacy 条目可以容忍——与 MM 侧
    // 「archived 子集仍在」的检查语义一致；否则 cutover 后任何新安装模块都会把 admin-web
    // 永久锁在 management-only。
    const handshake = existing
      ? { fingerprint: existing.archive_fingerprint, record_count: existing.archive_record_count }
      : { fingerprint: archive.fingerprint, record_count: archive.record_count }
    if (!this.cutoverBearer) throw new Error('Missing CRABOT_ADMIN_CUTOVER_BEARER')
    let result: unknown
    try {
      result = await this.rpcClient.callModuleManagerSensitive(
        'complete_core_agent_cutover',
        { schema_version: 1, admin_archive_fingerprint: handshake.fingerprint, admin_archived_record_count: handshake.record_count },
        this.config.moduleId,
        { authorizationBearer: this.cutoverBearer },
      )
      const wrapped = result as { record?: unknown }
      if (!wrapped || wrapped.record === undefined) throw new Error('Invalid complete_core_agent_cutover response')
    } catch (error) {
      result = await this.reconcileCoreAgentCutoverRecord(handshake, error)
    }
    if (!existing) {
      await this.cutoverStore.saveMarker({ schema_version: 1, completed: true, completed_at: new Date().toISOString(), archive_fingerprint: archive.fingerprint, archive_record_count: archive.record_count, mm_result: result })
    }
    // A delayed ordinary retry only observes the current recovery's activation.
    if (this.workspaceStartupActivation) return this.workspaceStartupActivation
    // The durable marker commits topology cutover. Readiness activation is a separate,
    // retryable phase: the MM bearer has already been consumed and must never be replayed.
    if (workspaceMaintenancePending(path.resolve(this.adminConfig.data_dir, '..'))) this.workspaceStartupSuspended = true
    if (this.workspaceStartupSuspended) {
      this.workspaceStartupDefinitions ??= this.channelManager.registerBuiltinInstanceDefinitions().then(() => {})
      await this.workspaceStartupDefinitions
      throw new RpcError('WORKSPACE_MAINTENANCE', '工作目录恢复期间管理面保持在线；业务启动等待当前恢复完成。')
    }
    await this.activateCoreAgentBusiness(true)
  }

  /** Ordinary readiness only; topology handshake remains exclusively in its original runner. */
  private async activateCoreAgentBusiness(registerChannels: boolean, verify?: () => Promise<void>): Promise<void> {
    const step = async (action: () => Promise<unknown>) => {
      await verify?.(); await action(); await verify?.()
    }
    await step(() => this.waitForCoreAgentReady())
    this.configInvalidationPublicationEnabled = true
    await step(() => this.configMutationCoordinator.drainPendingInvalidation())
    if (this.workspaceStartupSkillsPending) {
      await step(() => this.skillManager.scanWorkspaceSkills(this.workspaceDir))
      this.workspaceStartupSkillsPending = false
    }
    this.startSystemChannelIntake()
    if (registerChannels) await step(() => this.channelManager.reRegisterInstances())
    await step(() => this.ensureBuiltinSchedules())
    await step(() => this.publishCurrentAgentConfigInvalidation())
    try {
      await verify?.()
    } catch (error) {
      this.configInvalidationPublicationEnabled = false
      throw error
    }
    // §3.19.12 step 4：开放 ingress 前完成 worker implementation 初始迁移
    // （grandfather bootstrap；fresh deploy 只落 completed marker，不 inspect 不付费 verify）。
    // 失败不阻断 Admin 启动：marker 保持 pending，下次启动重试（inspect/commit 幂等）。
    await verify?.()
    try {
      await this.runWorkerImplementationBootstrap()
    } catch (error) {
      console.error('[Admin] worker implementation bootstrap failed (will retry on next start):',
        error instanceof Error ? error.message : String(error))
    }

    await verify?.()
    // Open ingress before arming timers: an already-due one-shot must never fire into
    // the management-only gate and be lost.
    this.cutoverActivated = true
    this.startSchedules()
    this.cutoverRecoveryReason = null
  }

  /** The owning prepared recovery supplies the live guard; no old cutover bearer is consumed. */
  private resumeWorkspaceStartup(verify: () => Promise<void>): Promise<void> {
    if (!this.workspaceStartupSuspended) {
      if (this.cutoverActivated) return Promise.resolve()
      return Promise.reject(new RpcError('SERVICE_UNAVAILABLE', '当前Admin业务启动尚未就绪。'))
    }
    if (!this.workspaceStartupActivation) {
      this.workspaceStartupActivation = Promise.resolve().then(async () => {
        try {
          assertWorkspaceExecutionAllowed(path.resolve(this.adminConfig.data_dir, '..'))
          await this.activateCoreAgentBusiness(false, verify)
          this.workspaceStartupSuspended = false
        } catch (error) {
          this.cutoverActivated = false
          this.configInvalidationPublicationEnabled = false
          this.scheduleEngine.stop()
          await this.stopSystemSchedules()
          throw error
        }
      })
    }
    return this.workspaceStartupActivation
  }

  // ============================================================================
  // Agent Config 协议方法
  // ============================================================================

  private async handleGetAgentConfig(params: { instance_id: string }, context?: RpcHandlerContext, attempt = 0): Promise<{
    config_revision: number
    config: CoreAgentRuntimeConfig
    computer_use_setup?: ComputerUseSetupRequest
  }> {
    if (params.instance_id !== 'crabot-agent') {
      throw new Error('Only exact core Agent may pull runtime config')
    }
    const bearer = context?.authorizationBearer
    if (!bearer) throw new RpcError('UNAUTHORIZED', 'Missing runtime credential')
    await this.rpcClient.callModuleManagerSensitive(
      'verify_core_agent_runtime',
      { expected_module_id: 'crabot-agent' },
      this.config.moduleId,
      { authorizationBearer: bearer },
    )
    const coreRuntime = await this.rpcClient.callModuleManager<
      { module_id: 'crabot-agent' },
      { module_id: string; module_type: string; port: number }
    >('get_module', { module_id: 'crabot-agent' }, this.config.moduleId)
    if (coreRuntime.module_id !== 'crabot-agent' || coreRuntime.module_type !== 'agent' || !Number.isSafeInteger(coreRuntime.port)) {
      throw new Error('Invalid core Agent runtime definition')
    }
    const epochBefore = await this.configMutationCoordinator.readCommittedEpoch()
    if (epochBefore === null) {
      // A durable mutation performs several fsync writes and can hold the outbox for tens to
      // hundreds of milliseconds; give the coherent read a bounded window that outlasts a
      // normal mutation before failing closed (the Agent outer pull retries regardless).
      if (attempt >= 25) throw new Error('Core Agent config mutation is active; retry later')
      await new Promise((resolve) => setTimeout(resolve, 20))
      return this.handleGetAgentConfig(params, context, attempt + 1)
    }
    const config = this.agentManager.getConfig(params.instance_id)
    if (!config) {
      throw new Error(`Config not found for instance: ${params.instance_id}`)
    }

    // 未知 slot 不属于 v3 静态 core definition，拒绝而不是 fallback 到旧实现。
    const modelRoles = CORE_AGENT_DEFINITION.model_roles ?? []
    for (const key of Object.keys(config.model_config)) {
      if (!modelRoles.some((role) => role.key === key)) throw new Error(`Unknown core Agent model role: ${key}`)
    }
    for (const key of Object.keys(config.thinking ?? {})) {
      if (!modelRoles.some((role) => role.key === key)) throw new Error(`Unknown core Agent thinking role: ${key}`)
    }

    // 全局默认 LLM 配置（作为 fallback，未配置时为 null）
    let globalLLM: LLMConnectionInfo | null = null
    try {
      globalLLM = await this.modelProviderManager.resolveModelConfig({
        module_id: params.instance_id,
        role: 'llm',
      }) as LLMConnectionInfo
    } catch {
      // 首次安装时全局 LLM 未配置，允许返回空 model_config
    }

    // 获取静态 core Agent model_roles（legacy registry不参与运行时）
    const impl = CORE_AGENT_DEFINITION

    // 实时解析每个 slot 引用为连接信息，按 model_roles 遍历
    const resolvedModelConfig: Record<string, LLMConnectionInfo> = {}

    for (const role of modelRoles) {
      const ref = config.model_config[role.key]
      const fallback = role.fallback ?? 'global_default'
      const slotThinking = config.thinking?.[role.key]

      if (ref) {
        // 用户显式配置了此 slot
        try {
          resolvedModelConfig[role.key] = await this.modelProviderManager.buildConnectionInfo(
            ref.provider_id, ref.model_id
          ) as LLMConnectionInfo
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error)
          if (fallback === 'global_default' && globalLLM) {
            console.warn(`[Admin] Slot "${role.key}" ref resolve failed: ${msg}, using global default`)
            resolvedModelConfig[role.key] = globalLLM
          } else {
            console.warn(`[Admin] Slot "${role.key}" ref resolve failed: ${msg}, slot unavailable`)
          }
        }
      } else if (fallback === 'global_default' && globalLLM) {
        // 未配置 + fallback 到全局默认
        resolvedModelConfig[role.key] = globalLLM
      }
      // fallback === 'none' 且未配置 → 不加入 resolvedModelConfig

      // 思考强度跟 slot 走（protocol-admin §3.19.8）：模型来自 slot 覆盖或全局默认都一样附加；
      // "跟随默认"（槽位无 thinking 配置）时不加任何字段，请求保持现状。
      const resolved = resolvedModelConfig[role.key]
      if (resolved && slotThinking) {
        resolvedModelConfig[role.key] = {
          ...resolved,
          ...(slotThinking.thinking_level !== undefined && { thinking_level: slotThinking.thinking_level }),
          ...(slotThinking.thinking_custom !== undefined && { thinking_custom: slotThinking.thinking_custom }),
        }
      }
    }

    if (!resolvedModelConfig.powerful) {
      throw new RpcError('ADMIN_CORE_AGENT_MODEL_NOT_CONFIGURED', 'Core Agent powerful model is not configured')
    }

    // 所有 enabled MCP server 都对所有 agent 实例可见——
    // 不再区分 builtin / user-installed，不再读 config.mcp_server_ids（已 @deprecated）
    const enabledMcpServers = this.mcpServerManager.list().filter((s) => s.enabled)

    // 标准内置 Scrapling 使用产品运行环境；所有 Worker 消费同一份解析结果。
    const { resolveScraplingConfig } = require(path.join(CRABOT_HOME, 'scripts/lib/scrapling-runtime.cjs'))
    const mcpServerConfigs = (await Promise.all(enabledMcpServers.map(async (s) => {
      try {
        const config = resolveScraplingConfig(
          CRABOT_HOME, getDataRootDir(), s, this.mcpServerManager.toAgentConfig(s),
        ) as ReturnType<MCPServerManager['toAgentConfig']>
        return [await resolveManagedMcpConfig(CRABOT_HOME, getDataRootDir(), s, config)]
      } catch (error) {
        console.warn(`[Admin] MCP server "${s.name}" unavailable:`, error instanceof Error ? error.message : String(error))
        return []
      }
    }))).flat()

    // subagents：startup pull 时就带上，避免 Agent 启动期 subagents 空窗。
    // 历史 bug：subagents 只走 push 不走 get_agent_config → agent 启动时 this.subAgents 为空，
    // worker loop 在 push 送达前 snapshot 就拿到空列表 → goal 审计找不到 builtin-goal-auditor →
    // end-turn gate fail open → goal 任务没满足目标就被放完成。startup 就带上从根上消除该 race。
    const subagents = await this.buildSubAgentConfigsForPush(config, resolvedModelConfig)

    // 对外可达 base URL，供 agent 拼临时页面链接（<base>/tmp-pages/<id>）
    const tmpPageBaseUrl = resolveTmpPageBaseUrl(
      this.modelProviderManager.getGlobalConfig().public_base_url,
      this.adminConfig.web_port,
    )

    // 生图能力：解析全局图像 slot，随 config 推给 agent
    const imageFields = imageResultToConfigFields(
      await this.modelProviderManager.resolveImageConfig(),
    )

    const epoch = await this.configMutationCoordinator.readCommittedEpoch()
    if (epoch === null || epoch.revision !== epochBefore.revision || epoch.generation !== epochBefore.generation) {
      if (attempt >= 25) throw new Error('Core Agent config changed during resolution; retry later')
      await new Promise((resolve) => setTimeout(resolve, 20))
      return this.handleGetAgentConfig(params, context, attempt + 1)
    }
    // 实例配置为 slot 制；legacy front/worker roles 不下发，Agent 内部自行补齐。
    const resolvedAgentConfig: ResolvedAgentConfig = {
      ...config,
      model_config: resolvedModelConfig,
      tmp_page_base_url: tmpPageBaseUrl,
      observability_retention_days: this.modelProviderManager.getGlobalConfig().observability_retention_days ?? 7,
      mcp_servers: mcpServerConfigs,
      skills: this.skillManager.list()
        .filter((s) => {
          if (!s.enabled) return false
          if (!s.skill_dir) {
            console.warn(`[Admin] skill "${s.name}" (${s.id}) skill_dir missing — skipped from agent push`)
            return false
          }
          return true
        })
        .map((s) => this.skillManager.toAgentConfig(s)),
      subagents,
    }
    const runtimeConfig: CoreAgentRuntimeConfig = {
      module_id: 'crabot-agent',
      module_type: 'agent',
      version: '0.2.0',
      protocol_version: '3.4.0',
      port: coreRuntime.port,
      orchestration: coreAgentOrchestrationConfig(),
      agent_config: resolvedAgentConfig,
      ...imageFields,
      ...(config.extra ? { extra: config.extra } : {}),
      worker_implementations: await this.buildWorkerImplementationRuntimeConfig(),
    }
    delete runtimeConfig.agent_config.extra
    // thinking 是 Admin 侧存储格式（槽位引用语义），下发的是已附加到 model_config 的解析结果
    delete runtimeConfig.agent_config.thinking
    return {
      config_revision: epoch.revision,
      config: runtimeConfig,
      ...(this.computerUseSetup?.requestForAgent() ? { computer_use_setup: this.computerUseSetup.requestForAgent() } : {}),
    }
  }

  private async handleIssueAgentCliCredential(
    params: IssueAgentCliCredentialParams,
    context?: RpcHandlerContext,
  ): Promise<IssueAgentCliCredentialResult> {
    const bearer = context?.authorizationBearer
    if (!bearer) throw new RpcError('UNAUTHORIZED', 'Missing runtime credential')
    await this.rpcClient.callModuleManagerSensitive(
      'verify_core_agent_runtime',
      { expected_module_id: 'crabot-agent' },
      this.config.moduleId,
      { authorizationBearer: bearer },
    )

    const credential = params?.context
    if (!credential || typeof credential !== 'object') throw new RpcError('INVALID_PARAMS', 'context is required')
    this.validateTargetSession(credential.target_session)
    if (credential.manager_key !== `${credential.target_session.channel_id}::${credential.target_session.session_id}`) {
      throw new RpcError('INVALID_PARAMS', 'manager_key does not match target_session')
    }
    const execution = credential.execution
    const validExecution = execution?.kind === 'worker'
      ? typeof execution.worker_id === 'string' && execution.worker_id.length > 0
        && typeof execution.incarnation_id === 'string' && execution.incarnation_id.length > 0
      : execution?.kind === 'legacy_task'
        && typeof execution.task_id === 'string' && execution.task_id.length > 0
    if (!validExecution) throw new RpcError('INVALID_PARAMS', 'execution is invalid')
    if (credential.target_session.type === 'private' && !credential.creator_friend_id) {
      throw new RpcError('FORBIDDEN', 'Private Agent execution has no trusted creator')
    }
    const isAdminChatMaster = isAdminChatMasterIdentity(credential.creator_friend_id, credential.target_session)
    // 群聊按 target 的群权限授权，creator 只作审计，不要求其仍在好友表中。
    if (credential.target_session.type === 'private'
      && credential.creator_friend_id && !isAdminChatMaster && !this.friends.has(credential.creator_friend_id)) {
      throw new RpcError('FORBIDDEN', 'Credential principal is unavailable')
    }

    const now = Math.floor(Date.now() / 1000)
    const payload: JwtPayload = {
      sub: 'agent-cli',
      iat: now,
      exp: now + this.adminConfig.token_ttl,
      agent_cli: {
        execution: { ...execution } as AgentCliExecutionRef,
        manager_key: credential.manager_key,
        target_session: { ...credential.target_session },
        ...(credential.creator_friend_id ? { creator_friend_id: credential.creator_friend_id } : {}),
      },
    }
    return {
      token: signJwt(payload, this.jwtSecret),
      expires_at: new Date(payload.exp * 1000).toISOString(),
    }
  }

  private async authorizeAgentCliRequest(
    payload: JwtPayload,
    method: string | undefined,
    pathname: string,
  ): Promise<AgentCliWebAuth> {
    const route = classifyAgentCliRoute(method, pathname)
    const credential = payload.agent_cli
    if (!route || !credential) throw new RpcError('FORBIDDEN', 'Agent CLI route is not allowed')

    let execution: { valid: true; cli_access: 'none' | 'read' | 'write'; shell: boolean; request_verified?: true }
    try {
      const port = await this.ensureAgentPort()
      if (!port) throw new Error('Agent unavailable')
      execution = await this.rpcClient.call<
        { execution: AgentCliExecutionRef; domain: CliDomain; access: 'read' | 'write' },
        { valid: true; cli_access: 'none' | 'read' | 'write'; shell: boolean; request_verified?: true }
      >(port, 'authorize_agent_cli_execution', {
        execution: credential.execution,
        domain: route.domain,
        access: route.access,
      }, this.config.moduleId)
    } catch (error) {
      if (error instanceof RpcCallError && error.code === 'FORBIDDEN') {
        throw new RpcError('FORBIDDEN', 'Agent execution is not authorized')
      }
      throw new Error('Agent unavailable')
    }
    if (execution.valid !== true || !['none', 'read', 'write'].includes(execution.cli_access)
      || typeof execution.shell !== 'boolean') throw new RpcError('FORBIDDEN', 'Invalid execution authorization')

    if (execution.request_verified === true) {
      if (credential.execution.kind !== 'worker' || credential.target_session.type !== 'group'
        || !execution.shell || !hasCliAccess(execution.cli_access, route.access)) throw new RpcError('FORBIDDEN', 'Invalid request authorization')
      return { context: credential, shell: true, masterPrivate: false }
    }
    const principal = await this.resolvePrincipalPermissions({
      ...(credential.target_session.type === 'private' && credential.creator_friend_id
        ? { sender_friend_id: credential.creator_friend_id }
        : {}),
      channel_id: credential.target_session.channel_id,
      session_id: credential.target_session.session_id,
      session_type: credential.target_session.type,
    })
    if (!hasCliAccess(execution.cli_access, route.access)
      || !hasCliAccess(principal.resolved.cli_access[route.domain], route.access)) {
      throw new RpcError('FORBIDDEN', 'Agent CLI permission denied')
    }
    const isAdminChatMaster = isAdminChatMasterIdentity(credential.creator_friend_id, credential.target_session)
    const friend = credential.creator_friend_id
      ? (isAdminChatMaster ? this.findMasterFriend() : this.friends.get(credential.creator_friend_id))
      : undefined
    return {
      context: credential,
      shell: principal.resolved.tool_access.shell && execution.shell,
      masterPrivate: credential.target_session.type === 'private'
        && (isAdminChatMaster || friend?.permission === 'master'),
    }
  }

  /**
   * 槽位 thinking 配置校验（2026-08，protocol-admin §3.19.6）。
   * 纯校验逻辑见 agent-config-thinking.ts；这里组装 roleKeys 与 provider format 解析回调。
   */
  private validateAgentSlotThinking(params: UpdateAgentConfigParams): void {
    const roleKeys = new Set((CORE_AGENT_DEFINITION.model_roles ?? []).map((r) => r.key))
    validateAgentSlotThinking(
      params.model_config,
      params.thinking,
      roleKeys,
      (roleKey) => {
        const ref = params.model_config?.[roleKey]
        const globalCfg = this.modelProviderManager.getGlobalConfig()
        const providerId = ref?.provider_id ?? globalCfg.default_llm_provider_id
        const provider = providerId ? this.modelProviderManager.getProvider(providerId) : undefined
        return provider?.format
      },
    )
  }

  private async handleUpdateAgentConfig(params: UpdateAgentConfigParams): Promise<{
    config: AgentInstanceConfig
  }> {
    if (params.instance_id !== 'crabot-agent') {
      throw new RpcError('ADMIN_HOTPLUG_NOT_ALLOWED', 'Legacy Agent configuration is read-only')
    }
    this.validateAgentSlotThinking(params)
    const config = await this.agentManager.updateConfig(params)
    this.publishAdminEvent('admin.agent_instance_config_updated', {
      instance_id: params.instance_id,
      config,
    })
    return { config }
  }

  // ============================================================================
  // MCP Server REST API 处理方法
  // ============================================================================

  private desktopSetup(): ComputerUseSetup {
    if (!this.computerUseSetup) {
      const helper = require(path.join(CRABOT_HOME, 'scripts/lib/computer-use-setup.cjs'))
      const { assertHostExecutionAllowed } = require(path.join(CRABOT_HOME, 'scripts/lib/system-host-execution.cjs'))
      this.computerUseSetup = new ComputerUseSetup({
        configuration: () => {
          const entry = this.mcpServerManager.list().find(server => server.name === 'computer-use')
          const standard = !!entry?.is_builtin && isStandardComputerUse(entry)
          return { enabled: entry?.enabled === true, standard,
            root: standard ? path.resolve(path.dirname(entry!.args![0]), '../../..') : CRABOT_HOME,
            key: crypto.createHash('sha256').update(JSON.stringify(entry ? { id: entry.id, enabled: entry.enabled, transport: entry.transport, command: entry.command, args: entry.args, env: entry.env } : null)).digest('hex') }
        },
        hostSetupAllowed: () => {
          try {
            assertHostExecutionAllowed(CRABOT_HOME)
            return true
          } catch { return false }
        },
        host: () => helper.describeHost(),
        runtime: async () => {
          const resolved = await this.rpcClient.callModuleManager<{ module_id: string }, { modules: Array<{ module_id: string; port: number }> }>(
            'resolve', { module_id: 'crabot-agent' }, this.config.moduleId)
          const module = resolved.modules.find(item => item.module_id === 'crabot-agent')
          if (!module) throw new Error('COMPUTER_USE_AGENT_UNAVAILABLE')
          const health = await this.rpcClient.call<Record<string, never>, { details?: { computer_use?: ComputerUseRuntimeStatus } }>(
            module.port, 'health', {}, this.config.moduleId)
          const status = health.details?.computer_use
          if (!status || !['uninitialized', 'connecting', 'ready', 'quarantined'].includes(status.state)) throw new Error('COMPUTER_USE_AGENT_UNAVAILABLE')
          return status
        },
        permissions: (root, signal) => helper.readPermissions(root, { signal }),
        request: (root, capture, signal) => helper.requestPermissions(root, { signal, probeCapture: capture }),
        settings: (root, permission, signal) => helper.openSettings(root, permission, { signal }),
        appPath: root => process.platform === 'darwin' ? helper.appPath(root) : undefined,
        reveal: root => helper.revealApp(root),
        invalidate: async () => { await this.publishAgentConfigInvalidation() },
      })
    }
    return this.computerUseSetup
  }

  private async handleComputerUseSetupApi(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const header = req.headers.authorization
    const token = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : ''
    const human = await this.verifyHumanToken(token)
    if (!human) {
      const forbidden = this.isNonHumanToken(token)
      sendJson(res, forbidden ? 403 : 401, { error: forbidden ? 'Forbidden' : 'Unauthorized' }); return
    }
    if (!Number.isSafeInteger(human.exp) || human.exp <= Date.now() / 1000) { sendJson(res, 401, { error: 'Unauthorized' }); return }
    if (human.sub !== 'admin') { sendJson(res, 403, { error: 'Forbidden' }); return }
    try {
      const setup = this.desktopSetup()
      if (req.method === 'GET') { sendJson(res, 200, await setup.status()); return }
      let raw: unknown
      try { raw = await this.readJsonBody<unknown>(req) }
      catch { sendJson(res, 400, { error: 'INVALID_PARAMS' }); return }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { sendJson(res, 400, { error: 'INVALID_PARAMS' }); return }
      const body = raw as Record<string, unknown>
      if (req.method === 'DELETE') {
        if (Object.keys(body).some(key => key !== 'setup_id') || typeof body.setup_id !== 'string' || !body.setup_id) { sendJson(res, 400, { error: 'INVALID_PARAMS' }); return }
        sendJson(res, 200, await setup.cancel(body.setup_id)); return
      }
      if (Object.keys(body).some(key => key !== 'action') || ![undefined, 'start', 'reveal_app'].includes(body.action as never)) { sendJson(res, 400, { error: 'INVALID_PARAMS' }); return }
      sendJson(res, body.action === 'reveal_app' ? 200 : 202,
        body.action === 'reveal_app' ? await setup.reveal() : await setup.start())
    } catch (error) {
      const reason = error instanceof Error && /^COMPUTER_USE_[A-Z_]+$/.test(error.message) ? error.message : 'COMPUTER_USE_SETUP_FAILED'
      const conflict = ['COMPUTER_USE_SETUP_CHANGED', 'COMPUTER_USE_DISABLED', 'COMPUTER_USE_CUSTOM_BACKEND',
        'COMPUTER_USE_INTERACTIVE_SESSION_REQUIRED', 'COMPUTER_USE_PLATFORM_UNSUPPORTED', 'COMPUTER_USE_MANAGED_DESKTOP_REQUIRED']
      sendJson(res, conflict.includes(reason) ? 409 : 503, { error: reason })
    }
  }

  private async handleListMCPServersApi(
    _req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    const servers = this.mcpServerManager.list()
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(servers))
  }

  private async handleCreateMCPServerApi(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    try {
      const params = await this.readJsonBody<Parameters<MCPServerManager['create']>[0]>(req)
      const server = await this.mcpServerManager.create(params)
      res.writeHead(201, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(server))
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'create failed' }))
    }
  }

  private async handleGetMCPServerApi(
    _req: IncomingMessage,
    res: ServerResponse,
    id: string
  ): Promise<void> {
    const server = this.mcpServerManager.get(id)
    if (!server) {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'MCP Server not found' }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(server))
  }

  private async handleUpdateMCPServerApi(
    req: IncomingMessage,
    res: ServerResponse,
    id: string
  ): Promise<void> {
    try {
      const params = await this.readJsonBody<Parameters<MCPServerManager['update']>[1]>(req)
      const server = await this.mcpServerManager.update(id, params)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(server))
    } catch (err) {
      const status = err instanceof Error && err.message.includes('not found') ? 404 : 400
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'update failed' }))
    }
  }

  private async handleDeleteMCPServerApi(
    _req: IncomingMessage,
    res: ServerResponse,
    id: string
  ): Promise<void> {
    try {
      await this.mcpServerManager.delete(id)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ deleted: true }))
    } catch (err) {
      const status = err instanceof Error && err.message.includes('not found') ? 404 : 400
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'delete failed' }))
    }
  }

  // ============================================================================
  // Skill REST API 处理方法
  // ============================================================================

  private async handleListSkillsApi(
    _req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    const skills = this.skillManager.list()
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(await this.skillManager.toRestEntries(skills)))
  }

  private async handleCreateSkillApi(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    try {
      const params = await this.readJsonBody<Parameters<SkillManager['create']>[0]>(req)
      const skill = await this.skillManager.create(params)
      res.writeHead(201, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(await this.skillManager.toRestEntry(skill)))
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'create failed' }))
    }
  }

  private async handleGetSkillApi(
    _req: IncomingMessage,
    res: ServerResponse,
    id: string
  ): Promise<void> {
    const skill = this.skillManager.get(id)
    if (!skill) {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Skill not found' }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(await this.skillManager.toRestEntry(skill)))
  }

  private async handleGetSkillPreviousContentApi(
    _req: IncomingMessage,
    res: ServerResponse,
    id: string,
  ): Promise<void> {
    const data = await this.skillManager.readPreviousContent(id)
    if (!data) {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: '没有上一版' }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(data))
  }

  private async handleUpdateSkillApi(
    req: IncomingMessage,
    res: ServerResponse,
    id: string
  ): Promise<void> {
    try {
      const params = await this.readJsonBody<Parameters<SkillManager['update']>[1]>(req)
      const skill = await this.skillManager.update(id, params)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(await this.skillManager.toRestEntry(skill)))
    } catch (err) {
      const status = err instanceof Error && err.message.includes('not found') ? 404 : 400
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'update failed' }))
    }
  }

  private async handleDeleteSkillApi(
    _req: IncomingMessage,
    res: ServerResponse,
    id: string
  ): Promise<void> {
    try {
      await this.skillManager.delete(id)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ deleted: true }))
    } catch (err) {
      const status = err instanceof Error && err.message.includes('not found') ? 404 : 400
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'delete failed' }))
    }
  }

  // ============================================================================
  // SubAgent REST API 处理方法
  // ============================================================================

  private async handleListSubAgentsApi(
    _req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const list = this.subAgentManager.list()
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(list))
  }

  private async handleGetSubAgentApi(
    _req: IncomingMessage,
    res: ServerResponse,
    id: string,
  ): Promise<void> {
    const entry = this.subAgentManager.get(id)
    if (!entry) {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: `SubAgent not found: ${id}` }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(entry))
  }

  private async handleCreateSubAgentApi(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    try {
      const body = await this.readJsonBody<Parameters<typeof this.subAgentManager.create>[0]>(req)
      const entry = await this.subAgentManager.create(body)
      res.writeHead(201, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(entry))
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: msg }))
    }
  }

  private async handleUpdateSubAgentApi(
    req: IncomingMessage,
    res: ServerResponse,
    id: string,
  ): Promise<void> {
    try {
      const body = await this.readJsonBody<Parameters<typeof this.subAgentManager.update>[1]>(req)
      const entry = await this.subAgentManager.update(id, body)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(entry))
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const status = msg.includes('not found') ? 404 : 400
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: msg }))
    }
  }

  private async handleDeleteSubAgentApi(
    _req: IncomingMessage,
    res: ServerResponse,
    id: string,
  ): Promise<void> {
    try {
      await this.subAgentManager.delete(id)
      res.writeHead(204)
      res.end()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const status = msg.includes('not found') ? 404 : 400
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: msg }))
    }
  }

  // ============================================================================
  // MCP Server 导入 REST API 处理方法
  // ============================================================================

  private async handleImportMCPServersFromJsonApi(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    try {
      const body = await this.readJsonBody<{ json: string }>(req)
      const entries = await this.mcpServerManager.importFromJson(body.json)
      res.writeHead(201, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ entries, count: entries.length }))
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'import failed' }))
    }
  }

  // ============================================================================
  // Skill 导入 REST API 处理方法
  // ============================================================================

  private async handleScanSkillGitApi(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    try {
      const body = await this.readJsonBody<{ git_url: string }>(req)
      const skills = await this.skillManager.scanGitRepo(body.git_url)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ skills }))
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'scan failed' }))
    }
  }

  /**
   * 将 DuplicateSkillError 转为 409 响应。前端可据此弹确认框并重试（携带 overwrite:true）。
   */
  private writeDuplicateSkillResponse(res: ServerResponse, err: DuplicateSkillError): void {
    res.writeHead(409, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      error: err.message,
      code: err.code,
      existing: {
        id: err.existing.id,
        name: err.existing.name,
        version: err.existing.version,
        is_builtin: err.existing.is_builtin,
      },
      incoming: err.incoming,
    }))
  }

  private async handleInstallSkillGitApi(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    try {
      const body = await this.readJsonBody<{ skill_md_url: string; source_git_url?: string; overwrite?: boolean }>(req)
      const { entry, was_overwrite } = await this.skillManager.importFromGit(
        body.skill_md_url, body.source_git_url, body.overwrite,
      )
      res.writeHead(201, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ...await this.skillManager.toRestEntry(entry), was_overwrite }))
    } catch (err) {
      if (err instanceof DuplicateSkillError) {
        this.writeDuplicateSkillResponse(res, err)
        return
      }
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'install failed' }))
    }
  }

  private async handleImportSkillLocalApi(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    try {
      const body = await this.readJsonBody<{ dir_path: string; overwrite?: boolean }>(req)
      const { entry, was_overwrite } = await this.skillManager.importFromLocalPath(body.dir_path, body.overwrite)
      res.writeHead(201, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ...await this.skillManager.toRestEntry(entry), was_overwrite }))
    } catch (err) {
      if (err instanceof DuplicateSkillError) {
        this.writeDuplicateSkillResponse(res, err)
        return
      }
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'import failed' }))
    }
  }

  private async handleImportSkillUploadApi(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    try {
      // base64 编码后约为原始大小的 1.37 倍，允许最大 50MB zip 文件
      const body = await this.readJsonBody<{ base64_content: string; filename: string; overwrite?: boolean }>(req, 70 * 1024 * 1024)
      const { entry, was_overwrite } = await this.skillManager.importFromZip(
        body.base64_content, body.filename, body.overwrite,
      )
      res.writeHead(201, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ...await this.skillManager.toRestEntry(entry), was_overwrite }))
    } catch (err) {
      if (err instanceof DuplicateSkillError) {
        this.writeDuplicateSkillResponse(res, err)
        return
      }
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'import failed' }))
    }
  }

  /**
   * POST /api/openclaw-import/parse — 流式接收 OpenClaw backup .tar.gz（可能 GB 级，
   * 直接 pipe 落临时文件，绝不 buffer 进内存），解析出备份概览。
   */
  private async handleOpenClawImportParseApi(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const store = this.openclawImportStore!
    const { token, path: tmpFile } = store.stage()
    try {
      await pipeline(req, createWriteStream(tmpFile))
      const result = await buildBackupOverview(tmpFile)
      if (!result.ok) {
        await store.discard(token)
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: result.error }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ token, overview: result.overview }))
    } catch (err) {
      await store.discard(token)
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'parse failed' }))
    }
  }

  /**
   * POST /api/openclaw-import/execute — 按用户勾选执行导入，用后即焚临时归档。
   * body: { token, selections }
   */
  private async handleOpenClawImportExecuteApi(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const store = this.openclawImportStore!
    let activeToken: string | undefined
    try {
      const body = await this.readJsonBody<{ token: string; selections: ImportSelections }>(req)
      const archivePath = store.resolve(body.token)
      if (!archivePath) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: '上传 token 已失效，请重新上传备份' }))
        return
      }
      activeToken = body.token

      const memoryPort = await this.getMemoryPort()
      const deps = buildImportDeps({
        listProviderNames: () => this.modelProviderManager.listProviders().map((p) => p.name),
        createProvider: (p) => this.modelProviderManager.createProvider(p),
        listChannelNames: () => this.channelManager.listInstances().items.map((i) => i.name),
        createChannel: (p) => this.channelManager.createInstance(p),
        listMcpNames: () => this.mcpServerManager.list().map((s) => s.name),
        importMcpJson: (json) => this.mcpServerManager.importFromJson(json),
        listSkillNames: () => this.skillManager.list().map((s) => s.name),
        importSkillDir: (dir) => this.skillManager.importFromLocalPath(dir),
        writeLongTerm: (params) =>
          this.callMemoryAsAdmin(req, memoryPort, 'write_long_term', {
            ...params, author: 'user', status: 'confirmed', visibility: 'internal', scopes: [],
          }),
        workspaceDir: this.workspaceDir,
      })

      const tempDir = path.join(os.tmpdir(), `openclaw-import-work-${crypto.randomUUID()}`)
      const summary = await runImport({ archivePath, tempDir, selections: body.selections, deps })

      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(summary))
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'import failed' }))
    } finally {
      // 终态清理：成功 / 失败都丢弃暂存归档（取消/放弃由 TTL 清扫兜底）
      if (activeToken) await store.discard(activeToken)
    }
  }

  private async handleRestoreSkillApi(
    _req: IncomingMessage,
    res: ServerResponse,
    id: string,
  ): Promise<void> {
    try {
      const entry = await this.skillManager.restore(id)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(await this.skillManager.toRestEntry(entry)))
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'restore failed' }))
    }
  }

  private get workspaceDir(): string {
    return process.env.WORKSPACE_DIR || path.dirname(this.adminConfig.data_dir)
  }

  private async handleScanWorkspaceSkillsApi(
    _req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    try {
      const workspaceDir = this.workspaceDir
      const added = await this.skillManager.scanWorkspaceSkills(workspaceDir)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ added, workspace_dir: workspaceDir }))
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : '扫描失败' }))
    }
  }

  // ============================================================================
  // Channel Implementation 协议方法
  // ============================================================================

  private async handleListChannelImplementations(params: ListChannelImplementationsParams): Promise<{
    items: ChannelImplementation[]
    pagination: { page: number; page_size: number; total_items: number; total_pages: number }
  }> {
    return this.channelManager.listImplementations(params)
  }

  private async handleGetChannelImplementation(params: { implementation_id: string }): Promise<{
    implementation: ChannelImplementation
  }> {
    const impl = this.channelManager.getImplementation(params.implementation_id)
    if (!impl) {
      throw new Error(`Implementation not found: ${params.implementation_id}`)
    }
    return { implementation: impl }
  }

  // ============================================================================
  // Channel Instance 协议方法
  // ============================================================================

  private async handleListChannelInstances(params: ListChannelInstancesParams): Promise<{
    items: ChannelInstance[]
    pagination: { page: number; page_size: number; total_items: number; total_pages: number }
  }> {
    return this.channelManager.listInstances(params)
  }

  private async handleGetChannelInstance(params: { instance_id: string }): Promise<{
    instance: ChannelInstance
  }> {
    const instance = this.channelManager.getInstance(params.instance_id)
    if (!instance) {
      throw new Error(`Instance not found: ${params.instance_id}`)
    }
    return { instance }
  }

  private async handleCreateChannelInstance(params: CreateChannelInstanceParams): Promise<{
    instance: ChannelInstance
  }> {
    const instance = await this.channelManager.createInstance(params)
    this.publishAdminEvent('admin.channel_instance_created', { instance })
    return { instance }
  }

  private async handleUpdateChannelInstance(params: UpdateChannelInstanceParams): Promise<{
    instance: ChannelInstance
  }> {
    const instance = await this.channelManager.updateInstance(params)
    this.publishAdminEvent('admin.channel_instance_updated', { instance })
    return { instance }
  }

  private async handleDeleteChannelInstance(params: { instance_id: string }): Promise<{
    deleted: true
  }> {
    const binding = this.systemChannelBindings.get(params.instance_id)
    await this.channelManager.deleteInstance(params.instance_id)
    if (binding && this.systemChannelBindings.get(params.instance_id) === binding) {
      this.systemChannelStore?.retire(binding.origin, binding.account)
      this.systemChannelBindings.delete(params.instance_id)
    }
    this.publishAdminEvent('admin.channel_instance_deleted', { instance_id: params.instance_id })
    return { deleted: true }
  }

  // ============================================================================
  // Channel Config 协议方法
  // ============================================================================

  private async handleGetChannelConfig(params: { instance_id: string }): Promise<{
    config: ChannelConfig
    schema?: any
  }> {
    return this.channelManager.getConfig(params.instance_id)
  }

  private async handleUpdateChannelConfig(params: UpdateChannelConfigParams): Promise<{
    config: ChannelConfig
    requires_restart: boolean
  }> {
    const result = await this.channelManager.updateConfig(params)
    this.publishAdminEvent('admin.channel_instance_config_updated', {
      instance_id: params.instance_id,
      config: result.config,
    })
    return result
  }

  // ============================================================================
  // Agent Implementation REST API
  // ============================================================================

  private async handleListImplementationsApi(
    _req: IncomingMessage,
    res: ServerResponse,
    url: URL
  ): Promise<void> {
    const type = url.searchParams.get('type') as 'builtin' | 'installed' | null
    const engine = url.searchParams.get('engine') as AgentImplementation['engine'] | null
    const page = parseInt(url.searchParams.get('page') ?? '1', 10)
    const pageSize = parseInt(url.searchParams.get('page_size') ?? '20', 10)

    const result = await this.handleListAgentImplementations({
      ...(type ? { type } : {}),
      ...(engine ? { engine } : {}),
      page,
      page_size: pageSize,
    })

    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(result))
  }

  private async handleGetImplementationApi(
    _req: IncomingMessage,
    res: ServerResponse,
    id: string
  ): Promise<void> {
    if (id !== 'default' && id !== 'crabot-agent') {
      res.writeHead(404)
      res.end(JSON.stringify({ error: 'Implementation not found' }))
      return
    }
    const impl = this.agentManager.getImplementation(id)
    if (!impl) {
      res.writeHead(404)
      res.end(JSON.stringify({ error: 'Implementation not found' }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ implementation: impl }))
  }

  // ============================================================================
  // Agent Instance REST API
  // ============================================================================

  private async handleListInstancesApi(
    _req: IncomingMessage,
    res: ServerResponse,
    url: URL
  ): Promise<void> {
    const implementationId = url.searchParams.get('implementation_id')
    const autoStartParam = url.searchParams.get('auto_start')
    const page = parseInt(url.searchParams.get('page') ?? '1', 10)
    const pageSize = parseInt(url.searchParams.get('page_size') ?? '20', 10)

    const result = await this.handleListAgentInstances({
      ...(implementationId ? { implementation_id: implementationId } : {}),
      ...(autoStartParam !== null ? { auto_start: autoStartParam === 'true' } : {}),
      page,
      page_size: pageSize,
    })

    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(result))
  }

  private async handleCreateInstanceApi(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.writeHead(410, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ code: 'ADMIN_HOTPLUG_NOT_ALLOWED', error: 'Dynamic Agent instances are retired; only builtin crabot-agent is supported' }))
  }

  private async handleGetInstanceApi(
    _req: IncomingMessage,
    res: ServerResponse,
    id: string
  ): Promise<void> {
    if (id !== 'crabot-agent') {
      res.writeHead(404)
      res.end(JSON.stringify({ error: 'Instance not found' }))
      return
    }
    const instance = this.agentManager.getInstance(id)
    if (!instance) {
      res.writeHead(404)
      res.end(JSON.stringify({ error: 'Instance not found' }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ instance }))
  }

  private async handleUpdateInstanceApi(
    _req: IncomingMessage,
    res: ServerResponse,
    _id: string
  ): Promise<void> {
    sendJson(res, 410, { code: 'ADMIN_HOTPLUG_NOT_ALLOWED', error: 'Dynamic Agent instances are retired; legacy Agent records are read-only' })
  }

  private async handleDeleteInstanceApi(
    _req: IncomingMessage,
    res: ServerResponse,
    _id: string
  ): Promise<void> {
    sendJson(res, 410, { code: 'ADMIN_HOTPLUG_NOT_ALLOWED', error: 'Dynamic Agent instances are retired; legacy Agent records are read-only' })
  }

  // ============================================================================
  // Agent Config REST API
  // ============================================================================

  private async handleGetInstanceConfigApi(
    _req: IncomingMessage,
    res: ServerResponse,
    id: string
  ): Promise<void> {
    if (id !== 'crabot-agent') {
      res.writeHead(404)
      res.end(JSON.stringify({ error: 'Config not found' }))
      return
    }
    const config = this.agentManager.getConfig(id)
    if (!config) {
      res.writeHead(404)
      res.end(JSON.stringify({ error: 'Config not found' }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ config }))
  }

  private async handleUpdateInstanceConfigApi(
    req: IncomingMessage,
    res: ServerResponse,
    id: string
  ): Promise<void> {
    if (id !== 'crabot-agent') {
      sendJson(res, 410, { code: 'ADMIN_HOTPLUG_NOT_ALLOWED', error: 'Legacy Agent configuration is read-only' })
      return
    }
    try {
      const body = await this.readJsonBody<Omit<UpdateAgentConfigParams, 'instance_id'>>(req)
      const config = await this.agentManager.updateConfig({ ...body, instance_id: id })
      this.publishAdminEvent('admin.agent_instance_config_updated', {
        instance_id: id,
        config,
      })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ config }))
    } catch (error) {
      if (error instanceof Error) {
        res.writeHead(error.message.includes('not found') ? 404 : 400)
        res.end(JSON.stringify({ error: error.message }))
        return
      }
      throw error
    }
  }

  // ============================================================================
  // Legacy Agent archive REST API（protocol-admin §3.18）
  // ============================================================================

  private async handleListLegacyArchivesApi(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    const items = await this.legacyArchiveStore.listSummaries()
    sendJson(res, 200, { items })
  }

  private async handleGetLegacyArchiveApi(_req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
    try {
      const record = await this.legacyArchiveStore.getDetail(id)
      sendJson(res, 200, { record })
    } catch (error) {
      this.sendLegacyArchiveError(res, error)
    }
  }

  private async handleExportLegacyArchiveApi(_req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
    try {
      const record = await this.legacyArchiveStore.exportRecord(id)
      sendJson(res, 200, { record })
    } catch (error) {
      this.sendLegacyArchiveError(res, error)
    }
  }

  private async handleDeleteLegacyArchiveApi(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
    try {
      const body = await this.readJsonBody<{ confirmation?: string; delete_package?: boolean; delete_config?: boolean }>(req)
      const result = await this.legacyArchiveStore.deleteArchive(id, {
        confirmation: body.confirmation,
        delete_package: body.delete_package === true,
        delete_config: body.delete_config === true,
      }, {
        isModuleActive: async (moduleId) => {
          try {
            const modules = await this.rpcClient.callModuleManager<Record<string, never>, { modules: Array<{ module_id: string; status: string }> }>('list_modules', {}, this.config.moduleId)
            return modules.modules.some((m) => m.module_id === moduleId && m.status === 'running')
          } catch {
            return true // MM 不可达时保守视为 active，拒绝删除
          }
        },
      })
      sendJson(res, 200, result)
    } catch (error) {
      this.sendLegacyArchiveError(res, error)
    }
  }

  private sendLegacyArchiveError(res: ServerResponse, error: unknown): void {
    if (error instanceof LegacyAgentArchiveError) {
      sendJson(res, error.httpStatus, { code: error.code, error: error.message })
      return
    }
    throw error
  }

  // ============================================================================
  // Channel Implementation REST API
  // ============================================================================

  private async handleListChannelImplementationsApi(
    _req: IncomingMessage,
    res: ServerResponse,
    url: URL
  ): Promise<void> {
    const type = url.searchParams.get('type') as 'builtin' | 'installed' | null
    const platform = url.searchParams.get('platform')
    const page = parseInt(url.searchParams.get('page') ?? '1', 10)
    const pageSize = parseInt(url.searchParams.get('page_size') ?? '20', 10)

    const result = this.channelManager.listImplementations({
      ...(type ? { type } : {}),
      ...(platform ? { platform } : {}),
      page,
      page_size: pageSize,
    })

    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(result))
  }

  private async handleGetChannelImplementationApi(
    _req: IncomingMessage,
    res: ServerResponse,
    id: string
  ): Promise<void> {
    let impl
    try { impl = this.channelManager.requireInstalled(id) }
    catch (error) {
      const missing = (error as { code?: string }).code === 'CHANNEL_NOT_INSTALLED'
      sendJson(res, missing ? 409 : 404, { code: missing ? 'CHANNEL_NOT_INSTALLED' : 'NOT_FOUND', error: missing ? '请先在模块页安装此 Channel 插件' : '未知 Channel 插件' })
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ implementation: impl }))
  }

  // ============================================================================
  // Channel Instance REST API
  // ============================================================================

  private async handleListChannelInstancesApi(
    _req: IncomingMessage,
    res: ServerResponse,
    url: URL
  ): Promise<void> {
    const platform = url.searchParams.get('platform')
    const page = parseInt(url.searchParams.get('page') ?? '1', 10)
    const pageSize = parseInt(url.searchParams.get('page_size') ?? '20', 10)

    const result = this.channelManager.listInstances({
      ...(platform ? { platform } : {}),
      page,
      page_size: pageSize,
    })

    // 查询 MM 获取实时模块状态
    const statusMap = await this.queryModuleStatuses()

    // 附加 runtime_status 到每个实例
    const enrichedItems = result.items.map(item => {
      const error = this.channelManager.getStartupError(item.id)
      return { ...item, runtime_status: statusMap.get(item.id) ?? (error ? 'failed' : 'unknown'),
        ...(error ? { runtime_error: error } : {}) }
    })

    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ...result, items: enrichedItems }))
  }

  private async handleCreateChannelInstanceApi(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const body = await this.readJsonBody<CreateChannelInstanceParams>(req)
      const instance = await this.channelManager.createInstance(body)
      this.publishAdminEvent('admin.channel_instance_created', { instance })
      res.writeHead(201, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ instance }))
    } catch (error) {
      if (error instanceof Error) {
        const code = (error as { code?: string }).code
        res.writeHead(code === 'CHANNEL_NOT_INSTALLED' ? 409 : code === 'NOT_FOUND' ? 404 : 400)
        res.end(JSON.stringify({ error: error.message, ...(code ? { code } : {}) }))
        return
      }
      throw error
    }
  }

  private async handleGetChannelInstanceApi(
    _req: IncomingMessage,
    res: ServerResponse,
    id: string
  ): Promise<void> {
    const instance = this.channelManager.getInstance(id)
    if (!instance) {
      res.writeHead(404)
      res.end(JSON.stringify({ error: 'Instance not found' }))
      return
    }

    // 附加 runtime_status
    const statusMap = await this.queryModuleStatuses()
    const enriched = {
      ...instance,
      runtime_status: statusMap.get(id) ?? 'unknown',
    }

    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ instance: enriched }))
  }

  private async handleUpdateChannelInstanceApi(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
    try {
      const body = await this.readJsonBody<Partial<UpdateChannelInstanceParams>>(req)
      const instance = await this.channelManager.updateInstance({
        instance_id: id,
        ...body,
      })
      this.publishAdminEvent('admin.channel_instance_updated', { instance })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ instance }))
    } catch (error) {
      if (error instanceof Error) {
        res.writeHead(error.message.includes('not found') ? 404 : 400)
        res.end(JSON.stringify({ error: error.message }))
        return
      }
      throw error
    }
  }

  private async handleDeleteChannelInstanceApi(
    _req: IncomingMessage,
    res: ServerResponse,
    id: string
  ): Promise<void> {
    try {
      await this.handleDeleteChannelInstance({ instance_id: id })
      res.writeHead(204)
      res.end()
    } catch (error) {
      if (error instanceof Error) {
        res.writeHead(error.message.includes('not found') ? 404 : 400)
        res.end(JSON.stringify({ error: error.message }))
        return
      }
      throw error
    }
  }

  private async handleGetChannelLocalConfigApi(res: ServerResponse, id: string): Promise<void> {
    const instance = this.channelManager.getInstance(id)
    if (!instance) {
      res.writeHead(404)
      res.end(JSON.stringify({ error: 'Instance not found' }))
      return
    }
    const config = await this.channelManager.loadLocalConfig(id)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ config: config ?? {} }))
  }

  private async handlePutChannelLocalConfigApi(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
    const instance = this.channelManager.getInstance(id)
    if (!instance) {
      res.writeHead(404)
      res.end(JSON.stringify({ error: 'Instance not found' }))
      return
    }
    try {
      const body = await this.readJsonBody<{ config: Record<string, string> }>(req)
      await this.channelManager.saveLocalConfig(id, body.config)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ config: body.config }))
    } catch (error) {
      res.writeHead(400)
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : 'Invalid request' }))
    }
  }

  // ============================================================================
  // Channel Config REST API
  // ============================================================================

  private async handleGetChannelInstanceConfigApi(
    _req: IncomingMessage,
    res: ServerResponse,
    id: string
  ): Promise<void> {
    try {
      const result = await this.channelManager.getConfig(id)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(result))
    } catch (error) {
      if (error instanceof Error) {
        res.writeHead(error.message.includes('not found') ? 404 : 400)
        res.end(JSON.stringify({ error: error.message }))
        return
      }
      throw error
    }
  }

  private async handleUpdateChannelInstanceConfigApi(
    req: IncomingMessage,
    res: ServerResponse,
    id: string
  ): Promise<void> {
    try {
      const body = await this.readJsonBody<{ config: Partial<ChannelConfig> }>(req)
      const result = await this.channelManager.updateConfig({
        instance_id: id,
        config: body.config,
      })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(result))
    } catch (error) {
      if (error instanceof Error) {
        res.writeHead(error.message.includes('not found') ? 404 : 400)
        res.end(JSON.stringify({ error: error.message }))
        return
      }
      throw error
    }
  }

  // ============================================================================
  // 模块安装 RPC 方法
  // ============================================================================

  // ============================================================================
  // 模块安装 REST API
  // ============================================================================


  // ============================================================================
  // 模块配置管理
  // ============================================================================

  private async handleGetModuleConfig(params: {
    module_id: string
  }): Promise<{ config: Record<string, string> }> {
    // 权威守卫：module_id 会拼进配置文件路径。除 config 路由外，start/restart 也经
    // handleStartModuleAdmin 走到这里，故守卫必须落在文件 sink 而非仅路由层。
    // 解码后的穿越 id（如 ../../x）当作不存在处理，返回空配置。
    if (!isPathSafeSegment(params.module_id)) {
      return { config: {} }
    }
    const filePath = path.join(this.moduleConfigsDir, `${params.module_id}.json`)
    try {
      const content = await fs.readFile(filePath, 'utf-8')
      const data = JSON.parse(content) as {
        module_id: string
        config: Record<string, string>
        updated_at: string
      }
      return { config: data.config }
    } catch {
      return { config: {} }  // 不存在则返回空配置
    }
  }

  private async handleSetModuleConfig(params: {
    module_id: string
    config: Record<string, string>
  }): Promise<{ updated: true }> {
    // 权威守卫：写 sink 必须硬拒穿越 id，防止 ../ 逃逸出 module-configs 目录写任意文件
    if (!isPathSafeSegment(params.module_id)) {
      throw Object.assign(new Error('Invalid module id'), { code: 'INVALID_MODULE_ID' })
    }
    await fs.mkdir(this.moduleConfigsDir, { recursive: true })
    const filePath = path.join(this.moduleConfigsDir, `${params.module_id}.json`)
    const data = {
      module_id: params.module_id,
      config: params.config,
      updated_at: generateTimestamp(),
    }
    await fs.writeFile(filePath, JSON.stringify(data, null, 2))
    // 同步内存缓存
    this.moduleEnvConfigCache.set(params.module_id, params.config)
    return { updated: true }
  }

  // ============================================================================
  // 模块生命周期控制
  // ============================================================================

  /**
   * 将全局模型配置构建为 env 变量（作为模块启动时的默认值）
   * 模块自身的显式配置可覆盖这些默认值
   */
  private async buildGlobalModelEnv(): Promise<Record<string, string>> {
    const env: Record<string, string> = {}
    const globalConfig = this.modelProviderManager.getGlobalConfig()

    try {
      if (globalConfig.default_llm_provider_id && globalConfig.default_llm_model_id) {
        const info = await this.modelProviderManager.buildConnectionInfo(
          globalConfig.default_llm_provider_id,
          globalConfig.default_llm_model_id
        ) as LLMConnectionInfo
        env.CRABOT_LLM_BASE_URL = info.endpoint
        env.CRABOT_LLM_MODEL = info.model_id
        env.CRABOT_LLM_API_KEY = info.apikey
        env.CRABOT_LLM_FORMAT = info.format
        // OAuth provider（openai-responses + ChatGPT Codex 后端）需要 ChatGPT-Account-Id header
        if (info.account_id) {
          env.CRABOT_LLM_ACCOUNT_ID = info.account_id
        }
      }
    } catch {
      console.warn('[Admin] buildGlobalModelEnv: failed to resolve global LLM config')
    }

    return env
  }

  /**
   * 构建 Memory 模块的 RPC 配置参数（仅 LLM；v3 起 embedding 子系统已移除）
   * 供 get_memory_config（模块启动 pull）和 syncGlobalConfigToMemoryModules（push）共用
   */
  private async buildMemoryRpcConfig(): Promise<{ llm?: Record<string, string> }> {
    const newEnv = await this.buildGlobalModelEnv()
    const rpcParams: { llm?: Record<string, string> } = {}
    if (newEnv.CRABOT_LLM_MODEL) {
      rpcParams.llm = {
        api_key: newEnv.CRABOT_LLM_API_KEY ?? '',
        base_url: newEnv.CRABOT_LLM_BASE_URL ?? '',
        model: newEnv.CRABOT_LLM_MODEL,
        format: newEnv.CRABOT_LLM_FORMAT ?? 'openai',
        ...(newEnv.CRABOT_LLM_ACCOUNT_ID ? { account_id: newEnv.CRABOT_LLM_ACCOUNT_ID } : {}),
      }
    }
    return rpcParams
  }

  /**
   * Memory 模块启动时调用此 RPC 拉取初始配置（pull 初始化）
   * 统一配置模式：模块启动 pull + 运行时 Admin push
   */
  private async handleGetMemoryConfig(_params: { instance_id: string }): Promise<{
    config: { llm?: Record<string, string> }
  }> {
    return { config: await this.buildMemoryRpcConfig() }
  }

  /**
   * 全局配置保存后，推送新配置到所有 Memory 模块（push 热更新）
   * 同时更新 module-configs 文件和内存缓存
   */
  private async syncGlobalConfigToMemoryModules(): Promise<void> {
    const newEnv = await this.buildGlobalModelEnv()
    if (Object.keys(newEnv).length === 0) return

    // 1. 更新 memory-default.json（只更新已有 key 或新增模型相关 key）
    const moduleId = 'memory-default'
    const filePath = path.join(this.moduleConfigsDir, `${moduleId}.json`)
    let existingConfig: Record<string, string> = {}
    try {
      const content = await fs.readFile(filePath, 'utf-8')
      const data = JSON.parse(content) as { config: Record<string, string> }
      existingConfig = data.config ?? {}
    } catch {
      // 文件不存在，用空配置
    }

    const mergedConfig = { ...existingConfig }
    for (const [key, value] of Object.entries(newEnv)) {
      // 只更新模型相关的 env key
      if (key.startsWith('CRABOT_LLM_') || key.startsWith('CRABOT_EMBEDDING_')) {
        mergedConfig[key] = value
      }
    }

    await fs.mkdir(this.moduleConfigsDir, { recursive: true })
    await fs.writeFile(filePath, JSON.stringify({
      module_id: moduleId,
      config: mergedConfig,
      updated_at: generateTimestamp(),
    }, null, 2))
    this.moduleEnvConfigCache.set(moduleId, mergedConfig)

    // 2. 推送到所有运行中的 Memory 模块
    const rpcParams = await this.buildMemoryRpcConfig()

    if (Object.keys(rpcParams).length === 0) return

    try {
      await this.resolveMemoryModules()
      for (const mem of this.memoryModules) {
        try {
          const result = await this.rpcClient.call<typeof rpcParams, { updated: string[] }>(
            mem.port, 'update_config', rpcParams, this.config.moduleId
          )
          console.log(`[Admin] Memory ${mem.module_id} config updated:`, result.updated)
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e)
          console.warn(`[Admin] Failed to push config to Memory ${mem.module_id}:`, msg)
        }
      }
    } catch {
      // Memory 模块未运行，跳过 RPC 推送
    }
  }

  /**
   * Debounced nonsecret config invalidation trigger; retained only for import/finalize callers.
   */
  private pushDebounceTimer?: NodeJS.Timeout
  private pushDebouncedReasons?: string[]
  private triggerPushAfter(reason: string): void {
    // 防御 Object.create 跳过 ctor 的场景（测试 fixture 常用）
    this.pushDebouncedReasons ??= []
    this.pushDebouncedReasons.push(reason)
    if (this.pushDebounceTimer) clearTimeout(this.pushDebounceTimer)
    this.pushDebounceTimer = setTimeout(() => {
      const reasons = Array.from(new Set(this.pushDebouncedReasons ?? []))
      this.pushDebouncedReasons = []
      this.pushDebounceTimer = undefined
      const reasonLabel = reasons.length === 1 ? reasons[0] : `${reasons.length} triggers: ${reasons.join(', ')}`
      this.publishAgentConfigInvalidation().catch((err: Error) => {
        console.warn(`[Admin] config invalidation after ${reasonLabel} failed:`, err.message)
      })
    }, 200)
    this.pushDebounceTimer.unref?.()
  }

  private async buildSubAgentConfigsForPush(
    agentInstanceConfig: AgentInstanceConfig,
    resolvedModelConfig: Record<string, LLMConnectionInfo>,
  ): Promise<SubAgentConfig[]> {
    const enabled = this.subAgentManager.listEnabled()
    const result: SubAgentConfig[] = []

    for (const entry of enabled) {
      let model: LLMConnectionInfo
      try {
        const spec = resolveSubAgentModel(entry)
        if (spec.mode === 'specific') {
          model = await this.modelProviderManager.buildConnectionInfo(
            spec.provider_id, spec.model_id
          )
        } else {
          // 直接复用 handleGetAgentConfig 已解析的 model_config——
          // 它已应用了 ModelRoleDefinition.fallback='global_default'：
          // 实例未配 + 有全局默认 LLM 时，resolvedModelConfig[role] 即全局默认。
          const resolved = resolvedModelConfig[spec.role]
          if (!resolved) {
            console.warn(
              `[Admin] SubAgent "${entry.name}" model_role=${spec.role} ` +
              `在实例 ${agentInstanceConfig.instance_id} 未配置且无全局默认 LLM 可回退，跳过`
            )
            continue
          }
          model = resolved
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        console.warn(`[Admin] SubAgent "${entry.name}" model 解析失败: ${msg}，跳过`)
        continue
      }

      result.push({
        id: entry.id,
        name: entry.name,
        description: entry.description,
        when_to_use: entry.when_to_use,
        role: entry.role,
        workflow: entry.workflow,
        deliverables: entry.deliverables,
        verification: entry.verification,
        model,
        builtin_capabilities: { ...entry.builtin_capabilities, crab_messaging: false },
        allowed_mcp_server_ids: entry.allowed_mcp_server_ids,
        allowed_skill_ids: entry.allowed_skill_ids,
        max_turns: entry.max_turns,
        hook_preset: entry.hook_preset,
        system_only: entry.system_only,
      })
    }

    if (enabled.length > 0 && result.length === 0) {
      console.error(
        `[Admin] 0/${enabled.length} subagents 推送给 agent — 全部模型解析失败，` +
        `请检查全局 LLM Provider 配置 / 实例 model_config / subagent provider+model 引用`
      )
    }
    return result
  }

  /**
   * 启动末尾的主动配置对账：补推配置给「已在运行」的 agent / memory 模块。
   *
   * onEvent 里的 module_started 推送只能覆盖「admin 订阅之后才启动」的模块。但 admin 只在
   * onStart 重活（loadData / 供应商初始化 / 起 web server）跑完、再 register() 时才订阅事件；
   * 若 admin 单独重启、或启动慢于 agent（system mode 版本检查等会拖慢），agent 的 module_started
   * 会在 admin 订阅前就发完且不重放 → 永久错过 → agent 卡 unconfigured（"未配置 LLM" +
   * bg-entities "Worker handler not initialized"）。
   *
   * 本方法在 register()（订阅已生效）之后调用：订阅覆盖「未来启动」的模块，本快照覆盖「当下已在
   * 运行」的模块，两者无缝衔接、消除竞态。端口经 MM resolve 自解析，无运行模块时安全 no-op。
   */
  async reconcileRunningModuleConfigs(): Promise<void> {
    await this.voiceAdmin.replayPending()
    await this.configMutationCoordinator.drainPendingInvalidation()
    await this.publishAgentConfigInvalidation()
    await this.syncGlobalConfigToMemoryModules().catch((err: Error) => {
      console.warn('[Admin] 启动对账同步 memory 配置失败:', err.message)
    })
  }

  private readCoreAgentSemanticSnapshot(beforeGitRetirement = false): unknown {
    const core = this.agentManager.getSemanticCoreConfig()
    const global = this.modelProviderManager.getGlobalConfig()
    const providers = this.modelProviderManager.listProviders()
      .map((provider) => ({
        id: provider.id,
        type: provider.type,
        format: provider.format,
        endpoint: provider.endpoint,
        status: provider.status,
        auth_type: provider.auth_type ?? null,
        api_key: provider.api_key,
        oauth_credential: provider.oauth_credential ?? null,
        models: provider.models,
      }))
      .sort((left, right) => left.id.localeCompare(right.id))
    return {
      core_agent: core ? {
        model_config: core.model_config,
        // thinking 必须进语义投影：thinking-only 变更也要产生不同 fingerprint，
        // 否则 mutateComputed 判 noop 直接 400（PR #127 review 意见 1）
        thinking: core.thinking ?? {},
        system_prompt: core.system_prompt,
        max_iterations: core.max_iterations,
        tools_readonly: core.tools_readonly,
        timezone: core.timezone ?? null,
        extra: core.extra ?? {},
      } : null,
      global: {
        default_llm_provider_id: global.default_llm_provider_id ?? null,
        default_llm_model_id: global.default_llm_model_id ?? null,
        default_image_provider_id: global.default_image_provider_id ?? null,
        default_image_model_id: global.default_image_model_id ?? null,
        image_slot_user_set: global.image_slot_user_set ?? null,
        public_base_url: global.public_base_url ?? null,
        observability_retention_days: global.observability_retention_days ?? 7,
      },
      providers,
      // Keep new fingerprints distinct even if hiding Git happens to reproduce an old before/after value.
      ...(beforeGitRetirement ? {} : { builtin_git_mcp_retired: true }),
      mcp_servers: this.mcpServerManager.runtimeSemanticEntries(beforeGitRetirement),
      subagents: this.subAgentManager.runtimeSemanticEntries(beforeGitRetirement),
      subagent_storage: this.subAgentManager.semanticMigrationState(),
      skills: this.skillManager.runtimeSemanticEntries(),
      skill_storage: this.skillManager.semanticMigrationState(),
      worker_implementations: this.workerImplementationStore.runtimeSemanticEntries(),
    }
  }

  /**
   * publish 失败会把 outbox 卡在 committed/invalidation_pending；运行期必须有重试入口，
   * 否则一致性读与后续 mutation 都会被永久锁死（只能重启 Admin）。退避重试 drain，
   * 成功后复位退避；MM 短暂不可用（重启窗口/超时）恢复后自愈。
   */
  private scheduleConfigDrainRetry(): void {
    if (this.configDrainRetryTimer) return
    const delay = this.configDrainRetryDelayMs
    this.configDrainRetryDelayMs = Math.min(this.configDrainRetryDelayMs * 2, 30_000)
    this.configDrainRetryTimer = setTimeout(() => {
      this.configDrainRetryTimer = undefined
      this.configMutationCoordinator.drainPendingInvalidation()
        .then(() => { this.configDrainRetryDelayMs = 1_000 })
        .catch((error) => {
          console.warn('[Admin] config invalidation drain retry failed:', error instanceof Error ? error.message : String(error))
          this.scheduleConfigDrainRetry()
        })
    }, delay)
    this.configDrainRetryTimer.unref?.()
  }

  private async publishCurrentAgentConfigInvalidation(): Promise<void> {
    const revision = (await this.configMutationCoordinator.current()).revision
    await this.publishAdminEventDurable('admin.agent_config_invalidated', {
      config_revision: revision,
      domains: ['models', 'image', 'mcp', 'skills', 'subagents', 'behavior'],
    })
  }

  private async publishAgentConfigInvalidation(): Promise<boolean> {
    if (!this.cutoverActivated) return false
    await this.publishCurrentAgentConfigInvalidation()
    return true
  }

  /**
   * 推送代理配置到所有运行中的模块
   */
  private async pushProxyConfigToAllModules(proxyConfig?: ProxyConfig): Promise<void> {
    const config = proxyConfig ?? this.modelProviderManager.getProxyConfig()
    const params = { proxy: config }

    try {
      const result = await this.rpcClient.callModuleManager<
        Record<string, never>,
        { modules: Array<{ module_id: string; module_type: string; port: number; status: string }> }
      >('list_modules', {}, this.config.moduleId)

      const PROXY_SUPPORTED_TYPES = new Set(['agent', 'channel'])
      const pushPromises = result.modules
        .filter(m => m.module_id !== this.config.moduleId && m.status === 'running' && m.port > 0 && PROXY_SUPPORTED_TYPES.has(m.module_type))
        .map(m =>
          this.rpcClient.call(m.port, 'update_proxy_config', params, this.config.moduleId)
            .catch((err: Error) => {
              console.warn(`[Admin] Failed to push proxy config to ${m.module_id}:`, err.message)
            })
        )
      await Promise.allSettled(pushPromises)
    } catch (err) {
      console.warn('[Admin] Failed to resolve modules for proxy push:', err)
    }
  }

  /**
   * 推送代理配置到指定模块（模块启动时的安全网）
   */
  private async pushProxyConfigToModule(moduleId: string): Promise<void> {
    const PROXY_SUPPORTED_TYPES = new Set(['agent', 'channel'])
    try {
      const modules = await this.rpcClient.resolve({ module_id: moduleId }, this.config.moduleId)
      const target = modules[0]
      if (!target || !PROXY_SUPPORTED_TYPES.has(target.module_type) || target.status !== 'running') return

      const config = this.modelProviderManager.getProxyConfig()
      await this.rpcClient.call(target.port, 'update_proxy_config', { proxy: config }, this.config.moduleId)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.warn(`[Admin] Failed to push proxy config to ${moduleId}:`, msg)
    }
  }

  private async queryModuleStatuses(): Promise<Map<string, string>> {
    try {
      const result = await this.rpcClient.call<Record<string, never>, {
        modules: Array<{ module_id: string; status: string }>
      }>(this.rpcClient.moduleManagerTargetPort, 'list_modules', {}, this.config.moduleId, undefined, { timeoutMs: 2000 })
      return new Map(result.modules.map(module => [module.module_id, module.status]))
    } catch {
      // MM 不可用时返回空 map
      return new Map()
    }
  }

  private async waitForModuleStatus(
    moduleId: string,
    condition: (status: string) => boolean,
    timeoutMs: number
  ): Promise<string> {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      const statusMap = await this.queryModuleStatuses()
      const status = statusMap.get(moduleId) ?? 'unknown'
      if (condition(status)) {
        return status
      }
      await new Promise(r => setTimeout(r, 500))
    }
    // 超时，返回当前状态
    const statusMap = await this.queryModuleStatuses()
    return statusMap.get(moduleId) ?? 'unknown'
  }

  private async resolveModuleStartEnv(moduleId: string): Promise<Record<string, string>> {
    // Core Agent runtime secrets are available only via authenticated get_agent_config pull.
    // Never copy provider credentials into an MM lifecycle request or process environment.
    if (moduleId === 'crabot-agent') return {}

    // Channel 模块的配置存在 channel-configs/ 目录，其他模块在 module-configs/。
    const channelInstance = this.channelManager.getInstance(moduleId)
    const config = channelInstance
      ? await this.channelManager.loadLocalConfig(moduleId) ?? {}
      : (await this.handleGetModuleConfig({ module_id: moduleId })).config

    // Admin 是模型配置的唯一真相来源；实时解析结果覆盖模块文件中的旧模型字段。
    return { ...config, ...await this.buildGlobalModelEnv() }
  }

  private async handleStartModuleAdmin(params: {
    module_id: string
  }): Promise<{ status: 'accepted'; tracking_id: string }> {
    const fixed = usesFixedModuleEnvironment(params.module_id)
    if (!fixed) await this.channelManager.ensureInstanceDefinition(params.module_id)
    const mergedConfig = fixed ? undefined : await this.resolveModuleStartEnv(params.module_id)

    return this.rpcClient.callModuleManager('start_module', {
      module_id: params.module_id,
      ...(mergedConfig ? { env: mergedConfig } : {}),
    }, this.config.moduleId)
  }

  private async handleStopModuleAdmin(params: {
    module_id: string
    force?: boolean
  }): Promise<{ status: 'accepted'; tracking_id: string }> {
    return this.rpcClient.callModuleManager('stop_module', {
      module_id: params.module_id,
      force: params.force || false,
    }, this.config.moduleId)
  }

  private async handleRestartModuleAdmin(params: {
    module_id: string
    force?: boolean
  }): Promise<{ status: 'accepted'; tracking_id: string }> {
    const fixed = usesFixedModuleEnvironment(params.module_id)
    if (!fixed) await this.channelManager.ensureInstanceDefinition(params.module_id)
    const env = fixed ? undefined : await this.resolveModuleStartEnv(params.module_id)
    return this.rpcClient.callModuleManager('restart_module', {
      module_id: params.module_id,
      force: params.force,
      ...(env ? { env } : {}),
    }, this.config.moduleId)
  }

  // ============================================================================
  // PermissionTemplate RPC 方法
  // ============================================================================

  private async handleListPermissionTemplates(params: { system_only?: boolean; page?: number; page_size?: number }): Promise<{ items: PermissionTemplate[]; total: number }> {
    const all = this.permissionTemplateManager.list(params.system_only)
    const page = params.page ?? 1
    const pageSize = params.page_size ?? 50
    const start = (page - 1) * pageSize
    return { items: all.slice(start, start + pageSize), total: all.length }
  }

  private async handleGetPermissionTemplate(params: { template_id: string }): Promise<{ template: PermissionTemplate }> {
    const template = this.permissionTemplateManager.get(params.template_id)
    if (!template) {
      throw Object.assign(new Error('Template not found'), { code: 'NOT_FOUND' })
    }
    return { template }
  }

  private async commitPermissionChange<T>(apply: () => Promise<T>): Promise<T> {
    let result!: T
    await this.configMutationCoordinator.mutateComputed(['permissions'], () => this.readCoreAgentSemanticSnapshot(),
      async () => { result = await apply() }, true, { journalAwareNoop: true })
    return result
  }

  private async handleCreatePermissionTemplate(params: CreatePermissionTemplateParams): Promise<{ template: PermissionTemplate }> {
    return this.commitPermissionChange(() => this.applyCreatePermissionTemplate(params))
  }

  private async applyCreatePermissionTemplate(params: CreatePermissionTemplateParams): Promise<{ template: PermissionTemplate }> {
    return this.mutatePermissionTemplates(manager => ({ template: manager.create(params) }))
  }

  private async handleUpdatePermissionTemplate(params: UpdatePermissionTemplateParams): Promise<{ template: PermissionTemplate }> {
    return this.commitPermissionChange(() => this.applyUpdatePermissionTemplate(params))
  }

  private async applyUpdatePermissionTemplate(params: UpdatePermissionTemplateParams): Promise<{ template: PermissionTemplate }> {
    const { template_id, ...rest } = params
    return this.mutatePermissionTemplates(manager => ({ template: manager.update(template_id, rest) }))
  }

  private async handleDeletePermissionTemplate(params: { template_id: string }): Promise<{ deleted: true }> {
    return this.commitPermissionChange(() => this.applyDeletePermissionTemplate(params))
  }

  private async applyDeletePermissionTemplate(params: { template_id: string }): Promise<{ deleted: true }> {
    return this.mutatePermissionTemplates(manager => {
      manager.delete(params.template_id, templateId => Array.from(this.friends.values()).some(friend => friend.permission_template_id === templateId))
      return { deleted: true as const }
    })
  }

  private async mutatePermissionTemplates<T>(mutate: (manager: PermissionTemplateManager) => T): Promise<T> {
    const next = new PermissionTemplateManager()
    next.loadFromArray(this.permissionTemplateManager.toArray())
    const result = mutate(next)
    await this.persistPermissionStore(this.templatesFilePath, next.toArray(), () => { this.permissionTemplateManager = next })
    return result
  }

  private async persistPermissionStore(file: string, data: unknown, commit: () => void): Promise<void> {
    if (!this.dataLoaded) throw new RpcError('SERVICE_UNAVAILABLE', 'Permission store is not ready')
    while (this.saveDataLock) await this.saveDataLock.catch(() => {})
    const promise = this.atomicWriteFile(file, JSON.stringify(data, null, 2))
    this.saveDataLock = promise
    try { await promise; commit() }
    finally { if (this.saveDataLock === promise) this.saveDataLock = null }
  }

  private normalizeFriendPermissionConfig(friend: Friend, config: FriendPermissionConfig): FriendPermissionConfig {
    // 兜底：旧持久化数据可能缺失 cli_access，或仅含部分 domain。
    // 缺失时按 'none' 默认补齐，避免后续 resolution 抛错。
    const incomingCli = config.cli_access as Partial<CliAccessConfig> | undefined
    const cliAccess: CliAccessConfig =
      incomingCli && CLI_DOMAINS.every((d) => d in incomingCli)
        ? { ...(incomingCli as CliAccessConfig) }
        : { ...createCliAccessConfig('none'), ...(incomingCli ?? {}) }

    if (friend.permission === 'master') {
      return {
        tool_access: { ...config.tool_access },
        cli_access: cliAccess,
        storage: config.storage ? { ...config.storage } : null,
        memory_scopes: [...config.memory_scopes],
        updated_at: config.updated_at,
      }
    }

    return {
      tool_access: { ...config.tool_access, desktop: false },
      cli_access: cliAccess,
      storage: config.storage ? { ...config.storage } : null,
      memory_scopes: [...config.memory_scopes],
      updated_at: config.updated_at,
    }
  }

  private resolveFriendTemplateId(friend: Friend): string | null {
    if (friend.permission === 'master') {
      return 'master_private'
    }
    return friend.permission_template_id ?? 'standard'
  }

  private buildResolvedFriendPermissions(friend: Friend): ResolvedPermissions | null {
    if (friend.permission === 'master') {
      return this.permissionTemplateManager.resolvePermissions('master_private', null)
    }

    const explicitConfig = this.friendPermissionConfigs.get(friend.id) ?? null
    if (explicitConfig) {
      const normalizedConfig = this.normalizeFriendPermissionConfig(friend, explicitConfig)
      return {
        tool_access: { ...normalizedConfig.tool_access },
        cli_access: { ...normalizedConfig.cli_access },
        storage: normalizedConfig.storage ? { ...normalizedConfig.storage } : null,
        memory_scopes: [...normalizedConfig.memory_scopes],
      }
    }

    const templateId = this.resolveFriendTemplateId(friend)
    if (!templateId) {
      return null
    }
    try {
      const resolved = this.permissionTemplateManager.resolvePermissions(templateId, null)
      const storage = this.friendStorageOverrides.get(friend.id)
      return storage ? { ...resolved, storage: { ...storage } } : resolved
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'NOT_FOUND') {
        return null
      }
      throw error
    }
  }

  private async requireRequestSourceCaller(context?: RpcHandlerContext): Promise<void> {
    const bearer = context?.authorizationBearer
    if (!bearer) throw new RpcError('UNAUTHORIZED', 'Missing runtime credential')
    try {
      await this.rpcClient.callModuleManagerSensitive('verify_core_agent_runtime', { expected_module_id: 'crabot-agent' }, this.config.moduleId, { authorizationBearer: bearer })
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
      if (code === 'UNAUTHORIZED' || code === 'FORBIDDEN') throw new RpcError(code, 'Invalid core Agent credential')
      throw new RpcError('SERVICE_UNAVAILABLE', 'Request source verifier unavailable', { retryable: true })
    }
    if (!this.dataLoaded) throw new RpcError('SERVICE_UNAVAILABLE', '好友权限数据尚未加载')
  }

  private validateRequestSource(value: unknown): ConversationRequestSource {
    const keys = ['source_id', 'channel_id', 'session_id', 'session_type', 'platform_message_id', 'platform_user_id', 'sender_friend_id']
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length || keys.some(key => !Object.prototype.hasOwnProperty.call(value, key))) throw new RpcError('INVALID_PARAMS', '请求来源不完整或包含未知字段')
    const source = value as ConversationRequestSource
    if (typeof source.source_id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(source.source_id)
      || source.session_type !== 'group' || [source.channel_id, source.session_id, source.platform_message_id, source.platform_user_id].some(item => typeof item !== 'string' || !item.trim())
      || source.sender_friend_id !== null && (typeof source.sender_friend_id !== 'string' || !source.sender_friend_id.trim())) throw new RpcError('INVALID_PARAMS', '请求来源不完整或包含未知字段')
    return source
  }

  /** Identity/role/config are read in one synchronous snapshot, without a private-scene resolver. */
  private requestFriendSource(source: ConversationRequestSource): RequestPermissionSource | null {
    if (source.sender_friend_id === null) return null
    const friend = this.resolveFriendByChannelIdentity(source.channel_id, source.platform_user_id)
    if (!friend || friend.id !== source.sender_friend_id || !friend.channel_identities.some(identity => identity.channel_id === source.channel_id && identity.platform_user_id === source.platform_user_id)) throw new RpcError('FORBIDDEN', '原发起人的渠道好友绑定已失效或变化')
    const resolved = this.buildResolvedFriendPermissions(friend)
    if (!resolved) throw new RpcError('SERVICE_UNAVAILABLE', '原发起人的完整权限不可用')
    return { kind: 'friend', subject_id: friend.id, is_master: friend.permission === 'master', resolved }
  }

  /** Creation captures both complete sources; no personal authority enters the shared Manager. */
  private async handleResolveRequestPermissionSources(params: ResolveRequestPermissionSourcesParams, context?: RpcHandlerContext): Promise<ResolveRequestPermissionSourcesResult> {
    await this.requireRequestSourceCaller(context)
    if (!params || typeof params !== 'object' || Array.isArray(params) || Object.keys(params).length !== 1 || !Object.prototype.hasOwnProperty.call(params, 'source')) throw new RpcError('INVALID_PARAMS', 'Invalid request source parameters')
    const source = this.validateRequestSource(params.source)
    const group = await this.resolvePrincipalPermissions({ channel_id: source.channel_id, session_id: source.session_id, session_type: 'group' })
    return structuredClone({ group: { kind: 'group', subject_id: `${source.channel_id}::${source.session_id}`, is_master: false, resolved: group.resolved }, friend: this.requestFriendSource(source) })
  }

  /** Operation-time checks need only the selected complete source. */
  private async handleResolveRequestPermissionSource(params: ResolveRequestPermissionSourceParams, context?: RpcHandlerContext): Promise<ResolveRequestPermissionSourceResult> {
    await this.requireRequestSourceCaller(context)
    if (!params || typeof params !== 'object' || Array.isArray(params) || Object.keys(params).length !== 2 || !Object.prototype.hasOwnProperty.call(params, 'source') || !Object.prototype.hasOwnProperty.call(params, 'kind') || !['group', 'friend'].includes(params.kind)) throw new RpcError('INVALID_PARAMS', 'Invalid single request source parameters')
    const source = this.validateRequestSource(params.source)
    if (params.kind === 'friend') return structuredClone({ source: this.requestFriendSource(source) })
    const result = await this.resolvePrincipalPermissions({ channel_id: source.channel_id, session_id: source.session_id, session_type: 'group' })
    return { source: { kind: 'group', subject_id: `${source.channel_id}::${source.session_id}`, is_master: false, resolved: result.resolved } }
  }

  /**
   * 解析"消息发起人"的 effective permissions
   *
   * 设计意图：让 hook 层用统一一份 ResolvedPermissions 判断 cli_access / tool_access。
   *
   * 语义（protocol-admin §3.2.7，2026-08-30 群聊权限群级统一）：
   * - 群聊：与发言人无关——只按 GroupSessionPermissionConfig（缺省 group_default）解析
   * - 私聊 master friend 短路：直接返回 master_private 模板的解析结果
   * - 私聊非 master：Friend 当前权限；legacy session 配置不再参与授权
   * - 都缺：fallback 到 minimal 模板
   */
  private async resolvePrincipalPermissions(
    params: ResolvePrincipalPermissionsParams,
  ): Promise<ResolvePrincipalPermissionsResult> {
    // 权限配置全在 admin 本地（sessionConfigs / friends / 权限模板），session 存活验证
    // 对解析结果零贡献；channel 故障会沿此路径把权限系统整体打挂（2026-11-17~18 事故：
    // wechat channel 异常 → resolveChannelSession 抛 Channel module not found → 全实例
    // 权限解析失败）。带 channel_id 的请求直接信任入参做本地解析；无 channel_id 的
    // legacy 请求保留 resolvePermissionSessionTarget 遍历找归属（向后兼容旧 agent）。
    const target = params.channel_id
      ? { channel_id: params.channel_id, session_id: params.session_id }
      : await this.resolvePermissionTarget(params)
    const sources: ResolvePrincipalPermissionsResult['sources'] = {}

    // 群聊：群级统一，与发言人无关（2026-08-30 决策，protocol-admin §3.2.7 语义 1）——
    // 忽略 sender_friend_id，不做 friend 侧解析、不做 master 短路，只按该群的
    // GroupSessionPermissionConfig（缺省 group_default 基底）解析。模板缺失 → minimal 兜底。
    if (params.session_type === 'group') {
      const sessionConfig = this.sessionConfigs.get(groupSessionConfigKey(target.channel_id, target.session_id)) ?? null
      const sessionTemplateId = sessionConfig?.template_id ?? 'group_default'
      try {
        return {
          resolved: this.permissionTemplateManager.resolveGroupPermissions(sessionTemplateId, sessionConfig),
          sources: { session_template_id: sessionTemplateId },
        }
      } catch (err) {
        console.warn(`[Admin] resolvePrincipalPermissions: session template '${sessionTemplateId}' missing for session ${params.session_id}:`, err)
        return {
          resolved: this.permissionTemplateManager.resolvePermissions('minimal', null),
          sources: { fallback: 'minimal' },
        }
      }
    }

    // 1. friend 侧（私聊）
    let friendResolved: ResolvedPermissions | null = null
    if (params.sender_friend_id) {
      // 'master' 是 admin chat 的合成身份（chat-manager 固定 friend_id='master'，
      // admin web 经 JWT 认证，对话者必然是 master 本人）：映射到真实 master friend；
      // 无 master friend 记录时直接按 master_private 模板解析。
      // 修复前 friends.get('master') 查不到 → 落 minimal → worker 工具全被滤光。
      const isAdminMaster = params.sender_friend_id === 'master' && target.channel_id === 'admin-web'
      const friend = this.friends.get(params.sender_friend_id)
        ?? (isAdminMaster ? this.findMasterFriend() : undefined)
      if (friend) {
        friendResolved = this.buildResolvedFriendPermissions(friend)
        sources.friend_template_id = friend.permission === 'master'
          ? 'master_private'
          : (friend.permission_template_id ?? 'standard')

        // master 短路：直接返回，跳过 session 合并
        if (friend.permission === 'master' && friendResolved) {
          return { resolved: friendResolved, sources }
        }
      } else if (isAdminMaster) {
        sources.friend_template_id = 'master_private'
        return {
          resolved: this.permissionTemplateManager.resolvePermissions('master_private', null),
          sources,
        }
      }
    }

    if (!friendResolved) {
      sources.fallback = 'minimal'
      return {
        resolved: this.permissionTemplateManager.resolvePermissions('minimal', null),
        sources,
      }
    }

    return { resolved: friendResolved, sources }
  }

  private async handleGetFriendPermission(friendId: FriendId): Promise<GetFriendPermissionResult> {
    const friend = this.friends.get(friendId)
    if (!friend) {
      throw new Error('Friend not found')
    }

    const config = this.friendPermissionConfigs.get(friendId)
      ? this.normalizeFriendPermissionConfig(friend, this.friendPermissionConfigs.get(friendId)!)
      : null
    const resolved = this.buildResolvedFriendPermissions(friend)
    const storage = friend.permission === 'master' ? undefined : this.friendStorageOverrides.get(friendId)
    return { config, resolved, ...(storage ? { storage_override: { ...storage } } : {}) }
  }

  private async handleUpdateFriendPermission(
    friendId: FriendId,
    config: UpdateFriendPermissionBody['config'],
  ): Promise<{ config: FriendPermissionConfig | null }> {
    return this.commitPermissionChange(() => this.applyUpdateFriendPermission(friendId, config))
  }

  private async applyUpdateFriendPermission(
    friendId: FriendId,
    config: UpdateFriendPermissionBody['config'],
  ): Promise<{ config: FriendPermissionConfig | null }> {
    const friend = this.friends.get(friendId)
    if (!friend) {
      throw new Error('Friend not found')
    }
    if (friend.permission === 'master') {
      throw new Error('Cannot update master friend permissions')
    }

    const nextConfigs = new Map(this.friendPermissionConfigs)
    const nextStorage = new Map(this.friendStorageOverrides)
    const persist = () => this.persistPermissionStore(this.friendPermissionConfigsFilePath,
      serializeFriendPermissionRecords(nextConfigs, nextStorage), () => {
        if (nextConfigs.has(friendId)) this.friendPermissionConfigs.set(friendId, nextConfigs.get(friendId)!)
        else this.friendPermissionConfigs.delete(friendId)
        this.friendStorageOverrides.delete(friendId)
      })
    if (config === null) {
      nextConfigs.delete(friendId)
      nextStorage.delete(friendId)
      await persist()
      return { config: null }
    }
    try { parseFriendPermissionRecords([{ friend_id: friendId, config: { ...config, updated_at: generateTimestamp() } }]) }
    catch { throw new RpcError('INVALID_PARAMS', '目录或权限配置无效，请检查后重试') }

    // body.config 类型层 require cli_access（来自 Omit<FriendPermissionConfig, 'updated_at'>），
    // 但旧 client 可能未升级；在此做运行时兜底，避免破坏 forward-compat。
    const incomingCli = (config as { cli_access?: CliAccessConfig }).cli_access
    const nextConfig = this.normalizeFriendPermissionConfig(friend, {
      tool_access: { ...normalizeToolAccessUpdate(config.tool_access, this.buildResolvedFriendPermissions(friend)?.tool_access), desktop: false },
      cli_access: incomingCli ? { ...incomingCli } : createCliAccessConfig('none'),
      storage: config.storage ? { ...config.storage } : null,
      memory_scopes: [...config.memory_scopes],
      updated_at: generateTimestamp(),
    })

    nextConfigs.set(friendId, nextConfig)
    nextStorage.delete(friendId)
    await persist()
    return { config: nextConfig }
  }

  // ============================================================================
  // Session 配置 RPC 方法
  // ============================================================================

  private resolvePermissionTarget(params: { channel_id?: string; session_id: string; session_type: 'private' | 'group' }): Promise<GetGroupSessionConfigParams> {
    return resolvePermissionSessionTarget(params, {
      channelIds: () => this.channelManager.listInstances({ page: 1, page_size: Number.MAX_SAFE_INTEGER }).items.map(channel => channel.id),
      getSession: (channelId, sessionId) => this.resolveChannelSession(channelId, sessionId),
    })
  }

  private async handleGetGroupSessionConfig(params: GetGroupSessionConfigParams): Promise<GetGroupSessionConfigResult> {
    const target = await this.resolveGroupPermissionTarget(params)
    const config = this.sessionConfigs.get(groupSessionConfigKey(target.channel_id, target.session_id)) ?? null
    return { config }
  }

  private async handleUpdateGroupSessionConfig(params: UpdateGroupSessionConfigParams): Promise<UpdateGroupSessionConfigResult> {
    return this.commitPermissionChange(() => this.applyUpdateGroupSessionConfig(params))
  }

  private async applyUpdateGroupSessionConfig(params: UpdateGroupSessionConfigParams): Promise<UpdateGroupSessionConfigResult> {
    const target = await this.resolveGroupPermissionTarget(params)
    const previous = this.sessionConfigs.get(groupSessionConfigKey(target.channel_id, target.session_id))
    const parsed = parseGroupSessionConfig(params.config)
    const config = { ...parsed, tool_access: normalizeToolAccessUpdate(parsed.tool_access ?? {}, previous?.tool_access, true) }
    if (!this.permissionTemplateManager.get(config.template_id ?? 'group_default')) throw new RpcError('INVALID_PARAMS', 'Permission template not found')
    await this.persistGroupSessionConfig(target, config)
    this.publishAdminEvent('admin.session_config_updated', { ...target, config })
    return { config }
  }

  private async handleDeleteGroupSessionConfig(params: DeleteGroupSessionConfigParams): Promise<DeleteGroupSessionConfigResult> {
    return this.commitPermissionChange(() => this.applyDeleteGroupSessionConfig(params))
  }

  private async applyDeleteGroupSessionConfig(params: DeleteGroupSessionConfigParams): Promise<DeleteGroupSessionConfigResult> {
    const target = await this.resolveGroupPermissionTarget(params)
    await this.persistGroupSessionConfig(target, null)
    this.publishAdminEvent('admin.session_config_updated', { ...target, config: null })
    return { deleted: true }
  }

  private async persistGroupSessionConfig(target: GetGroupSessionConfigParams, config: GroupSessionPermissionConfig | null): Promise<void> {
    if (!this.dataLoaded) throw new RpcError('SERVICE_UNAVAILABLE', 'Permission store is not ready')
    // Share the store lock with saveData; never expose a grant before its durable write succeeds.
    while (this.saveDataLock) await this.saveDataLock.catch(() => {})
    const key = groupSessionConfigKey(target.channel_id, target.session_id)
    const next = new Map(this.sessionConfigs)
    if (config) next.set(key, config)
    else next.delete(key)
    const promise = this.atomicWriteFile(this.sessionConfigsFilePath, JSON.stringify(serializeGroupSessionConfigs(next), null, 2))
      .then(() => { this.sessionConfigs = next })
    this.saveDataLock = promise
    try {
      await promise
    } finally {
      if (this.saveDataLock === promise) this.saveDataLock = null
    }
  }

  private async handleGetSessionConfig(params: { session_id: string }): Promise<GetGroupSessionConfigResult> {
    const target = await this.resolvePermissionTarget({ session_id: params.session_id, session_type: 'group' })
    return this.handleGetGroupSessionConfig(target)
  }

  private async handleUpdateSessionConfig(params: { session_id: string; config: GroupSessionPermissionConfig }): Promise<UpdateGroupSessionConfigResult> {
    const target = await this.resolvePermissionTarget({ session_id: params.session_id, session_type: 'group' })
    return this.handleUpdateGroupSessionConfig({ ...target, config: params.config })
  }

  private async handleDeleteSessionConfig(params: { session_id: string }): Promise<DeleteGroupSessionConfigResult> {
    const target = await this.resolvePermissionTarget({ session_id: params.session_id, session_type: 'group' })
    return this.handleDeleteGroupSessionConfig(target)
  }

  private resolveGroupPermissionTarget(params: GetGroupSessionConfigParams): Promise<GetGroupSessionConfigParams> {
    if (!params?.channel_id) throw new RpcError('INVALID_PARAMS', 'channel_id is required')
    return this.resolvePermissionTarget({ ...params, session_type: 'group' })
  }

  private async handlePermissionApi(res: ServerResponse, action: () => Promise<unknown>): Promise<void> {
    try {
      const result = await action()
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(result))
    } catch (error) {
      const code = error instanceof RpcError ? error.code : 'INTERNAL_ERROR'
      const status = code === 'INVALID_PARAMS' ? 400 : code === 'NOT_FOUND' ? 404 : code === 'SERVICE_UNAVAILABLE' ? 503 : 500
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ code, error: status === 500 ? 'Internal server error' : (error as Error).message }))
    }
  }

  // Session 配置 REST API

  private async handleGetSessionConfigApi(res: ServerResponse, sessionId: string): Promise<void> {
    await this.handlePermissionApi(res, () => this.handleGetSessionConfig({ session_id: sessionId }))
  }

  private async handleUpdateSessionConfigApi(req: IncomingMessage, res: ServerResponse, sessionId: string): Promise<void> {
    await this.handlePermissionApi(res, async () => {
      const body = await this.readJsonBody<{ config: GroupSessionPermissionConfig }>(req)
      return this.handleUpdateSessionConfig({ session_id: sessionId, config: body.config })
    })
  }

  private async handleDeleteSessionConfigApi(res: ServerResponse, sessionId: string): Promise<void> {
    await this.handlePermissionApi(res, () => this.handleDeleteSessionConfig({ session_id: sessionId }))
  }

  private async handleGetFriendPermissionApi(res: ServerResponse, friendId: FriendId): Promise<void> {
    try {
      const result = await this.handleGetFriendPermission(friendId)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ config: result.config, resolved: result.resolved }))
    } catch (error) {
      if (error instanceof Error && error.message === 'Friend not found') {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Friend not found' }))
        return
      }
      throw error
    }
  }

  private async handleUpdateFriendPermissionApi(
    req: IncomingMessage,
    res: ServerResponse,
    friendId: FriendId,
  ): Promise<void> {
    const body = await this.readJsonBody<UpdateFriendPermissionBody>(req)
    try {
      const result = await this.handleUpdateFriendPermission(friendId, body.config)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ config: result.config }))
    } catch (error) {
      if ((error as { code?: string }).code === 'INVALID_PARAMS') {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ code: 'INVALID_PARAMS', error: (error as Error).message }))
        return
      }
      if (error instanceof Error && error.message === 'Cannot update master friend permissions') {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Cannot update master friend permissions' }))
        return
      }
      if (error instanceof Error && error.message === 'Friend not found') {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Friend not found' }))
        return
      }
      throw error
    }
  }

  // ============================================================================
  // Chat RPC 方法
  // ============================================================================

  private async handleConsumeAdminChatAssertion(params: Parameters<ChatManager['consumeAdminChatAssertion']>[0]): Promise<{ consumed: true; expires_at: string }> {
    if (!this.chatManager) throw new Error('chat not ready')
    return this.chatManager.consumeAdminChatAssertion(params)
  }

  private async handleRequestAdminChatReactivation(params: {
    manager_key: 'admin-web::admin-chat'
  }): Promise<
    | { reactivated: true; assertion_id: string; expires_at: string }
    | { reactivated: false; reason: 'no_active_chat_session' }
  > {
    if (!this.chatManager) throw new Error('chat not ready')
    return this.chatManager.requestAdminChatReactivation(params)
  }

  private async handleChatCallback(params: ChatCallbackParams): Promise<ChatCallbackResult> {
    if (!this.chatManager) {
      throw new Error('Chat manager not initialized')
    }
    return this.chatManager.handleChatCallback(params)
  }

  private async handleChatSendMessage(params: ChatSendMessageParams): Promise<ChatSendMessageResult> {
    if (!this.chatManager) {
      throw new Error('Chat manager not initialized')
    }
    return this.chatManager.handleSendMessage(params)
  }

  private async handleChatAcknowledge(params: ChatAcknowledgeParams): Promise<{ acknowledged: number }> {
    if (!this.chatManager) {
      throw new Error('Chat manager not initialized')
    }
    return { acknowledged: await this.chatManager.acknowledgeRequests(params.request_ids) }
  }

  /** admin-web 来源的非终态任务快照（进行中任务条数据源） */
  private listActiveChatTaskSnapshots(): ChatTaskSnapshot[] {
    const NON_TERMINAL: ReadonlySet<TaskStatus> = new Set(['pending', 'planning', 'executing', 'waiting', 'waiting_human'])
    return Array.from(this.tasks.values())
      .filter((t) => t.source.channel_id === 'admin-web' && NON_TERMINAL.has(t.status))
      .map((t) => buildChatTaskSnapshot(t))
  }

  private async handleGetChatHistory(params: GetChatHistoryParams): Promise<GetChatHistoryResult> {
    if (!this.chatManager) {
      throw new Error('Chat manager not initialized')
    }
    const { limit = 20, before } = params
    // getMessages 返回最新在前，反转为时间正序（最旧在前）
    const msgs = this.chatManager.getMessages(limit, before).reverse()
    return {
      messages: msgs.map((msg) => ({
        platform_message_id: msg.message_id,
        session: { session_id: 'admin-chat', channel_id: 'admin-web', type: 'private' as const },
        sender: msg.role === 'user'
          ? { friend_id: 'master', platform_user_id: 'master', platform_display_name: 'Master' }
          : { friend_id: 'assistant', platform_user_id: 'assistant', platform_display_name: 'Crabot' },
        // Phase 2 起透传结构化 content（含 media[]），供 agent 侧 media-resolver 消费
        content: {
          type: msg.content.type,
          ...(msg.content.text !== undefined ? { text: msg.content.text } : {}),
          ...(msg.content.media_url !== undefined ? { media_url: msg.content.media_url } : {}),
          ...(msg.content.media !== undefined ? { media: msg.content.media } : {}),
        },
        features: { is_mention_crab: false as const },
        platform_timestamp: msg.timestamp,
        ...(msg.task_id ? { task_id: msg.task_id } : {}),
      })),
    }
  }

  // ============================================================================
  // 媒体文件 REST API
  // ============================================================================

  /** GET /api/media/:id — 自行认证（?token= 或 Authorization header），返回文件字节流 */
  private async handleGetMediaApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    // 自行认证：?token= 或 Authorization header（与 /ws/chat 同模式）
    const token = url.searchParams.get('token')
      ?? (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : null)
    let ok = false
    try {
      ok = !!(token && (await this.verifyAuthenticatedToken(token)))
    } catch { ok = false }
    if (!ok) {
      sendJson(res, 401, { error: 'Unauthorized' })
      return
    }
    return this.withWorkspaceWebAccess(res, () => this.readMediaFile(res, url))
  }

  private async readMediaFile(res: ServerResponse, url: URL): Promise<void> {
    const id = decodeURIComponent(url.pathname.slice('/api/media/'.length))
    const resolved = this.mediaStore?.resolve(id)
    if (!resolved) {
      sendJson(res, 404, { error: 'media not found or expired' })
      return
    }
    try {
      const buf = await fs.readFile(resolved.abs_path)
      res.writeHead(200, {
        'Content-Type': resolved.mime_type,
        'Content-Length': buf.length,
        'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(resolved.filename)}`,
        'Cache-Control': 'private, max-age=86400',
      })
      res.end(buf)
    } catch {
      sendJson(res, 404, { error: 'media not found or expired' })
    }
  }

  // ============================================================================
  // Chat REST API
  // ============================================================================

  private async handleChatIntakeHttp(req: IncomingMessage, res: ServerResponse, encodedId: string): Promise<void> {
    res.setHeader('Cache-Control', 'no-store')
    const authorization = req.headers.authorization ?? ''
    const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : ''
    if (!await this.verifyHumanToken(token)) return sendJson(res, 403, { error: '当前人类管理会话已失效。' })
    let id: string
    try { id = decodeURIComponent(encodedId) } catch { return sendJson(res, 400, { error: '请求编号无效。' }) }
    if (!RequestIdSchema.safeParse(id).success) return sendJson(res, 400, { error: '请求编号无效。' })
    if (!this.systemExecutionTurns) return sendJson(res, 404, { error: '未找到这条后台文字。' })
    if (!this.chatManager) return sendJson(res, 503, { code: 'ADMIN_CHAT_INTAKE_UNAVAILABLE', error: '暂时无法核对原消息，请稍后重试。' })
    let action: import('crabot-client').ChatIntakeAction | undefined
    if (req.method === 'POST') {
      const body = await this.readJsonBody<{ action?: unknown }>(req, 2048).catch(() => null)
      const parsed = ChatIntakeActionSchema.safeParse(body?.action)
      if (!body || Object.keys(body).join(',') !== 'action' || !parsed.success) {
        return sendJson(res, 400, { error: '请求操作无效。' })
      }
      action = parsed.data
    }
    let status
    try { status = await this.chatManager.getSystemTextIntake(id,action,token) }
    catch (error) {
      if (error instanceof RpcError && error.code === 'FORBIDDEN') return sendJson(res,403,{error:'当前人类管理会话已失效。'})
      return sendJson(res,503,{code:'ADMIN_CHAT_INTAKE_UNAVAILABLE',error:'暂时无法核对原消息，请检查本人存储后重试。'})
    }
    if (!await this.verifyHumanToken(token)) return sendJson(res, 403, { error: '当前人类管理会话已失效。' })
    if (!status) return sendJson(res, 404, { error: '未找到这条后台文字。' })
    return sendJson(res, 200, status)
  }

  private async handleGetChatMessagesApi(
    _req: IncomingMessage,
    res: ServerResponse,
    url: URL
  ): Promise<void> {
    if (!this.chatManager) {
      res.writeHead(503)
      res.end(JSON.stringify({ error: 'Chat not available' }))
      return
    }

    const limit = parseInt(url.searchParams.get('limit') ?? '50', 10)
    const before = url.searchParams.get('before') ?? undefined

    const messages = await this.chatManager.visibleSystemHistory(limit, before)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ messages }))
  }

  private async handleClearChatMessagesApi(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.chatManager) {
      res.writeHead(503)
      res.end(JSON.stringify({ error: 'Chat not available' }))
      return
    }

    await this.chatManager.clearMessages()
    res.writeHead(204)
    res.end()
  }

  /** POST /api/chat/messages — multipart/form-data 消息入口（文字 + N 附件） */
  private async handlePostChatMessageApi(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.chatManager) {
      sendJson(res, 503, { error: 'chat not ready' })
      return
    }
    const MAX_FILE = 25 * 1024 * 1024
    const MAX_TOTAL = 100 * 1024 * 1024
    const contentLength = Number(req.headers['content-length'] ?? 0)
    if (contentLength > MAX_TOTAL) {
      sendJson(res, 413, { error: '请求体过大（上限 100MB）' })
      return
    }
    try {
      // 手动缓冲 body 并按累计字节硬熔断：Content-Length 预检对 chunked（无声明长度）
      // 请求无效，必须在读流时设上限，否则 formData() 会无界缓冲进内存
      const chunks: Buffer[] = []
      let totalBytes = 0
      for await (const chunk of req) {
        const buf = chunk as Buffer
        totalBytes += buf.length
        if (totalBytes > MAX_TOTAL) {
          sendJson(res, 413, { error: '请求体过大（上限 100MB）' })
          req.destroy()
          return
        }
        chunks.push(buf)
      }
      // Node 18+ 内建 multipart 解析：body 已缓冲为 Buffer，无需 stream duplex
      const RequestClass = Request as unknown as new (url: string, init: Record<string, unknown>) => { formData(): Promise<{ get(k: string): unknown; getAll(k: string): unknown[] }> }
      const request = new RequestClass('http://localhost/api/chat/messages', {
        method: 'POST',
        headers: req.headers,
        body: Buffer.concat(chunks),
      })
      const form = await request.formData()
      const metadata = parseChatMultipartMetadata({
        text: form.get('text') ?? undefined, text_json: form.get('text_json') ?? undefined,
        request_id: form.get('request_id') ?? '',
      })
      if (!metadata.success) {
        sendJson(res, 400, { error: 'invalid chat request_id or text' })
        return
      }
      const text = metadata.data.text ?? '', requestId = metadata.data.request_id
      const files: Array<{ buffer: Buffer; filename: string; mime_type: string }> = []
      // File 类在 Node 20+ 全局可用；使用 as unknown 绕过 tsconfig 中未含 DOM lib 的类型限制
      const FileClass = (globalThis as unknown as { File: new (...args: unknown[]) => { name: string; type: string; arrayBuffer(): Promise<ArrayBuffer> } }).File
      for (const value of form.getAll('files')) {
        if (!FileClass || !(value instanceof FileClass)) continue
        const buffer = Buffer.from(await value.arrayBuffer())
        if (buffer.length > MAX_FILE) {
          sendJson(res, 413, { error: `文件 ${value.name} 超过 25MB 上限` })
          return
        }
        files.push({ buffer, filename: value.name, mime_type: value.type || 'application/octet-stream' })
      }
      const authorization = req.headers.authorization ?? ''
      const jwt = authorization.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : ''
      const result = await this.chatManager.handleInboundMessage(
        { request_id: requestId, text, files },
        jwt,
      )
      sendJson(res, 200, result)
    } catch (err) {
      if (isExecutionProtectionUnavailable(err)) {
        sendJson(res, 503, { code: EXECUTION_PROTECTION_UNAVAILABLE, error: EXECUTION_PROTECTION_RETRY_MESSAGE })
        return
      }
      if (err instanceof RpcError && err.code === 'FORBIDDEN') {
        sendJson(res, 403, { code: 'FORBIDDEN', error: err.message })
        return
      }
      const conflict = (err as { code?: string })?.code === 'ADMIN_CHAT_REQUEST_CONFLICT'
      const failure = chatIntakeHttpError(err)
      if (failure) return sendJson(res,failure.status,{code:failure.code,error:failure.error})
      sendJson(res, conflict ? 409 : 400, { error: err instanceof Error ? err.message : 'invalid multipart request' })
    }
  }

  // ============================================================================
  // Agent LLM 需求 API
  // ============================================================================

  private async handleGetAgentLLMRequirementsApi(
    _req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    try {
      // 优先从运行中的 agent 模块获取 LLM 需求
      // 如果 agent 模块未运行或没有实现 get_llm_requirements，回退到默认实现
      const defaultImpl = CORE_AGENT_DEFINITION
      if (!defaultImpl) {
        res.writeHead(500)
        res.end(JSON.stringify({ error: 'Default implementation not found' }))
        return
      }

      const result = {
        model_format: defaultImpl.model_format,
        requirements: defaultImpl.model_roles,
        extra_schema: defaultImpl.extra_schema ?? [],
      }

      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(result))
    } catch (error) {
      if (error instanceof Error) {
        res.writeHead(500)
        res.end(JSON.stringify({ error: error.message }))
        return
      }
      throw error
    }
  }

  // ============================================================================
  // 辅助方法
  // ============================================================================

  private get moduleConfigsDir(): string {
    return path.join(this.adminConfig.data_dir, 'module-configs')
  }

  /** 启动时扫描 module-configs/ 目录，将所有模块 env 配置加载进内存缓存 */
  private async loadModuleEnvConfigCache(): Promise<void> {
    try {
      const dir = this.moduleConfigsDir
      await fs.mkdir(dir, { recursive: true })
      const files = await fs.readdir(dir)
      for (const file of files) {
        if (!file.endsWith('.json')) continue
        try {
          const content = await fs.readFile(path.join(dir, file), 'utf-8')
          const data = JSON.parse(content) as { module_id: string; config: Record<string, string> }
          if (data.module_id && data.config) {
            this.moduleEnvConfigCache.set(data.module_id, data.config)
          }
        } catch {
          // 忽略单个文件的解析错误
        }
      }
    } catch {
      // 目录不存在时忽略
    }
  }

  private agentPort = 0

  /**
   * 模块意外退出/不健康时清相应类型的端口缓存。
   * agent 模块清 agentPort；memory 模块清 memoryModules 列表的对应项。
   */
  private invalidatePortCache(moduleId: string, moduleType: string): void {
    if (moduleId === 'crabot-agent') {
      if (this.agentPort > 0) {
        console.log(`[Admin] Invalidating cached agentPort=${this.agentPort} for ${moduleId}`)
        this.agentPort = 0
      }
    }
    if (moduleType === 'memory' || moduleType === 'unknown') {
      const before = this.memoryModules.length
      this.memoryModules = this.memoryModules.filter((m) => m.module_id !== moduleId)
      if (this.memoryModules.length !== before) {
        console.log(`[Admin] Invalidated cached memory port for ${moduleId}`)
      }
    }
  }

  /**
   * 确保 Agent 端口已解析，如果缓存为空则重新解析
   */
  private async ensureAgentPort(): Promise<number> {
    if (this.agentPort > 0) {
      return this.agentPort
    }
    await this.resolveAgentPort()
    return this.agentPort
  }

  /**
   * 包装 RPC 调 agent，遇 ECONNREFUSED 自动清缓存重试一次。
   * 调用方应该用这个而不是裸 rpcClient.call(agentPort, ...)。
   */
  private async callAgentRpc<P, R>(method: string, params: P): Promise<R> {
    this.assertIngressOpen()
    const tryOnce = async (): Promise<R> => {
      const port = await this.ensureAgentPort()
      if (!port) throw new Error('Agent not available')
      return this.rpcClient.call<P, R>(port, method, params, this.config.moduleId)
    }
    try {
      return await tryOnce()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('ECONNREFUSED') || msg.includes('connect failed')) {
        console.log(`[Admin] callAgentRpc(${method}) hit ECONNREFUSED, clearing cache and retrying once...`)
        this.agentPort = 0
        return tryOnce() // 再试一次（让 resolve 拿新端口或抛 503-style 错误）
      }
      throw err
    }
  }

  /**
   * `/api/agent/*` 转发端点的统一样板：调 agent RPC → 200 回传结果；失败按 agent 可达性
   * 映射 503（agent 不可达，固定文案）/ 500（其余，回传原始 message）。
   *
   * 抽自（P6-A 已退役的）raw v2 trace 端点**逐字相同**的 catch 块（P5 Task 5，纯重构）。
   * `notFoundWhen` 保留 detail 类端点的 404 分支——不传时行为与抽取前
   * 完全一致；该分支优先于 503/500 判定，与原实现的判定顺序相同。
   */
  private async proxyAgentRpc<P, R>(
    res: ServerResponse,
    method: string,
    params: P,
    notFoundWhen?: (message: string) => boolean,
    transform?: (result: R) => unknown | Promise<unknown>,
  ): Promise<void> {
    try {
      const result = await this.callAgentRpc<P, R>(method, params)
      sendJson(res, 200, transform ? await transform(result) : result)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      if ((error as { code?: unknown }).code === 'ADMIN_CORE_AGENT_CUTOVER_INCOMPLETE') {
        sendJson(res, 503, { error: msg })
        return
      }
      if (notFoundWhen?.(msg)) {
        sendJson(res, 404, { error: msg })
        return
      }
      // 客户端输入错误（非法 cursor/参数）是 400，不是服务端 500。
      // code 在 RpcCallError 上（message 只是人读文本），两者都认。
      const errCode = (error as { code?: unknown }).code
      if (errCode === 'INVALID_PARAMS' || msg.includes('INVALID_PARAMS')) {
        sendJson(res, 400, { error: msg })
        return
      }
      const isUnreachable =
        msg.includes('Agent not available') ||
        msg.includes('ECONNREFUSED') ||
        msg.includes('connect failed')
      sendJson(res, isUnreachable ? 503 : 500, { error: isUnreachable ? 'Agent not available' : msg })
    }
  }

  private async handleVerifyMemoryAccess(
    params: { caller_kind?: unknown; master_request?: unknown },
    context?: RpcHandlerContext,
  ): Promise<VerifyMemoryAccessResult | VerifyMemoryRequestAccessResult> {
    const bearer = context?.authorizationBearer
    if (!bearer) throw new RpcError('UNAUTHORIZED', 'Missing Memory credential')
    if (params.caller_kind === 'admin_web') {
      const payload = await this.verifyHumanToken(bearer)
      if (!payload) {
        if (this.isNonHumanToken(bearer)) throw new RpcError('FORBIDDEN', 'Human Admin credential required')
        throw new RpcError('UNAUTHORIZED', 'Invalid Admin credential')
      }
      if (payload.sub !== 'admin' || payload.agent_cli) throw new RpcError('FORBIDDEN', 'Human Admin credential required')
    } else if (params.caller_kind === 'core_agent') {
      try {
        await this.rpcClient.callModuleManagerSensitive('verify_core_agent_runtime',
          { expected_module_id: 'crabot-agent' }, this.config.moduleId, { authorizationBearer: bearer })
      } catch (error) {
        const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
        if (code === 'UNAUTHORIZED' || code === 'FORBIDDEN') throw new RpcError(code, 'Invalid core Agent credential')
        throw new RpcError('SERVICE_UNAVAILABLE', 'Memory verifier unavailable', { retryable: true })
      }
    } else {
      throw new RpcError('INVALID_PARAMS', 'Invalid Memory caller kind')
    }
    if (Object.keys(params).some(key => key !== 'caller_kind' && key !== 'master_request')) throw new RpcError('INVALID_PARAMS', 'Unknown Memory verifier parameter')
    if (params.master_request !== undefined) {
      if (params.caller_kind !== 'core_agent') throw new RpcError('FORBIDDEN', 'Master request requires the core Agent')
      const request = params.master_request as Record<string, unknown>
      if (!request || typeof request !== 'object' || Array.isArray(request) || Object.keys(request).length !== 2
        || !Object.prototype.hasOwnProperty.call(request, 'request_id') || typeof request.request_id !== 'string' || !/^[0-9a-f]{64}$/.test(request.request_id) || !Object.prototype.hasOwnProperty.call(request, 'source')) throw new RpcError('INVALID_PARAMS', 'Invalid Memory request context')
      const permissions = await this.handleResolveRequestPermissionSource({ source: request.source as ConversationRequestSource, kind: 'friend' }, context)
      if (!permissions.source?.is_master || permissions.source.resolved.tool_access.memory !== true) throw new RpcError('FORBIDDEN', 'Current Master Memory authority required')
      return { verified: true, request_verified: true }
    }
    return { verified: true }
  }

  private async requireHumanMemoryBearer(req: IncomingMessage): Promise<string> {
    const authorization = req.headers.authorization
    const bearer = typeof authorization === 'string' && authorization.startsWith('Bearer ') ? authorization.slice(7) : undefined
    await this.handleVerifyMemoryAccess({ caller_kind: 'admin_web' }, { authorizationBearer: bearer })
    return bearer!
  }

  private async callMemoryAsAdmin<P, R>(req: IncomingMessage, port: number, method: MemoryDataRpcMethod, params: P): Promise<R> {
    const bearer = await this.requireHumanMemoryBearer(req)
    return this.rpcClient.callSensitive(port, method, { ...params, access_context: { actor_kind: 'admin', memory_enabled: true } },
      this.config.moduleId, { authorizationBearer: bearer })
  }

  /**
   * §6.5/§3.19.12 resolve_worker_connection：Agent-only、operation-time 实时解析。
   * - runtime bearer 先经 MM verify_core_agent_runtime 验证 exact core Agent；
   * - provider/model 引用只从 Admin persisted policy 取，不接受调用方临时引用；
   * - 每次调用唯一 buildConnectionInfo 实时解析，失败不 fallback snapshot；
   * - connection_revision 为 opaque HMAC（nonsecret invalidation signal）。
   */
  private async handleResolveWorkerConnection(
    params: { impl?: unknown; expected_policy_revision?: unknown },
    context?: RpcHandlerContext,
  ): Promise<{ connection: LLMConnectionInfo; connection_revision: string; policy_revision: number }> {
    const bearer = context?.authorizationBearer
    if (!bearer) throw new RpcError('UNAUTHORIZED', 'Missing runtime credential')
    await this.rpcClient.callModuleManagerSensitive(
      'verify_core_agent_runtime',
      { expected_module_id: 'crabot-agent' },
      this.config.moduleId,
      { authorizationBearer: bearer },
    )
    const impl = params.impl
    if (impl !== 'claude-code' && impl !== 'codex') {
      throw new RpcError('INVALID_PARAMS', 'impl must be claude-code or codex')
    }
    const desired = await this.workerImplementationStore.load()
    if (typeof params.expected_policy_revision !== 'number' || params.expected_policy_revision !== desired.revision) {
      throw new RpcError('CONFLICT', `worker implementation policy revision mismatch (current ${desired.revision})`)
    }
    const policy = desired.implementations[impl]
    if (!policy.enabled || policy.connection?.mode !== 'admin_provider') {
      throw new RpcError('INVALID_PARAMS', `${impl} is not enabled with admin_provider connection`)
    }
    // 每次调用实时解析；provider 不存在/解析失败直接 fail loud。
    const provider = this.modelProviderManager.getProvider(policy.connection.provider_id)
    if (!provider) {
      throw new RpcError('NOT_FOUND', `provider not found: ${policy.connection.provider_id}`)
    }
    const connection = await this.modelProviderManager.buildConnectionInfo(
      policy.connection.provider_id,
      policy.connection.model_id,
    ) as LLMConnectionInfo
    const revision = await this.workerConnectionRevisionSigner.compute({
      policy_revision: desired.revision,
      provider_id: provider.id,
      model_id: policy.connection.model_id,
      endpoint: provider.endpoint,
      credential_material: provider.api_key ?? '',
    })
    return { connection, connection_revision: revision, policy_revision: desired.revision }
  }

  /** 只允许持当前 runtime bearer 的 exact core Agent 核销任务板 mutation assertion。 */
  private async handleConsumeWorkboardAdminAssertion(
    params: { assertion?: unknown; expected?: unknown },
    context?: RpcHandlerContext,
  ): Promise<{ consumed: true; expires_at: string }> {
    const bearer = context?.authorizationBearer
    if (!bearer) throw new RpcError('UNAUTHORIZED', 'Missing runtime credential')
    await this.rpcClient.callModuleManagerSensitive(
      'verify_core_agent_runtime',
      { expected_module_id: 'crabot-agent' },
      this.config.moduleId,
      { authorizationBearer: bearer },
    )
    if (typeof params.assertion !== 'string' || !params.expected || typeof params.expected !== 'object') {
      throw new RpcError('INVALID_PARAMS', 'assertion and expected are required')
    }
    try {
      return await this.workboardAdminAssertions.consume(
        params.assertion,
        params.expected as Parameters<WorkboardAdminAssertions['consume']>[1],
      )
    } catch (error) {
      throw new RpcError('FORBIDDEN', error instanceof Error ? error.message : String(error))
    }
  }

  /**
   * §3.19.12 consume_worker_operation_assertion：Agent 在执行 operation 前核销。
   * runtime bearer 先经 MM 验证 exact core Agent；nonce 一次性原子持久。
   */
  private async handleConsumeWorkerOperationAssertion(
    params: { assertion?: unknown; expected?: unknown },
    context?: RpcHandlerContext,
  ): Promise<{ consumed: true; expires_at: string }> {
    const bearer = context?.authorizationBearer
    if (!bearer) throw new RpcError('UNAUTHORIZED', 'Missing runtime credential')
    await this.rpcClient.callModuleManagerSensitive(
      'verify_core_agent_runtime',
      { expected_module_id: 'crabot-agent' },
      this.config.moduleId,
      { authorizationBearer: bearer },
    )
    if (typeof params.assertion !== 'string' || !params.expected || typeof params.expected !== 'object') {
      throw new RpcError('INVALID_PARAMS', 'assertion and expected are required')
    }
    try {
      return await this.workerOperationAssertions.consume(
        params.assertion,
        params.expected as Parameters<WorkerOperationAssertions['consume']>[1],
      )
    } catch (error) {
      throw new RpcError('FORBIDDEN', error instanceof Error ? error.message : String(error))
    }
  }

  /**
   * GET /api/agent/worker-implementations（§3.19.12.1）：合并 `GetWorkerImplementationsResult`——
   * desired config + Agent 实时 status。Agent 不可用时仍返回 config + agent_status='unavailable'
   * + 脱敏 unavailable_reason（statuses 为空，不伪造 ready）。
   */
  private async handleGetWorkerImplementationsApi(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    const desired = await this.workerImplementationStore.load()
    let agentStatus: 'available' | 'unavailable' = 'unavailable'
    let statuses: unknown[] = []
    let unavailableReason: string | undefined
    try {
      const result = await this.callAgentRpc<Record<string, never>, { items: unknown[] }>(
        'list_worker_implementation_status', {},
      )
      statuses = result.items
      agentStatus = 'available'
    } catch (error) {
      unavailableReason = (error instanceof Error ? error.message : String(error))
        .replace(/\/[^\s]+/g, '<path>').replace(/[A-Za-z0-9_-]{24,}/g, '<redacted>').slice(0, 200)
    }
    sendJson(res, 200, {
      config: desired,
      agent_status: agentStatus,
      statuses,
      ...(unavailableReason ? { unavailable_reason: unavailableReason } : {}),
    })
  }

  /**
   * PUT /api/agent/worker-implementations：CAS 更新（expected_revision 必传）。
   * body 只接受协议 shape（implementations 引用 provider/model，不含 credential）；
   * Agent unavailable 时只允许保存全 disabled intent（启用 CLI 需 Agent 在线评估 translator
   * 兼容——503 由 admission 抛出）。
   */
  private async handlePutWorkerImplementationsApi(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const body = (await this.readJsonBody<{ expected_revision?: unknown; config?: { default_impl?: unknown; implementations?: unknown } }>(req))
      if (typeof body.expected_revision !== 'number' || !Number.isInteger(body.expected_revision)) {
        sendJson(res, 400, { error: 'expected_revision is required', code: 'ADMIN_WORKER_IMPL_INVALID' })
        return
      }
      if (!body.config || typeof body.config !== 'object') {
        sendJson(res, 400, { error: 'config is required', code: 'ADMIN_WORKER_IMPL_INVALID' })
        return
      }
      // §3.19.12：把 CLI 设为 enabled / 变更其 connection 前，必须用当前 Agent status
      // 校验 mode/provider format 与当前发布的 translator capability；Agent 不可用 503。
      const nextImpls = body.config!.implementations as Record<string, { enabled?: boolean; connection?: { mode: string; provider_id?: string } }>
      const current = await this.workerImplementationStore.load()
      const installation = require('../../scripts/lib/cli-location.cjs').assertSelectedCli(path.resolve(__dirname, '../..'))
      const systemMode = require('../../scripts/lib/system-host-execution.cjs').requiresManagedSystemExecution(installation)
      const transitions: Array<{ impl: 'claude-code' | 'codex'; enabled: boolean; connection?: { mode: string; provider_id?: string; model_id?: string } }> = []
      // P6-C：把 default 指向非 builtin CLI 同样需要 Agent 校验（ready/translator）。
      const nextDefault = (body.config!.default_impl ?? current.default_impl) as string
      if (nextDefault !== 'builtin' && nextDefault !== current.default_impl) {
        const policy = nextImpls?.[nextDefault]
        transitions.push({ impl: nextDefault as 'claude-code' | 'codex', enabled: true, connection: policy?.connection as never })
      }
      for (const impl of ['claude-code', 'codex'] as const) {
        const next = nextImpls?.[impl]
        if (!next) continue
        const prev = current.implementations[impl]
        const enabling = next.enabled === true && !prev.enabled
        const connectionChanged = next.enabled === true && JSON.stringify(next.connection ?? null) !== JSON.stringify(prev.connection ?? null)
        if (enabling || connectionChanged) {
          transitions.push({ impl, enabled: true, connection: next.connection as never })
        }
      }
      // system 不会启用外部执行器；旧配置在下面的 CAS 写入时逐项核对。
      if (!systemMode && transitions.length > 0) {
        let statuses: Array<{ impl: string; installed: boolean; version?: string; connection_capabilities?: Array<{ mode: string; provider_formats?: string[] }> }>
        try {
          const result = await this.callAgentRpc<Record<string, never>, { items: never[] }>('list_worker_implementation_status', {})
          statuses = result.items
        } catch (error) {
          sendJson(res, 503, {
            error: 'Agent unavailable; cannot validate translator compatibility before enabling a CLI',
            code: 'ADMIN_CORE_AGENT_UNAVAILABLE',
          })
          return
        }
        for (const transition of transitions) {
          const status = statuses.find((st) => st.impl === transition.impl)
          const mode = transition.connection?.mode
          if (!mode) continue // 启用但无 connection（legacy 场景）→ 由 ready 判 final closed
          const caps = status?.connection_capabilities ?? []
          const cap = caps.find((c) => c.mode === mode)
          if (!status?.installed || !cap) {
            sendJson(res, 400, {
              error: cap
                ? `${transition.impl} 执行器尚未就绪。请查看执行器状态。若已启用沙盒，请在「全局设置」的「执行保护」中查看诊断，并请管理员核对当前 Crabot 版本是否支持此执行器。处理后重试。`
                : `${transition.impl} has no translator for ${mode}`,
              code: 'ADMIN_WORKER_CONNECTION_UNSUPPORTED',
            })
            return
          }
          if (mode === 'admin_provider' && transition.connection?.provider_id) {
            const provider = this.modelProviderManager.getProvider(transition.connection.provider_id)
            if (!provider) {
              sendJson(res, 400, { error: 'provider not found', code: 'ADMIN_WORKER_CONNECTION_UNSUPPORTED' })
              return
            }
            if (cap.provider_formats && !cap.provider_formats.includes(provider.format)) {
              sendJson(res, 400, {
                error: `provider format ${provider.format} is not supported by the ${transition.impl} translator`,
                code: 'ADMIN_WORKER_CONNECTION_UNSUPPORTED',
              })
              return
            }
          }
        }
      }
      const updated = await this.workerImplementationStore.update(body.expected_revision, (current) => {
        const defaultImpl = body.config!.default_impl ?? current.default_impl
        if (systemMode && (['claude-code', 'codex'] as const).some(impl =>
          (defaultImpl === impl && defaultImpl !== current.default_impl)
          || !isDeepStrictEqual(nextImpls?.[impl], current.implementations[impl]),
        )) {
          throw new Error('系统部署只支持内置 Worker。外部执行器配置只读。')
        }
        return { revision: current.revision, default_impl: defaultImpl, implementations: body.config!.implementations } as never
      })
      sendJson(res, 200, { config: updated })
    } catch (error) {
      const code = (error as { code?: unknown }).code
      if (code === 'ADMIN_WORKER_IMPL_REVISION_CONFLICT') {
        sendJson(res, 409, { error: (error as Error).message, code: 'ADMIN_WORKER_POLICY_REVISION_CONFLICT' })
        return
      }
      console.error('[Admin] worker-implementations PUT failed:', error)
      sendJson(res, 400, { error: error instanceof Error ? (error.message || String(error)) : String(error), code: 'ADMIN_WORKER_IMPL_INVALID' })
    }
  }

  /** §3.19.12.1 操作端点共用的 admission：impl/JWT/CAS/policy 校验 + operation/assertion 签发。 */
  private async admitWorkerOperation(
    res: ServerResponse,
    impl: string,
    action: 'install' | 'verify',
    expectedRevision: unknown,
    installProfile?: import('./worker-operation-assertions.js').WorkerInstallProfile,
  ): Promise<{ operationId: string; assertion: string; agentPort: number; revision: number; mode: string; installProfile?: import('./worker-operation-assertions.js').WorkerInstallProfile } | null> {
    if (impl === 'builtin') {
      sendJson(res, 400, { error: 'builtin does not take worker operations', code: 'ADMIN_WORKER_IMPL_INVALID' })
      return null
    }
    if (impl !== 'claude-code' && impl !== 'codex') {
      sendJson(res, 400, { error: `unknown worker implementation: ${impl}`, code: 'ADMIN_WORKER_IMPL_INVALID' })
      return null
    }
    if (typeof expectedRevision !== 'number') {
      sendJson(res, 400, { error: 'expected_revision is required', code: 'ADMIN_WORKER_IMPL_INVALID' })
      return null
    }
    const desired = await this.workerImplementationStore.load()
    if (desired.revision !== expectedRevision) {
      sendJson(res, 409, { error: `worker implementation config revision conflict (current ${desired.revision})`, code: 'ADMIN_WORKER_POLICY_REVISION_CONFLICT' })
      return null
    }
    const policy = desired.implementations[impl]
    if (action !== 'install' && !policy.enabled) {
      sendJson(res, 409, { error: `${impl} is not enabled`, code: 'ADMIN_WORKER_IMPL_INVALID' })
      return null
    }
    const agentPort = await this.ensureAgentPort()
    if (!agentPort) {
      sendJson(res, 503, { error: 'Agent not available', code: 'ADMIN_CORE_AGENT_UNAVAILABLE' })
      return null
    }
    const mode = action === 'install' ? 'install' : (policy.connection?.mode ?? 'native_account')
    const operationId = generateId()
    const assertion = this.workerOperationAssertions.issue({
      action, operation_id: operationId, impl: impl as 'claude-code' | 'codex', mode, policy_revision: desired.revision,
      ...(action === 'install' ? { install_profile: installProfile! } : {}),
    })
    return { operationId, assertion, agentPort, revision: desired.revision, mode, ...(action === 'install' ? { installProfile } : {}) }
  }

  /** POST /:impl/install|verify（§3.19.12.1）：assertion 不出服务端。 */
  private async handleWorkerActionApi(req: IncomingMessage, res: ServerResponse, impl: string, action: 'install' | 'verify'): Promise<void> {
    const body = await this.readJsonBody<unknown>(req)
    const allowedKeys = action === 'install' ? ['expected_revision', 'install_profile'] : ['expected_revision']
    if (!body || Array.isArray(body) || typeof body !== 'object' || Object.keys(body).some((key) => !allowedKeys.includes(key))) {
      sendJson(res, 400, { error: action === 'install' ? 'only expected_revision and install_profile are accepted' : 'only expected_revision is accepted', code: 'ADMIN_WORKER_IMPL_INVALID' })
      return
    }
    const installProfile = action === 'install' ? (body as { install_profile?: unknown }).install_profile ?? 'latest' : undefined
    if (installProfile !== undefined && installProfile !== 'latest' && installProfile !== 'fallback') {
      sendJson(res, 400, { error: 'install_profile must be latest or fallback', code: 'ADMIN_WORKER_IMPL_INVALID' })
      return
    }
    const expectedRevision = (body as { expected_revision?: unknown }).expected_revision
    const admission = await this.admitWorkerOperation(res, impl, action, expectedRevision, installProfile)
    if (!admission) return
    try {
      const result = await this.rpcClient.callSensitive<
        Record<string, unknown>,
        { operation_id: string; state: string; version?: string; passed?: boolean; detail?: string }
      >(admission.agentPort, `${action}_worker_implementation`, {
        impl,
        operation_id: admission.operationId,
        assertion: admission.assertion,
        expected: {
          action, operation_id: admission.operationId, impl, mode: admission.mode, policy_revision: admission.revision,
          ...(action === 'install' ? { install_profile: admission.installProfile } : {}),
        },
        ...(action === 'install' ? { install_profile: admission.installProfile } : {}),
      }, this.config.moduleId)
      sendJson(res, 200, { operation: result })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      if (msg.includes('assertion')) {
        sendJson(res, 403, { error: msg, code: 'ADMIN_WORKER_OPERATION_ASSERTION_REJECTED' })
        return
      }
      sendJson(res, 502, { error: msg.replace(/[A-Za-z0-9_-]{24,}/g, '<redacted>').slice(0, 300) })
    }
  }

  /** GET /:impl/operations/:operationId：读 Agent operation store（脱敏 record）。 */
  private async handleGetWorkerOperationApi(_req: IncomingMessage, res: ServerResponse, impl: string, operationId: string): Promise<void> {
    if (impl !== 'claude-code' && impl !== 'codex') {
      sendJson(res, 400, { error: `unknown worker implementation: ${impl}`, code: 'ADMIN_WORKER_IMPL_INVALID' })
      return
    }
    const agentPort = await this.ensureAgentPort()
    if (!agentPort) {
      sendJson(res, 503, { error: 'Agent not available', code: 'ADMIN_CORE_AGENT_UNAVAILABLE' })
      return
    }
    try {
      const result = await this.rpcClient.call<Record<string, unknown>, { operation?: unknown }>(
        agentPort, 'get_worker_implementation_operation', { operation_id: operationId }, this.config.moduleId,
      )
      if (!result.operation) {
        sendJson(res, 404, { error: 'operation not found', code: 'ADMIN_WORKER_OPERATION_NOT_FOUND' })
        return
      }
      sendJson(res, 200, { operation: result.operation })
    } catch (error) {
      sendJson(res, 502, { error: (error instanceof Error ? error.message : String(error)).slice(0, 300) })
    }
  }

  /** POST /:impl/operations/:operationId/cancel：取消 operation。 */
  private async handleCancelWorkerOperationApi(req: IncomingMessage, res: ServerResponse, impl: string, operationId: string): Promise<void> {
    const body = await this.readJsonBody<{ expected_revision?: unknown }>(req)
    if (impl !== 'claude-code' && impl !== 'codex') {
      sendJson(res, 400, { error: `unknown worker implementation: ${impl}`, code: 'ADMIN_WORKER_IMPL_INVALID' })
      return
    }
    if (typeof body.expected_revision !== 'number') {
      sendJson(res, 400, { error: 'expected_revision is required', code: 'ADMIN_WORKER_IMPL_INVALID' })
      return
    }
    const desired = await this.workerImplementationStore.load()
    if (desired.revision !== body.expected_revision) {
      sendJson(res, 409, { error: `worker implementation config revision conflict (current ${desired.revision})`, code: 'ADMIN_WORKER_POLICY_REVISION_CONFLICT' })
      return
    }
    const agentPort = await this.ensureAgentPort()
    if (!agentPort) {
      sendJson(res, 503, { error: 'Agent not available', code: 'ADMIN_CORE_AGENT_UNAVAILABLE' })
      return
    }
    // cancel 同样签发/核销 assertion（§3.19.12.1），绑定的是被操作的既有 operation_id。
    const policy = desired.implementations[impl]
    let mode: string = policy.connection?.mode ?? 'native_account'
    try {
      const target = await this.rpcClient.call<Record<string, unknown>, { operation?: { kind?: unknown } }>(
        agentPort, 'get_worker_implementation_operation', { operation_id: operationId }, this.config.moduleId,
      )
      if (!target.operation) {
        sendJson(res, 404, { error: 'operation not found', code: 'ADMIN_WORKER_OPERATION_NOT_FOUND' })
        return
      }
      if (target.operation.kind === 'install') mode = 'install'
    } catch (error) {
      sendJson(res, 502, { error: (error instanceof Error ? error.message : String(error)).slice(0, 300) })
      return
    }
    const assertion = this.workerOperationAssertions.issue({
      action: 'cancel', operation_id: operationId, impl, mode, policy_revision: desired.revision,
    })
    try {
      const result = await this.rpcClient.callSensitive<Record<string, unknown>, { operation?: unknown }>(
        agentPort, 'cancel_worker_implementation_operation', {
          operation_id: operationId,
          assertion,
          expected: { action: 'cancel', operation_id: operationId, impl, mode, policy_revision: desired.revision },
        }, this.config.moduleId,
      )
      if (!result.operation) {
        sendJson(res, 404, { error: 'operation not found', code: 'ADMIN_WORKER_OPERATION_NOT_FOUND' })
        return
      }
      sendJson(res, 200, { operation: result.operation })
    } catch (error) {
      sendJson(res, 502, { error: (error instanceof Error ? error.message : String(error)).slice(0, 300) })
    }
  }

  /**
   * §12 grandfather bootstrap（Admin 侧协调，plan §12 顺序）：
   * fresh deploy → completed marker 即走；pre-P6 升级（有 legacy worker 数据且无 marker）
   * → pending transaction → Agent inspect → CAS 写 migration config → invalidation →
   * commit（Agent 核对 observation/policy/binding）→ completed marker。
   * 用户 PUT 竞态：revision 变化即放弃本事务（store 的 update 天然 CAS 拒绝）。
   */
  private async runWorkerImplementationBootstrap(): Promise<void> {
    const markerPath = path.join(this.adminConfig.data_dir, 'migrations', 'worker-implementation-bootstrap-v1.json')
    type Marker = { state: 'pending' | 'completed' | 'user_superseded'; transaction_id: string }
    const readMarker = async (): Promise<Marker | null> => {
      try {
        return JSON.parse(await fs.readFile(markerPath, 'utf-8')) as Marker
      } catch {
        return null
      }
    }
    const writeMarker = async (marker: Marker): Promise<void> => {
      await fs.mkdir(path.dirname(markerPath), { recursive: true, mode: 0o700 })
      const tmp = `${markerPath}.tmp-${process.pid}`
      await fs.writeFile(tmp, JSON.stringify(marker), { mode: 0o600 })
      await fs.rename(tmp, markerPath)
    }

    const existing = await readMarker()
    if (existing?.state === 'completed' || existing?.state === 'user_superseded') return

    // pre-P6 信号：legacy agent worker 数据存在。
    const agentDataDir = path.join(path.dirname(this.adminConfig.data_dir), 'agent')
    const hasLegacyData = await fs.readdir(path.join(agentDataDir, 'workers')).then((entries) => entries.length > 0).catch(() => false)
    if (!hasLegacyData) {
      await writeMarker({ state: 'completed', transaction_id: existing?.transaction_id ?? generateId() })
      return
    }

    const marker: Marker = existing ?? { state: 'pending', transaction_id: generateId() }
    if (!existing) await writeMarker(marker)

    const agentPort = await this.ensureAgentPort()
    if (!agentPort) throw new Error('Agent not available for worker bootstrap')

    // 1. inspect（幂等重放）
    const inspection = await this.rpcClient.call<
      { transaction_id: string },
      { observation: Record<string, { installed: boolean; activated: boolean; version?: string }> }
    >(agentPort, 'inspect_worker_implementation_bootstrap', { transaction_id: marker.transaction_id }, this.config.moduleId)

    const qualifying = (['claude-code', 'codex'] as const).filter((impl) => {
      const observed = inspection.observation[impl]
      return observed?.installed && observed.activated && typeof observed.version === 'string'
    })
    if (qualifying.length === 0) {
      await writeMarker({ state: 'completed', transaction_id: marker.transaction_id })
      return
    }

    // 2. CAS 写 migration-owned config：qualifying CLI → existing_host+enabled，builtin default 不变。
    //    若上次启动已写入（commit 未收敛导致 marker 停在 pending），候选与现状一致——
    //    CAS 会因「无变化」抛错冒泡，commit 永远走不到（R11）：此时跳过 CAS 直接进 commit。
    const desired = await this.workerImplementationStore.load()
    const alreadyApplied = qualifying.every((impl) => {
      const policy = desired.implementations[impl]
      return policy.enabled && policy.connection?.mode === 'existing_host'
    })
    // 用户在 pending 期间改过 policy（换 mode/点禁用）时，migration 候选=现状 → CAS 无变化
    // 抛错。这不是并发覆盖而是「用户已接管」——按 §3.19.12.6 收口 user_superseded（R12）。
    const userOwns = (['claude-code', 'codex'] as const).some((impl) => {
      const policy = desired.implementations[impl]
      return (policy.enabled || policy.connection) && !(policy.enabled && policy.connection?.mode === 'existing_host')
    })
    if (!alreadyApplied && userOwns) {
      await writeMarker({ state: 'user_superseded', transaction_id: marker.transaction_id })
      return
    }
    if (!alreadyApplied) try {
      await this.workerImplementationStore.update(desired.revision, (current) => {
        const next = {
          revision: current.revision,
          default_impl: current.default_impl,
          implementations: {
            builtin: { ...current.implementations.builtin },
            'claude-code': { ...current.implementations['claude-code'] },
            codex: { ...current.implementations.codex },
          },
        }
        for (const impl of qualifying) {
          // 用户已显式配置（policy 带 connection 或 enabled=true）的不覆盖。
          const policy = current.implementations[impl]
          if (policy.enabled || policy.connection) continue
          next.implementations[impl] = { enabled: true, connection: { mode: 'existing_host' as const } }
        }
        return next
      })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      // CAS 冲突或无变化（用户已接管/已在位）= user_superseded，永不自动重试启用。
      if ((error as { code?: unknown }).code === 'ADMIN_WORKER_IMPL_REVISION_CONFLICT' || msg.includes('did not change semantic snapshot')) {
        await writeMarker({ state: 'user_superseded', transaction_id: marker.transaction_id })
        return
      }
      throw error
    }

    // 3. invalidation → Agent pull → commit（revision 核对在 Agent 侧；短暂重试等 pull）。
    const newRevision = (await this.workerImplementationStore.load()).revision
    await this.publishCurrentAgentConfigInvalidation()
    let committed = false
    let lastError: unknown
    for (let attempt = 0; attempt < 25 && !committed; attempt++) {
      try {
        const result = await this.rpcClient.call<
          { transaction_id: string; policy_revision: number; grandfather_impls: string[] },
          { state: string }
        >(agentPort, 'commit_worker_implementation_bootstrap', {
          transaction_id: marker.transaction_id,
          policy_revision: newRevision,
          grandfather_impls: qualifying,
        }, this.config.moduleId)
        committed = result.state === 'committed'
      } catch (error) {
        lastError = error
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
    }
    if (!committed) {
      console.error('[Admin] worker bootstrap commit did not converge:', lastError instanceof Error ? lastError.message : String(lastError))
      return // marker 保持 pending，下次启动重试（inspect/commit 幂等）
    }
    await writeMarker({ state: 'completed', transaction_id: marker.transaction_id })
    console.log(`[Admin] Worker implementation grandfather bootstrap completed: ${qualifying.join(', ')} grandfathered at revision ${newRevision}`)
  }

  /** §6.5：desired config + 当前 admin_provider connection 的 nonsecret opaque revision。 */
  private async buildWorkerImplementationRuntimeConfig(): Promise<WorkerImplementationRuntimeConfig> {
    const desired = await this.workerImplementationStore.load()
    const connectionRevisions: Partial<Record<CLIWorkerImplId, string>> = {}
    for (const impl of ['claude-code', 'codex'] as const) {
      const policy = desired.implementations[impl]
      if (policy.connection?.mode !== 'admin_provider') continue
      const provider = this.modelProviderManager.getProvider(policy.connection.provider_id)
      if (!provider) continue // 引用失效由 status/degraded 暴露；revision 缺省即失效信号
      connectionRevisions[impl] = await this.workerConnectionRevisionSigner.compute({
        policy_revision: desired.revision,
        provider_id: provider.id,
        model_id: policy.connection.model_id,
        endpoint: provider.endpoint,
        credential_material: provider.api_key ?? '',
      })
    }
    return { config: desired, connection_revisions: connectionRevisions }
  }

  private memoryModules: Array<{ module_id: string; port: number; name: string }> = []

  /**
   * 解析 Memory 模块端口列表
   */
  private async resolveMemoryModules(): Promise<void> {
    try {
      const modules = await this.rpcClient.resolve(
        { module_type: 'memory' },
        this.config.moduleId
      )
      this.memoryModules = modules.map(m => ({
        module_id: m.module_id,
        port: m.port,
        name: m.module_id,
      }))
    } catch (error) {
      this.memoryModules = []
    }
  }

  /**
   * 获取指定 Memory 模块端口，缺省取第一个
   */
  private async getMemoryPort(moduleId?: string): Promise<number> {
    await this.resolveMemoryModules()
    if (this.memoryModules.length === 0) {
      throw new Error('Memory service is not running')
    }
    if (moduleId) {
      const found = this.memoryModules.find(m => m.module_id === moduleId)
      if (found) return found.port
    }
    return this.memoryModules[0].port
  }

  // ============================================================================
  // Worker 只读 REST 代理（protocol-agent-v3 §10.3，转发 §8.3 的读模型 RPC）
  //
  // 纯转发：鉴权由 `/api/*` 的统一中间件负责，错误映射由 proxyAgentRpc 负责，本段只做
  // query string → RPC 参数的翻译。**本阶段生产链路无人调用**（web 切到 worker 视图在 P6、
  // 真相源 cutover 在 P7），先落端点是为了让 P6 只改前端。
  //
  // 台账 status 目前被 P7 阻塞项 #1（harness.processStateChange 硬编码 completed）污染，
  // 这里原样透传、不做任何补偿——修复在 agent 侧的 harness，不在代理层。
  // ============================================================================

  /** §10.3 `GET /api/agent/workers` → `list_workers_admin`（§8.3）。 */
  /** §8.4/§10.3：GET /api/agent/managers —— exact Agent `list_managers_admin` 透传。 */
  private async handleListManagersApi(
    _req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<void> {
    const page = parseIntParam(url.searchParams.get('page'), 1)
    const pageSize = parseIntParam(url.searchParams.get('page_size'), 20)
    await this.proxyAgentRpc<
      { pagination: { page: number; page_size: number } },
      { items: Array<{ manager_key: string; [key: string]: unknown }>; pagination: unknown }
    >(
      res,
      'list_managers_admin',
      { pagination: { page, page_size: pageSize } },
      undefined,
      (result) => this.addManagerDisplayNames(result),
    )
  }

  private async addManagerDisplayNames<T extends { items: Array<{ manager_key: string }>; pagination: unknown }>(result: T): Promise<T & { items: Array<T['items'][number] & { display_name: string }> }> {
    const sessionsByChannel = new Map<string, Map<string, { title: string }>>()
    // Agent 分页上限100；每个页面只 exact lookup 页面里需要的 session_id，不扫描 channel 全历史。
    const pairs = result.items.slice(0, 100).flatMap((item) => {
      const separator = item.manager_key.indexOf('::')
      if (separator < 1) return []
      return [{ channelId: item.manager_key.slice(0, separator), sessionId: item.manager_key.slice(separator + 2) }]
    })
    await Promise.all(pairs.map(async ({ channelId, sessionId }) => {
      if (channelId === 'admin-web') return
      try {
        const session = await this.resolveChannelSession(channelId as ModuleId, sessionId)
        const bySession = sessionsByChannel.get(channelId) ?? new Map<string, { title: string }>()
        bySession.set(sessionId, { title: session.title })
        sessionsByChannel.set(channelId, bySession)
      } catch {
        // Channel offline / legacy key：单行回退 manager_key，不影响整个列表。
      }
    }))
    return {
      ...result,
      items: result.items.map((item) => ({ ...item, display_name: this.managerDisplayName(item.manager_key, sessionsByChannel) })),
    }
  }

  private managerDisplayName(
    managerKey: string,
    sessionsByChannel: ReadonlyMap<string, ReadonlyMap<string, { title: string }>>,
  ): string {
    const separator = managerKey.indexOf('::')
    if (separator < 1) return managerKey
    const channelId = managerKey.slice(0, separator)
    const sessionId = managerKey.slice(separator + 2)
    if (channelId === 'admin-web') {
      if (sessionId === 'admin-chat') return 'Admin Web · 聊天'
      if (sessionId === 'system-tasks') return 'Admin Web · 系统任务'
    }
    const session = sessionsByChannel.get(channelId)?.get(sessionId)
    if (!session?.title) return managerKey
    const channel = this.channelManager.getInstance(channelId)
    const platformLabels: Record<string, string> = { wechat: '微信', feishu: '飞书', telegram: 'Telegram', web: 'Web' }
    const platform = platformLabels[channel?.platform ?? ''] ?? channel?.platform ?? channelId
    const rawChannelName = channel?.name ?? channelId
    const cleanedChannelName = rawChannelName
      .replace(new RegExp(`^${channel?.platform ?? ''}[-_]?`, 'i'), '')
      .trim()
    const channelLabel = cleanedChannelName && cleanedChannelName.toLocaleLowerCase() !== platform.toLocaleLowerCase()
      ? `${platform}·${cleanedChannelName}`
      : platform
    return `${channelLabel} · ${session.title}`
  }

  /** §8.4/§10.3：GET /api/agent/managers/:managerKey/episodes —— path 参数只 decode 一次。 */
  private async handleListManagerEpisodesApi(
    _req: IncomingMessage,
    res: ServerResponse,
    rawManagerKey: string,
    url: URL,
  ): Promise<void> {
    let managerKey: string
    try {
      managerKey = decodeURIComponent(rawManagerKey)
    } catch {
      sendJson(res, 400, { error: 'Invalid percent-encoding in manager key' })
      return
    }
    const page = parseIntParam(url.searchParams.get('page'), 1)
    const pageSize = parseIntParam(url.searchParams.get('page_size'), 20)
    await this.proxyAgentRpc(res, 'list_manager_episodes_admin', {
      manager_key: managerKey,
      pagination: { page, page_size: pageSize },
    })
  }

  /** 任务板读取保持普通只读 RPC；URL 中的 manager key 只在这里 decode 一次。 */
  private async handleGetManagerWorkboardApi(
    _req: IncomingMessage,
    res: ServerResponse,
    rawManagerKey: string,
    url: URL,
  ): Promise<void> {
    const managerKey = decodeManagerKeyForApi(rawManagerKey, res)
    if (!managerKey) return
    const page = url.searchParams.has('page') ? parseStrictPositiveInt(url.searchParams.get('page')) : undefined
    const pageSize = url.searchParams.has('page_size') ? parseStrictPositiveInt(url.searchParams.get('page_size')) : undefined
    if ((url.searchParams.has('page') && page === undefined) || (url.searchParams.has('page_size') && pageSize === undefined)) {
      sendJson(res, 400, { error: 'page 和 page_size 必须是正整数' })
      return
    }
    await this.proxyAgentRpc(
      res,
      'get_workboard_admin',
      {
        manager_key: managerKey,
        ...(url.searchParams.has('view') ? { view: url.searchParams.get('view') } : {}),
        ...(page !== undefined ? { page } : {}),
        ...(pageSize !== undefined ? { page_size: pageSize } : {}),
      },
      isManagerNotFoundError,
    )
  }

  /**
   * 任务板保存：浏览器只提交 mutation + revision；Admin 在 JWT 边界签发 assertion，
   * 然后以 no-trace sensitive RPC 交给 Agent 原子核销与写入。
   */
  private async handleChangeManagerWorkboardApi(
    req: IncomingMessage,
    res: ServerResponse,
    rawManagerKey: string,
  ): Promise<void> {
    const managerKey = decodeManagerKeyForApi(rawManagerKey, res)
    if (!managerKey) return
    try {
      const body = await this.readJsonBody<Record<string, unknown>>(req)
      const expectedRevision = body.expected_revision
      if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
        sendJson(res, 400, { error: 'expected_revision 必须是非负安全整数' })
        return
      }
      const mutation = parseWorkboardAdminMutation(body)
      const assertion = await this.workboardAdminAssertions.issue({
        manager_key: managerKey,
        action: mutation.action,
        expected_revision: expectedRevision,
        payload_sha256: sha256CanonicalJson(mutation),
      })
      const port = await this.ensureAgentPort()
      const result = await this.rpcClient.callSensitive<Record<string, unknown>, unknown>(
        port,
        'change_workboard_admin',
        { manager_key: managerKey, expected_revision: expectedRevision, ...mutation, assertion },
        this.config.moduleId,
      )
      sendJson(res, 200, result)
    } catch (error) {
      const code = (error as { code?: unknown }).code
      const message = error instanceof Error ? error.message : String(error)
      if (code === 'WORKBOARD_REVISION_CONFLICT') {
        const currentRevision = (error as { details?: { current_revision?: unknown } }).details?.current_revision
        sendJson(res, 409, {
          error: message,
          code,
          ...(typeof currentRevision === 'number' ? { current_revision: currentRevision } : {}),
        })
        return
      }
      if (code === 'NOT_FOUND' || isManagerNotFoundError(message)) {
        sendJson(res, 404, { error: message })
        return
      }
      if (code === 'INVALID_PARAMS' || code === 'FORBIDDEN' || message.includes('任务板修改参数非法')) {
        sendJson(res, 400, { error: message, ...(typeof code === 'string' ? { code } : {}) })
        return
      }
      const unavailable = message.includes('Agent not available') || message.includes('ECONNREFUSED') || message.includes('connect failed')
      sendJson(res, unavailable ? 503 : 500, { error: unavailable ? 'Agent not available' : message })
    }
  }

  /** §8.4/§10.4：GET /api/agent/managers/:managerKey/inbound-status —— path 参数只 decode 一次。 */
  private async handleGetManagerInboundStatusApi(
    _req: IncomingMessage,
    res: ServerResponse,
    rawManagerKey: string,
  ): Promise<void> {
    let managerKey: string
    try {
      managerKey = decodeURIComponent(rawManagerKey)
    } catch {
      sendJson(res, 400, { error: 'Invalid percent-encoding in manager key' })
      return
    }
    await this.proxyAgentRpc(res, 'get_manager_inbound_status_admin', {
      manager_key: managerKey,
    })
  }

  private async handleListWorkersApi(
    _req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<void> {
    // §8.3 的 status 是 `TaskStatus | TaskStatus[]`：重复出现 `?status=a&status=b` 即数组，
    // 单个即单值（沿用 parseAccessibleScopes 的 getAll 惯例，不另发明逗号分隔语法）。
    const statuses = url.searchParams.getAll('status').filter(Boolean)
    const managerKey = url.searchParams.get('manager_key') || undefined
    const workspaceId = url.searchParams.get('workspace_id') || undefined
    if (workspaceId && !WorkspaceIdSchema.safeParse(workspaceId).success) { sendJson(res, 400, { error: 'Invalid workspace_id' }); return }
    const impl = url.searchParams.get('impl') || undefined
    const q = url.searchParams.get('q')?.trim() || undefined
    const includeTerminal = url.searchParams.get('include_terminal') === 'true'
    const includeLegacy = url.searchParams.get('include_legacy') === 'true'
    // base-protocol §5.7 的 TimeRange 两端各自可选（start 闭、end 开），故任一存在即下发；
    // 这点与 search_traces 端点"start+end 必须同时给"的旧写法不同——那是它自己的历史约定。
    const start = url.searchParams.get('start') || undefined
    const end = url.searchParams.get('end') || undefined

    await this.proxyAgentRpc<
      {
        status?: string | string[]
        impl?: string
        manager_key?: string
        workspace_id?: string
        q?: string
        include_terminal?: boolean
        include_legacy?: boolean
        time_range?: { start?: string; end?: string }
        pagination?: { page: number; page_size: number }
      },
      { items: unknown[]; pagination: { page: number; page_size: number; total_items: number; total_pages: number } }
    >(res, 'list_workers_admin', {
      ...(statuses.length === 1 ? { status: statuses[0] } : {}),
      ...(statuses.length > 1 ? { status: statuses } : {}),
      ...(managerKey ? { manager_key: managerKey } : {}),
      ...(workspaceId ? { workspace_id: workspaceId } : {}),
      ...(impl ? { impl } : {}),
      ...(q ? { q } : {}),
      ...(includeTerminal ? { include_terminal: true } : {}),
      ...(includeLegacy ? { include_legacy: true } : {}),
      ...(start || end ? { time_range: { ...(start ? { start } : {}), ...(end ? { end } : {}) } } : {}),
      pagination: {
        page: parseIntParam(url.searchParams.get('page'), 1),
        page_size: parseIntParam(url.searchParams.get('page_size'), 20),
      },
    })
  }

  /** §10.3 `GET /api/agent/workers/:id` → `get_worker_detail`（§8.3）。 */
  private async handleGetWorkerDetailApi(
    _req: IncomingMessage,
    res: ServerResponse,
    workerId: string,
  ): Promise<void> {
    await this.proxyAgentRpc<{ worker_id: string }, { worker: unknown }>(
      res,
      'get_worker_detail',
      { worker_id: workerId },
      // 404 与相邻的 `/api/agent/traces/:traceId` 一致；判定见 isWorkerNotFoundError。
      isWorkerNotFoundError,
    )
  }

  /** §10.3 `GET /api/agent/workers/:id/terminal` → `get_worker_terminal`（§8.3）。 */
  private async handleGetWorkerTerminalApi(
    _req: IncomingMessage,
    res: ServerResponse,
    workerId: string,
    url: URL,
  ): Promise<void> {
    const seq = parseOptionalIntParam(url.searchParams.get('seq'))
    await this.proxyAgentRpc<
      { worker_id: string; seq?: number },
      unknown
    >(
      res,
      'get_worker_terminal',
      {
        worker_id: workerId,
        ...(seq !== undefined ? { seq } : {}),
      },
      isWorkerNotFoundError,
    )
  }

  /** §10.3 `GET /api/agent/workers/:id/trace` → `get_worker_trace`（§8.3）。 */
  private async handleGetWorkerTraceApi(
    _req: IncomingMessage,
    res: ServerResponse,
    workerId: string,
    url: URL,
  ): Promise<void> {
    const cursor = url.searchParams.get('cursor') || undefined
    // 同 output 端点：没给 seq 就不下发，agent 侧取主线化身，两个端点缺省落在同一个化身上。
    const seq = parseOptionalIntParam(url.searchParams.get('seq'))
    await this.proxyAgentRpc<
      { worker_id: string; seq?: number; cursor?: string },
      { events: unknown[]; next_cursor?: string; unavailable_reason?: string }
    >(
      res,
      'get_worker_trace',
      {
        worker_id: workerId,
        ...(seq !== undefined ? { seq } : {}),
        ...(cursor ? { cursor } : {}),
      },
      isWorkerNotFoundError,
    )
  }

  private async handleListWorkerSubagentsApi(
    _req: IncomingMessage,
    res: ServerResponse,
    workerId: string,
    url: URL,
  ): Promise<void> {
    const incarnationId = url.searchParams.get('incarnation_id') || undefined
    await this.proxyAgentRpc<{ worker_id: string; incarnation_id?: string }, { subagents: unknown[] }>(
      res,
      'list_worker_subagents',
      { worker_id: decodeURIComponent(workerId), ...(incarnationId ? { incarnation_id: incarnationId } : {}) },
      isWorkerNotFoundError,
    )
  }

  private async handleGetWorkerSubagentDetailApi(
    _req: IncomingMessage,
    res: ServerResponse,
    workerId: string,
    subagentId: string,
  ): Promise<void> {
    await this.proxyAgentRpc<{ worker_id: string; subagent_id: string }, { subagent: unknown }>(
      res,
      'get_worker_subagent_detail',
      { worker_id: decodeURIComponent(workerId), subagent_id: decodeURIComponent(subagentId) },
      isWorkerNotFoundError,
    )
  }

  private async handleGetWorkerSubagentTraceApi(
    _req: IncomingMessage,
    res: ServerResponse,
    workerId: string,
    subagentId: string,
    url: URL,
  ): Promise<void> {
    const cursor = url.searchParams.get('cursor') || undefined
    await this.proxyAgentRpc<
      { worker_id: string; subagent_id: string; cursor?: string },
      { events: unknown[]; next_cursor: string; unavailable_reason?: string }
    >(
      res,
      'get_worker_subagent_trace',
      {
        worker_id: decodeURIComponent(workerId),
        subagent_id: decodeURIComponent(subagentId),
        ...(cursor ? { cursor } : {}),
      },
      isWorkerNotFoundError,
    )
  }

  private async handleDeleteTaskApi(
    _req: IncomingMessage,
    res: ServerResponse,
    taskId: string,
  ): Promise<void> {
    try {
      const result = await this.handleDeleteTask({ task_id: taskId })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(result))
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const notFound = msg.includes('TASK_NOT_FOUND')
      const active = msg.includes('TASK_STILL_ACTIVE')
      const code = notFound ? 404 : active ? 409 : 500
      res.writeHead(code, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: msg }))
    }
  }


  private async handleListModulesApi(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const result = await this.rpcClient.callModuleManager<unknown, { modules: unknown[] }>(
        'list_modules',
        {},
        this.config.moduleId
      )
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(result))
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: msg }))
    }
  }

  private async handleGetModuleLogApi(
    _req: IncomingMessage,
    res: ServerResponse,
    moduleId: string,
    url: URL
  ): Promise<void> {
    try {
      const lines = parseInt(url.searchParams.get('tail') ?? '500', 10)
      const cappedLines = Math.min(Math.max(lines, 1), 5000)
      // MM 子进程日志统一在 ${DATA_DIR}/logs/<id>.log（见 crabot-core/index.ts spawn）
      const logsDir = getAdminLogsDir()
      const logFile = path.join(logsDir, `${moduleId}.log`)
      const content = await tailLogFile(logFile, cappedLines)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ module_id: moduleId, lines: cappedLines, content }))
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: msg }))
    }
  }

  // ============================================================================
  // Bg-entity admin REST API（Plan 3 Tasks 2+3）
  // ============================================================================

  private async handleListBgEntitiesApi(
    _req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    await this.proxyAgentRpc(res, 'list_bg_entities', {})
  }

  private async handleGetBgEntityLogApi(
    req: IncomingMessage,
    res: ServerResponse,
    entityId: string
  ): Promise<void> {
    const url = new URL(req.url ?? '', 'http://localhost')
    const fromOffset = parseInt(url.searchParams.get('from_offset') ?? '0', 10)
    const maxBytes = parseInt(url.searchParams.get('max_bytes') ?? '100000', 10)
    await this.proxyAgentRpc(
      res,
      'get_bg_entity_log',
      { entity_id: entityId, from_offset: fromOffset, max_bytes: maxBytes },
      (message) => message.includes('not found') || message.includes('Entity not found'),
    )
  }

  private async handleKillBgEntityApi(
    _req: IncomingMessage,
    res: ServerResponse,
    entityId: string
  ): Promise<void> {
    await this.proxyAgentRpc(res, 'kill_bg_entity', { entity_id: entityId })
  }

  private async handleGetActiveAgentConfigApi(
    _req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    try {
      // 返回存储的引用格式（provider_id + model_id），前端需要原始引用来渲染下拉框
      const config = this.agentManager.getConfig('crabot-agent')
      if (!config) {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Config not found' }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ config }))
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: msg }))
    }
  }

  private async handleUpdateActiveAgentConfigApi(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    try {
      const body = await this.readJsonBody<Omit<UpdateAgentConfigParams, 'instance_id'>>(req)

      // 防御性提取 model_config：只保留 provider_id + model_id
      const sanitizedBody = { ...body, instance_id: 'crabot-agent' } as UpdateAgentConfigParams
      if (body.model_config) {
        const sanitized: Record<string, import('./types.js').ModelSlotRef> = {}
        for (const [key, val] of Object.entries(body.model_config)) {
          if (val && val.provider_id && val.model_id) {
            sanitized[key] = { provider_id: val.provider_id, model_id: val.model_id }
          }
        }
        sanitizedBody.model_config = sanitized
      }
      // 防御性提取 thinking：只保留两个已知字段（语义校验见 validateAgentSlotThinking）
      if (body.thinking !== undefined) {
        const sanitizedThinking: Record<string, import('./types.js').SlotThinkingConfig> = {}
        for (const [key, cfg] of Object.entries(body.thinking ?? {})) {
          if (!cfg || typeof cfg !== 'object') continue
          const { thinking_level, thinking_custom } = cfg
          sanitizedThinking[key] = {
            ...(thinking_level !== undefined && { thinking_level }),
            ...(thinking_custom !== undefined && { thinking_custom }),
          }
        }
        sanitizedBody.thinking = sanitizedThinking
      }
      this.validateAgentSlotThinking(sanitizedBody)

      const config = await this.agentManager.updateConfig(sanitizedBody)
      this.publishAdminEvent('admin.agent_instance_config_updated', {
        instance_id: 'crabot-agent',
        config,
      })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ config }))
    } catch (error) {
      if (error instanceof Error) {
        res.writeHead(error.message.includes('not found') ? 404 : 400)
        res.end(JSON.stringify({ error: error.message }))
        return
      }
      throw error
    }
  }

  private async handleGetMemoryModulesApi(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    await this.resolveMemoryModules()
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ items: this.memoryModules }))
  }

  private async handleGetMemoryStatsApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const moduleId = url.searchParams.get('module_id') ?? undefined
    const port = await this.getMemoryPort(moduleId)
    const result = await this.callMemoryAsAdmin<Record<string, never>, unknown>(
      req, port, 'get_stats', {}
    )
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(result))
  }

  private async handleSearchShortTermApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const moduleId = url.searchParams.get('module_id') ?? undefined
    const q = url.searchParams.get('q') ?? undefined
    const limit = parseInt(url.searchParams.get('limit') ?? '20', 10)
    const friendId = url.searchParams.get('friend_id') ?? undefined
    const accessibleScopes = this.parseAccessibleScopes(url)
    const port = await this.getMemoryPort(moduleId)
    const result = await this.callMemoryAsAdmin<{
      query?: string
      limit: number
      filter?: { refs?: Record<string, string> }
      accessible_scopes?: string[]
    }, unknown>(
      req, port,
      'search_short_term',
      {
        query: q,
        limit,
        ...(friendId ? { filter: { refs: { friend_id: friendId } } } : {}),
        ...(accessibleScopes ? { accessible_scopes: accessibleScopes } : {}),
      }
    )
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(result))
  }

  private async handleGetMemoryApi(req: IncomingMessage, res: ServerResponse, url: URL, memoryId: string): Promise<void> {
    const moduleId = url.searchParams.get('module_id') ?? undefined
    const port = await this.getMemoryPort(moduleId)
    const result = await this.callMemoryAsAdmin<{ id: string }, unknown>(
      req, port, 'get_memory', { id: memoryId }
    )
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(result))
  }

  private async handleListSceneProfilesByMemoryApi(req: IncomingMessage, res: ServerResponse, url: URL, memoryId: string): Promise<void> {
    const moduleId = url.searchParams.get('module_id') ?? undefined
    const port = await this.getMemoryPort(moduleId)
    const result = await this.callMemoryAsAdmin<{ memory_id: string }, unknown>(
      req, port,
      'list_scene_profiles_by_memory',
      { memory_id: memoryId },
    )
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(result))
  }

  private parseAccessibleScopes(url: URL): string[] | undefined {
    const candidates = [
      ...url.searchParams.getAll('accessible_scope'),
      ...(url.searchParams.get('accessible_scopes')?.split(',') ?? []),
    ]

    const scopes = candidates
      .map((scope) => scope.trim())
      .filter(Boolean)

    if (scopes.length === 0) {
      return undefined
    }

    const validScopePattern = /^[A-Za-z0-9:_./-]+$/
    const invalidScope = scopes.find((scope) => !validScopePattern.test(scope))
    if (invalidScope) {
      throw new Error(`Invalid accessible_scope: ${invalidScope}`)
    }

    return scopes
  }

  private async handleDeleteMemoryApi(req: IncomingMessage, res: ServerResponse, url: URL, memoryId: string): Promise<void> {
    const moduleId = url.searchParams.get('module_id') ?? undefined
    const port = await this.getMemoryPort(moduleId)
    const result = await this.callMemoryAsAdmin<{ id: string }, unknown>(
      req, port, 'delete_memory', { id: memoryId }
    )
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(result))
  }

  private async handleListSceneProfilesApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const moduleId = url.searchParams.get('module_id') ?? undefined
    const sceneType = url.searchParams.get('scene_type') ?? undefined
    const limit = parseInt(url.searchParams.get('limit') ?? '100', 10)
    const offset = parseInt(url.searchParams.get('offset') ?? '0', 10)
    const port = await this.getMemoryPort(moduleId)
    const params: { scene_type?: string; limit: number; offset: number } = { limit, offset }
    if (sceneType) params.scene_type = sceneType
    const result = await this.callMemoryAsAdmin<typeof params, unknown>(
      req, port, 'list_scene_profiles', params
    )
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(result))
  }

  private async handleGetSceneProfileApi(req: IncomingMessage, res: ServerResponse, url: URL, key: string): Promise<void> {
    const moduleId = url.searchParams.get('module_id') ?? undefined
    const scene = parseSceneKey(key)
    const port = await this.getMemoryPort(moduleId)
    const result = await this.callMemoryAsAdmin<{ scene: SceneIdentity }, unknown>(
      req, port, 'get_scene_profile', { scene }
    )
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(result))
  }

  private async handlePatchSceneProfileApi(req: IncomingMessage, res: ServerResponse, url: URL, key: string): Promise<void> {
    const moduleId = url.searchParams.get('module_id') ?? undefined
    const scene = parseSceneKey(key)
    const body = await this.readJsonBody<{
      label?: string
      content?: string
      source_memory_ids?: string[]
    }>(req)

    const port = await this.getMemoryPort(moduleId)

    // 先取现有画像
    const getResult = await this.callMemoryAsAdmin<
      { scene: SceneIdentity },
      { profile: { scene: SceneIdentity; label: string; content: string; created_at: string; updated_at: string; last_declared_at?: string | null; source_memory_ids?: string[] | null } | null }
    >(req, port, 'get_scene_profile', { scene })

    const now = new Date().toISOString()
    const existing = getResult.profile
    const nextLabel = normalizeSceneProfileTextField(
      body.label,
      existing?.label ?? defaultSceneProfileLabel(scene),
    )
    const nextContent = body.content === undefined
      ? (existing?.content ?? '')
      : body.content.trim()

    if (!nextContent) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Scene profile content cannot be empty' }))
      return
    }

    const upsertParams = {
      scene,
      label: nextLabel,
      content: nextContent,
      source_memory_ids: body.source_memory_ids ?? existing?.source_memory_ids ?? undefined,
      created_at: existing?.created_at ?? now,
      updated_at: now,
      last_declared_at: existing?.last_declared_at ?? null,
    }

    const result = await this.callMemoryAsAdmin<typeof upsertParams, unknown>(
      req, port, 'upsert_scene_profile', upsertParams
    )
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(result))
  }

  private async handleDeleteSceneProfileApi(req: IncomingMessage, res: ServerResponse, url: URL, key: string): Promise<void> {
    const moduleId = url.searchParams.get('module_id') ?? undefined
    const scene = parseSceneKey(key)
    const port = await this.getMemoryPort(moduleId)
    const result = await this.callMemoryAsAdmin<{ scene: SceneIdentity }, unknown>(
      req, port, 'delete_scene_profile', { scene }
    )
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(result))
  }

  private async resolveAgentPort(): Promise<void> {
    try {
      const agentModules = await this.rpcClient.resolve(
        { module_id: 'crabot-agent' },
        this.config.moduleId
      )
      if (agentModules.length > 0) {
        this.agentPort = agentModules[0].port
      }
    } catch (error) {
      throw error
    }
  }

  // ============================================================================
  // 备份导出 API 处理方法
  // ============================================================================

  private async handleBackupOptionsApi(res: ServerResponse): Promise<void> {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ categories: BACKUP_CATEGORIES, defaults: DEFAULT_CATEGORIES }))
  }

  // ============================================================================
  // 备份导入 API 处理方法（Crabot 原生备份；OpenClaw 备份由 overview 分流回旧入口）
  // ============================================================================

  /**
   * POST /api/backup/import/overview — 流式接收上传的 .tar.gz，暂存后读 manifest.json 判定来源：
   *   - Crabot 备份且 manifest 合法 → { product:'crabot', staged_id, categories }
   *   - OpenClaw 备份（product 非 crabot）→ { product:'openclaw' }（前端转去 /api/openclaw-import/*）
   *   - manifest 缺失 / 损坏 → 400 中文错误
   */
  private async handleBackupImportOverviewApi(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const store = this.openclawImportStore!
    const { token, path: tmpFile } = store.stage()
    try {
      await pipeline(req, createWriteStream(tmpFile))
      const manifestText = await readArchiveTextFile(tmpFile, 'manifest.json')
      if (manifestText === null) {
        await store.discard(token)
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: '备份归档缺少 manifest.json，不是有效的 Crabot 备份' }))
        return
      }
      let raw: unknown
      try {
        raw = JSON.parse(manifestText)
      } catch {
        await store.discard(token)
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'manifest.json 解析失败，备份可能已损坏' }))
        return
      }
      // 非 Crabot 备份（典型为 OpenClaw 备份）：保留暂存交给 OpenClaw 旧入口处理由前端发起，
      // 这里直接丢弃本次暂存（OpenClaw 流程会重新上传 parse），只回报 product 让前端分流。
      if ((raw as { product?: unknown }).product !== 'crabot') {
        await store.discard(token)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ product: 'openclaw' }))
        return
      }
      const validation = validateBackupManifest(raw)
      if (!validation.ok) {
        await store.discard(token)
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: validation.error }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ product: 'crabot', staged_id: token, categories: validation.categories }))
    } catch (err) {
      await store.discard(token)
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : '解析备份失败' }))
    }
  }

  /**
   * POST /api/backup/import/execute — body { staged_id, categories, on_conflict }。
   * 接线 ImportDeps（onConflict 绑进闭包）→ runCrabotImport → 返回汇总；用后即焚暂存归档。
   */
  private async handleBackupImportExecuteApi(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const store = this.openclawImportStore!
    let activeToken: string | undefined
    try {
      const body = await this.readJsonBody<{
        staged_id: string
        categories: string[]
        on_conflict: OnConflict
      }>(req)
      const archivePath = store.resolve(body.staged_id)
      if (!archivePath) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: '上传 token 已失效，请重新上传备份' }))
        return
      }
      activeToken = body.staged_id
      const onConflict: OnConflict = body.on_conflict === 'overwrite' ? 'overwrite' : 'skip'
      const categories = (body.categories ?? []).filter((c): c is BackupCategory =>
        (BACKUP_CATEGORIES as readonly string[]).includes(c))

      if (categories.includes('memory')) await this.requireHumanMemoryBearer(req)
      const deps = this.buildCrabotImportDeps(archivePath, onConflict, req)
      const summary = await runCrabotImport({ archivePath, categories, onConflict, deps })

      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(summary))
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : '导入失败' }))
    } finally {
      if (activeToken) await store.discard(activeToken)
    }
  }

  /**
   * 把 onConflict 绑进闭包，组装 runCrabotImport 所需的 ImportDeps。
   * provider/mcp/subagent/template/channel 走各 manager 的 upsertById（Phase B）；
   * friend/task/sessionConfig/schedule 直接对 this.<Map> 单条 upsert（finalize 时 saveData 落盘）。
   */
  private buildCrabotImportDeps(archivePath: string, onConflict: OnConflict, req: IncomingMessage): ImportDeps {
    return {
      upsertProvider: async (r) => this.modelProviderManager.upsertById(r as ModelProvider, onConflict),
      upsertMcp: async (r) => this.mcpServerManager.upsertById(r as MCPServerRegistryEntry, onConflict),
      upsertSubagent: async (r) => this.subAgentManager.upsertById(r as SubAgentRegistryEntry, onConflict),
      upsertTemplate: async (r) => this.commitPermissionChange(() => this.mutatePermissionTemplates(manager => manager.upsertById(r as PermissionTemplate, onConflict))),
      upsertChannel: async (r) => {
        const inst = r as ChannelInstance
        const cfgText = await readArchiveTextFile(
          archivePath,
          `payload/channels/channel-configs/${inst.id}.json`,
        )
        const config = cfgText ? (JSON.parse(cfgText) as Record<string, string>) : null
        return this.channelManager.upsertInstanceById(inst, config, onConflict)
      },
      upsertFriend: async (r) => this.upsertImportedRecord(this.friends as Map<string, { id: string }>, r as { id: string }, onConflict),
      upsertFriendPermission: async (raw) => {
        const [record] = parseFriendPermissionRecords([raw])
        const friend = this.friends.get(record.friend_id)
        if (!friend) throw new RpcError('NOT_FOUND', '好友不存在，未导入权限')
        if (friend.permission === 'master') return 'skipped'
        const exists = this.friendPermissionConfigs.has(friend.id) || this.friendStorageOverrides.has(friend.id)
        if (exists && onConflict === 'skip') return 'skipped'
        if (record.config) {
          this.friendPermissionConfigs.set(friend.id, this.normalizeFriendPermissionConfig(friend, record.config))
          this.friendStorageOverrides.delete(friend.id)
        } else {
          this.friendPermissionConfigs.delete(friend.id)
          this.friendStorageOverrides.set(friend.id, record.storage_override)
        }
        return exists ? 'overwritten' : 'imported'
      },
      upsertTask: async (r) => this.upsertImportedRecord(this.tasks as unknown as Map<string, { id: string }>, r as { id: string }, onConflict),
      upsertSessionConfig: async (r) => {
        const entry = parseGroupSessionConfigRecord(r)
        if (!entry) {
          await quarantineGroupSessionConfigs(this.sessionConfigsFilePath, [r], 'import')
          return 'skipped'
        }
        await this.resolvePermissionTarget({ ...entry, session_type: 'group' })
        if (!this.permissionTemplateManager.get(entry.config.template_id ?? 'group_default')) throw new RpcError('INVALID_PARAMS', 'Permission template not found')
        const key = groupSessionConfigKey(entry.channel_id, entry.session_id)
        const exists = this.sessionConfigs.has(key)
        if (exists && onConflict === 'skip') return 'skipped'
        await this.persistGroupSessionConfig(entry, entry.config)
        return exists ? 'overwritten' : 'imported'
      },
      validateAgentPayload: (archivePath2) => this.validateAgentImportPayload(archivePath2),
      applyCoreAgentConfig: async (raw, oc) => this.applyCoreAgentConfigFromImport(raw, oc),
      applyLegacyArchiveRows: async (rows, oc) => this.applyLegacyArchiveRowsFromImport(rows, oc),
      upsertSchedule: async (r) => {
        const sched = r as Schedule
        if (shouldDisableOnImport(sched, Date.now())) sched.enabled = false
        const exists = this.schedules.has(sched.id)
        if (exists && onConflict === 'skip') return 'skipped'
        this.schedules.set(sched.id, sched)
        // update = remove+add，幂等地重建定时器（覆盖已有 id 时不留重复 timer）。
        if (sched.enabled) this.scheduleEngine.update(sched.id, sched)
        else this.scheduleEngine.remove(sched.id)
        return exists ? 'overwritten' : 'imported'
      },
      importSkills: async (archivePath2, oc) => this.importSkillsFromArchive(archivePath2, oc),
      importMemory: async (archivePath2, oc) => this.importMemoryFromArchive(req, archivePath2, oc),
      finalize: async () => {
        await this.saveData()
        await this.saveTasks()
        this.triggerPushAfter('crabot import')
      },
    }
  }

  /**
   * P6-D §3.18.1 全包 preflight（纯读+校验，零写入）：
   * - 旧 live non-core Agent payload → ADMIN_BACKUP_NON_CORE_AGENT_UNSUPPORTED
   * - exact core config：instance_id/slot key 校验
   * - 新格式 archive：同 id 不同 canonical payload → ADMIN_BACKUP_LEGACY_ARCHIVE_CONFLICT
   */
  private async validateAgentImportPayload(archivePath: string): Promise<{ coreConfigRaw: Record<string, unknown> | null; archiveRows: unknown[] }> {
    const legacyImpls = await readJsonArrayFromArchive(archivePath, 'payload/config/agent-implementations.json')
    const legacyInstances = await readJsonArrayFromArchive(archivePath, 'payload/config/agent-instances.json')
    const nonCore = legacyInstances.filter((row: unknown) => (row as { id?: string }).id !== 'crabot-agent')
    if (legacyImpls.length > 0 || nonCore.length > 0) {
      throw new ImportPreflightRejected(
        'ADMIN_BACKUP_NON_CORE_AGENT_UNSUPPORTED',
        `旧 live Agent payload 不再支持导入（implementations=${legacyImpls.length}, non-core instances=${nonCore.length}）；请先在旧版本隔离恢复并运行 startup archive migration，再导出新格式 archive`,
      )
    }
    let coreConfigRaw: Record<string, unknown> | null = null
    const coreText = await readArchiveTextFile(archivePath, 'payload/config/agent-configs/crabot-agent.json')
    if (coreText) {
      const raw = JSON.parse(coreText) as Record<string, unknown>
      if (raw.instance_id !== 'crabot-agent') {
        throw new ImportPreflightRejected('ADMIN_BACKUP_NON_CORE_AGENT_UNSUPPORTED', 'agent-configs/crabot-agent.json 的 instance_id 不是 crabot-agent')
      }
      // 2026-08 槽位收敛：旧备份含 vision/manager key 时 fail-loud 拒绝导入（与 update REST 400 契约一致），
      // 用户需手动清理归档中的 model_config 后重试。
      const allowed = new Set(['powerful', 'cost_effective'])
      const badKey = Object.keys((raw.model_config ?? {}) as Record<string, unknown>).find((k) => !allowed.has(k))
      if (badKey) {
        throw new ImportPreflightRejected('ADMIN_BACKUP_NON_CORE_AGENT_UNSUPPORTED', `core config 含未知 model slot key: ${badKey}`)
      }
      coreConfigRaw = raw
    }
    const archiveText = await readArchiveTextFile(archivePath, 'payload/config/legacy-agent-archive.json')
    let archiveRows: unknown[] = []
    if (archiveText) {
      const rows = JSON.parse(archiveText) as unknown[]
      if (!Array.isArray(rows)) throw new ImportPreflightRejected('ADMIN_BACKUP_LEGACY_ARCHIVE_CONFLICT', 'legacy-agent-archive.json 不是数组')
      const existingRaw = new Map<string, unknown>()
      for (const record of await this.legacyArchiveStore.readRawRecords()) {
        existingRaw.set(record.archive_id, record.raw ?? null)
      }
      for (const row of rows) {
        const r = row as Record<string, unknown>
        if (typeof r.archive_id !== 'string' || typeof r.source_kind !== 'string' || typeof r.source_id !== 'string') {
          throw new ImportPreflightRejected('ADMIN_BACKUP_LEGACY_ARCHIVE_CONFLICT', 'archive record 缺少 archive_id/source_kind/source_id')
        }
        const old = existingRaw.get(r.archive_id)
        if (old !== undefined && canonicalizeJson(old) !== canonicalizeJson(r.raw ?? null)) {
          throw new ImportPreflightRejected('ADMIN_BACKUP_LEGACY_ARCHIVE_CONFLICT', `archive payload 冲突: ${r.archive_id}`)
        }
      }
      archiveRows = rows
    }
    return { coreConfigRaw, archiveRows }
  }

  /** validate 通过后：exact core config 只进 CoreAgentConfigStore。 */
  private async applyCoreAgentConfigFromImport(raw: Record<string, unknown>, onConflict: OnConflict): Promise<ImportItemResult[]> {
    const existing = this.agentManager.getConfig('crabot-agent')
    if (existing && onConflict === 'skip') return [{ kind: 'agent-config', id: 'crabot-agent', status: 'skipped' }]
    await this.agentManager.updateConfig({
      instance_id: 'crabot-agent',
      ...(typeof raw.system_prompt === 'string' ? { system_prompt: raw.system_prompt } : {}),
      model_config: (raw.model_config ?? {}) as UpdateAgentConfigParams['model_config'],
      ...(Array.isArray(raw.mcp_server_ids) ? { mcp_server_ids: raw.mcp_server_ids as string[] } : {}),
      ...(Array.isArray(raw.skill_ids) ? { skill_ids: raw.skill_ids as string[] } : {}),
      ...(typeof raw.max_iterations === 'number' ? { max_iterations: raw.max_iterations } : {}),
      ...(typeof raw.tools_readonly === 'boolean' ? { tools_readonly: raw.tools_readonly } : {}),
      ...(typeof raw.timezone === 'string' ? { timezone: raw.timezone } : {}),
      ...(raw.extra && typeof raw.extra === 'object' ? { extra: raw.extra as Record<string, unknown> } : {}),
    })
    return [{ kind: 'agent-config', id: 'crabot-agent', status: existing ? 'overwritten' : 'imported' }]
  }

  /** validate 通过后：archive record 幂等恢复到 archive-only store。 */
  private async applyLegacyArchiveRowsFromImport(rows: unknown[], _onConflict: OnConflict): Promise<ImportItemResult[]> {
    const existingIds = new Set((await this.legacyArchiveStore.readRawRecords()).map((r) => r.archive_id))
    const sources = (rows as Array<Record<string, unknown>>).map((r) => ({
      source_kind: r.source_kind as 'agent_implementation' | 'agent_instance' | 'agent_config' | 'installed_package',
      source_id: r.source_id as string,
      raw: r.raw,
    }))
    await this.cutoverStore.archive(sources)
    return (rows as Array<Record<string, unknown>>).map((r) => ({
      kind: 'legacy-agent-archive',
      id: r.archive_id as string,
      status: existingIds.has(r.archive_id as string) ? 'overwritten' : 'imported',
    }))
  }

  /**
   * 对内存 Map 做单条按 id 归并：exists+skip → 'skipped'；否则 set，返回 'overwritten' / 'imported'。
   * 落盘交给 finalize 的 saveData/saveTasks。
   */
  private upsertImportedRecord<T extends { id: string }>(
    map: Map<string, T>,
    record: T,
    onConflict: OnConflict,
  ): ImportStatus {
    const exists = map.has(record.id)
    if (exists && onConflict === 'skip') return 'skipped'
    map.set(record.id, record)
    return exists ? 'overwritten' : 'imported'
  }


  /**
   * 解归档内 payload/skills/skills/<name> 各子目录到临时 dir，逐个 importFromLocalPath。
   * onConflict='skip' 时遇重名 skill 抛 DuplicateSkillError → 记 'skipped'。
   */
  private async importSkillsFromArchive(
    archivePath: string,
    onConflict: OnConflict,
  ): Promise<ImportItemResult[]> {
    const results: ImportItemResult[] = []
    const entries = await listArchiveEntries(archivePath)
    const prefix = 'payload/skills/skills/'
    // 收集顶层 skill 目录名（prefix 之后的第一段）。
    const skillNames = new Set<string>()
    for (const entry of entries) {
      if (!entry.startsWith(prefix)) continue
      const rest = entry.slice(prefix.length)
      const name = rest.split('/')[0]
      if (name) skillNames.add(name)
    }
    if (skillNames.size === 0) return results

    const workRoot = path.join(os.tmpdir(), `crabot-import-skills-${crypto.randomUUID()}`)
    try {
      for (const name of skillNames) {
        const destDir = path.join(workRoot, name)
        try {
          await extractArchiveSubtree(archivePath, `${prefix}${name}`, destDir)
          const { was_overwrite } = await this.skillManager.importFromLocalPath(
            destDir,
            onConflict === 'overwrite',
          )
          results.push({ kind: 'skill', id: name, status: was_overwrite ? 'overwritten' : 'imported' })
        } catch (err) {
          if (err instanceof DuplicateSkillError) {
            results.push({ kind: 'skill', id: name, status: 'skipped' })
          } else {
            results.push({ kind: 'skill', id: name, status: 'failed', reason: String(err) })
          }
        }
      }
    } finally {
      await fs.rm(workRoot, { recursive: true, force: true }).catch(() => undefined)
    }
    return results
  }

  /**
   * 导入记忆：长期 payload/memory/long_term/<status>/<type>/<id>.md → RPC import_long_term；
   * 短期 payload/memory/short_term.json → RPC import_memories。
   * onConflict='overwrite' → mode='replace'；否则 mode='merge'。
   */
  private async importMemoryFromArchive(
    req: IncomingMessage,
    archivePath: string,
    onConflict: OnConflict,
  ): Promise<ImportItemResult[]> {
    await this.requireHumanMemoryBearer(req)
    const results: ImportItemResult[] = []
    const mode = onConflict === 'overwrite' ? 'replace' : 'merge'
    const memoryPort = await this.getMemoryPort()

    // 长期记忆：只取顶层 entry（status/type/id.md），跳过 *.versions/ 版本旁路。
    const entries = await listArchiveEntries(archivePath)
    const ltPrefix = 'payload/memory/long_term/'
    const ltEntries: Array<{ status: string; markdown: string }> = []
    for (const entry of entries) {
      if (!entry.startsWith(ltPrefix) || !entry.endsWith('.md')) continue
      if (entry.includes('.versions/')) continue
      const segs = entry.split('/')
      // payload / memory / long_term / <status> / <type> / <id>.md = 6 段
      if (segs.length !== 6) continue
      const status = segs[3]
      const markdown = await readArchiveTextFile(archivePath, entry)
      if (markdown !== null) ltEntries.push({ status, markdown })
    }
    if (ltEntries.length > 0) {
      try {
        const res = await this.callMemoryAsAdmin<
          { entries: Array<{ status: string; markdown: string }>; mode: string },
          { imported: number; skipped: number; overwritten: number }
        >(req, memoryPort, 'import_long_term', { entries: ltEntries, mode })
        results.push({ kind: 'memory', id: 'long_term', status: 'imported',
          reason: `imported=${res.imported} skipped=${res.skipped} overwritten=${res.overwritten}` })
      } catch (err) {
        results.push({ kind: 'memory', id: 'long_term', status: 'failed', reason: String(err) })
      }
    }

    // 短期记忆：整份 short_term.json 作为 export_memories 的 data 喂回 import_memories。
    const shortText = await readArchiveTextFile(archivePath, 'payload/memory/short_term.json')
    if (shortText !== null) {
      try {
        const data = JSON.parse(shortText)
        await this.callMemoryAsAdmin<{ data: unknown; mode: string }, unknown>(
          req, memoryPort, 'import_memories', { data, mode },
        )
        results.push({ kind: 'memory', id: 'short_term', status: 'imported' })
      } catch (err) {
        results.push({ kind: 'memory', id: 'short_term', status: 'failed', reason: String(err) })
      }
    }
    return results
  }

  private async handleBackupExportApi(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<void> {
    const requested = (url.searchParams.get('categories') ?? '').split(',').filter(Boolean)
    const categories = requested.filter((c): c is BackupCategory =>
      (BACKUP_CATEGORIES as readonly string[]).includes(c)) as BackupCategory[]
    const includeSecrets = url.searchParams.get('includeSecrets') === 'true'

    if (categories.length === 0) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: '至少选择一个类别' }))
      return
    }

    if (categories.includes('memory')) await this.requireHumanMemoryBearer(req)

    const ts = new Date().toISOString().replace(/[:.]/g, '-')
    const outPath = path.join(os.tmpdir(), `crabot-backup-${ts}.tar.gz`)
    const stagingRoot = path.join(os.tmpdir(), `crabot-backup-staging-${ts}`)
    try {
      const memoryDataDir = path.join(this.adminConfig.data_dir, '..', 'memory')
      let exportShortTermMemory: (() => Promise<unknown>) | undefined
      if (categories.includes('memory')) {
        exportShortTermMemory = async () => {
          const memoryPort = await this.getMemoryPort()
          return this.callMemoryAsAdmin(req, memoryPort, 'export_memories', {})
        }
      }
      await exportArchive({
        selection: { categories, includeSecrets },
        outPath,
        stagingRoot,
        runtimeVersion: process.env.CRABOT_VERSION ?? 'dev',
        createdAt: new Date().toISOString(),
        deps: {
          adminDataDir: this.adminConfig.data_dir,
          memoryDataDir,
          exportShortTermMemory,
        },
      })
      const { size } = await fs.stat(outPath)
      res.writeHead(200, {
        'Content-Type': 'application/gzip',
        'Content-Disposition': `attachment; filename="crabot-backup-${ts}.tar.gz"`,
        'Content-Length': String(size),
      })
      // 真流式：从磁盘直接 pipe 到响应，避免把整份归档读进 admin 进程内存
      await pipeline(createReadStream(outPath), res)
    } catch (err) {
      console.error('[Backup] 导出失败:', err)
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: '导出失败' }))
      }
    } finally {
      await fs.rm(outPath, { force: true })
      await fs.rm(stagingRoot, { recursive: true, force: true })
    }
  }

  // ============================================================================
  // 自我认知与自我管理服务实现（2026-12-03）
  // ============================================================================

  private resolveMcpServerByRef(ref: string): MCPServerRegistryEntry {
    const trimmed = typeof ref === 'string' ? ref.trim() : ''
    if (!trimmed) throw new RpcError('INVALID_PARAMS', 'MCP ref 必填')
    const direct = this.mcpServerManager.get(trimmed)
    if (direct) return direct
    if (this.mcpServerManager.hasRetiredId(trimmed)) throw new RpcError('NOT_FOUND', `MCP Server not found: ${trimmed}`)
    const all = this.mcpServerManager.list()
    const exact = all.filter((s) => s.name === trimmed)
    if (exact.length === 1) return exact[0]
    const lower = trimmed.toLowerCase()
    const ci = all.filter((s) => s.name.toLowerCase() === lower)
    if (ci.length === 1) return ci[0]
    if (ci.length > 1) throw new RpcError('INVALID_PARAMS', `MCP 名称 "${trimmed}" 匹配多条记录，请使用精确 ID`)
    throw new RpcError('NOT_FOUND', `MCP Server not found: ${trimmed}`)
  }

  private resolveSkillByRef(ref: string): SkillRegistryEntry {
    const trimmed = typeof ref === 'string' ? ref.trim() : ''
    if (!trimmed) throw new RpcError('INVALID_PARAMS', 'Skill ref 必填')
    const direct = this.skillManager.get(trimmed)
    const resolveMatch = (entry: SkillRegistryEntry): SkillRegistryEntry => {
      if (isRetiredNonAgentSkill(entry.name)) {
        throw new RpcError('FORBIDDEN', `Skill "${entry.name}" 已退役且不作为 Agent Skill 管理`)
      }
      return entry
    }
    if (direct) return resolveMatch(direct)
    const active = this.skillManager.list().filter((s) => !isRetiredNonAgentSkill(s.name))
    const exact = active.filter((s) => s.name === trimmed)
    if (exact.length === 1) return exact[0]
    const lower = trimmed.toLowerCase()
    const ci = active.filter((s) => s.name.toLowerCase() === lower)
    if (ci.length === 1) return ci[0]
    if (ci.length > 1) throw new RpcError('INVALID_PARAMS', `Skill 名称 "${trimmed}" 匹配多条记录，请使用精确 ID`)
    const retired = this.skillManager.list().find((s) => isRetiredNonAgentSkill(s.name) && s.name.toLowerCase() === lower)
    if (retired) throw new RpcError('FORBIDDEN', `Skill "${retired.name}" 已退役且不作为 Agent Skill 管理`)
    throw new RpcError('NOT_FOUND', `Skill not found: ${trimmed}`)
  }

  private mergeRecordPatch(
    existing: Record<string, string> | undefined,
    replacement: Record<string, string> | undefined,
    setPatch: Record<string, string> | undefined,
    unsetKeys: readonly string[] | undefined,
  ): Record<string, string> | undefined {
    if (replacement === undefined && setPatch === undefined && (!unsetKeys || unsetKeys.length === 0)) {
      return existing
    }
    const merged: Record<string, string> = replacement !== undefined ? { ...replacement } : { ...(existing ?? {}) }
    for (const key of unsetKeys ?? []) delete merged[key]
    if (setPatch) {
      for (const [k, v] of Object.entries(setPatch)) merged[k] = v
    }
    return Object.keys(merged).length > 0 ? merged : undefined
  }

  private async handleGetSystemHealth(): Promise<SystemHealthSummary> {
    let moduleManagerAvailable = true
    const warnings: string[] = []
    let modules: Array<{ module_id: string; module_type: string; status: string; port?: number }> = []
    try {
      const mmResult = await this.rpcClient.callModuleManager<
        Record<string, never>,
        { modules: Array<{ module_id: string; module_type: string; status: string; port?: number }> }
      >('list_modules', {}, this.config.moduleId)
      modules = (mmResult.modules ?? []).map((m) => ({
        module_id: m.module_id,
        module_type: m.module_type,
        status: m.status,
        ...(typeof m.port === 'number' ? { port: m.port } : {}),
      }))
    } catch (error) {
      moduleManagerAvailable = false
      warnings.push(`Module Manager 暂不可用: ${maskTextSecrets(error instanceof Error ? error.message : String(error))}`)
    }

    let configRevision: number | null = null
    try {
      configRevision = (await this.configMutationCoordinator.current())?.revision ?? null
    } catch {
      warnings.push('配置修订版本号暂不可读取')
    }

    const channels = this.channelManager.listInstances({ page: 1, page_size: 100 }).items.map((c) => ({
      id: c.id,
      name: c.name,
      platform: c.platform,
      auto_start: Boolean(c.auto_start),
      module_registered: Boolean(c.module_registered),
    }))
    const mcpServers = this.mcpServerManager.list()
    const skills = this.skillManager.list().filter((s) => !isRetiredNonAgentSkill(s.name))
    const hasErrorModule = modules.some((m) => m.status === 'error' || m.status === 'stopped')

    return {
      status: !moduleManagerAvailable || hasErrorModule ? 'degraded' : 'healthy',
      checked_at: generateTimestamp(),
      config_revision: configRevision,
      module_manager_available: moduleManagerAvailable,
      modules,
      channels,
      counts: {
        mcp_servers_total: mcpServers.length,
        mcp_servers_enabled: mcpServers.filter((s) => s.enabled).length,
        skills_total: skills.length,
        skills_enabled: skills.filter((s) => s.enabled).length,
        providers_total: this.modelProviderManager.listProviders().length,
        schedules_total: this.schedules.size,
        friends_total: this.friends.size,
        permission_templates_total: this.permissionTemplateManager.list().length,
      },
      ...(warnings.length > 0 ? { warnings } : {}),
    }
  }

  private async handleInspectMcpServers(params: { ref?: string } = {}): Promise<{
    items?: MaskedMCPServerView[]
    server?: MaskedMCPServerView
  }> {
    if (params.ref) {
      const entry = this.resolveMcpServerByRef(params.ref)
      return { server: toMaskedMcpServerView(entry) }
    }
    return {
      items: this.mcpServerManager.list().map(toMaskedMcpServerView),
    }
  }

  private async handleInspectSkills(params: { ref?: string; include_content?: boolean } = {}): Promise<{
    items?: MaskedSkillView[]
    skill?: MaskedSkillView | MaskedSkillDetailView
  }> {
    if (params.ref) {
      const entry = this.resolveSkillByRef(params.ref)
      if (params.include_content) {
        const restEntry = await this.skillManager.toRestEntry(entry)
        return { skill: toMaskedSkillView(entry, restEntry.content) }
      }
      return { skill: toMaskedSkillView(entry) }
    }
    const items = this.skillManager
      .list()
      .filter((s) => !isRetiredNonAgentSkill(s.name))
      .map((s) => toMaskedSkillView(s))
    return { items }
  }

  private matchRefByIdOrName<T extends { id: string; name?: string; display_name?: string }>(items: readonly T[], ref: string): T {
    const trimmed = ref.trim()
    const direct = items.find((item) => item.id === trimmed)
    if (direct) return direct
    const lower = trimmed.toLowerCase()
    const ci = items.filter((item) => (item.name ?? item.display_name ?? '').toLowerCase() === lower)
    if (ci.length === 1) return ci[0]
    if (ci.length > 1) throw new RpcError('INVALID_PARAMS', `名称 "${trimmed}" 匹配多条记录，请使用精确 ID`)
    throw new RpcError('NOT_FOUND', `Not found: ${trimmed}`)
  }

  private async handleInspectDomainSummary(params: {
    domain: 'provider' | 'agent' | 'channel' | 'friend' | 'permission'
    ref?: string
  }): Promise<{ domain: string; items?: unknown[]; item?: unknown }> {
    const { domain, ref } = params
    switch (domain) {
      case 'provider': {
        const providers = this.modelProviderManager.listProviders().map((p) => this.sanitizeProviderForApi(p) as { id: string; name?: string })
        if (ref) return { domain, item: maskDomainSummary(this.matchRefByIdOrName(providers, ref)) }
        return { domain, items: providers.map((p) => maskDomainSummary(p)) }
      }
      case 'agent': {
        const core = this.agentManager.getInstance('crabot-agent')
        if (ref && ref.trim() !== 'crabot-agent' && ref.trim().toLowerCase() !== (core?.name?.toLowerCase() ?? '')) {
          throw new RpcError('NOT_FOUND', `Agent instance not found: ${ref}`)
        }
        const stored = this.agentManager.getConfig('crabot-agent')
        const summary = {
          instance: core ? { id: core.id, name: core.name, implementation_id: core.implementation_id, module_registered: core.module_registered } : null,
          model_slots: stored?.model_config ?? {},
          thinking: stored?.thinking ?? null,
          global_defaults: this.modelProviderManager.getGlobalConfig(),
          proxy: this.modelProviderManager.getProxyConfig(),
        }
        return ref ? { domain, item: maskDomainSummary(summary) } : { domain, items: [maskDomainSummary(summary)] }
      }
      case 'channel': {
        const channels = this.channelManager.listInstances({ page: 1, page_size: 100 }).items
        if (ref) return { domain, item: maskDomainSummary(this.matchRefByIdOrName(channels, ref)) }
        return { domain, items: channels.map((c) => maskDomainSummary(c)) }
      }
      case 'friend': {
        const friends = Array.from(this.friends.values())
        if (ref) return { domain, item: maskDomainSummary(this.matchRefByIdOrName(friends, ref)) }
        return { domain, items: friends.map((f) => maskDomainSummary(f)) }
      }
      case 'permission': {
        const templates = this.permissionTemplateManager.list()
        if (ref) return { domain, item: maskDomainSummary(this.matchRefByIdOrName(templates, ref)) }
        return { domain, items: templates.map((t) => maskDomainSummary(t)) }
      }
      default:
        throw new RpcError('INVALID_PARAMS', `Unsupported domain summary: ${String(domain)}`)
    }
  }

  private async handleCreateMcpServerSelfMgmt(params: {
    name: string
    transport?: 'stdio' | 'streamable-http' | 'sse'
    command?: string
    args?: string[]
    env?: Record<string, string>
    url?: string
    headers?: Record<string, string>
    description?: string
    managed_runtime?: 'python' | 'node' | null
    actor?: string
  }): Promise<{ server: MaskedMCPServerView; undo_id: string }> {
    const name = typeof params.name === 'string' ? params.name.trim() : ''
    if (!name) throw new RpcError('INVALID_PARAMS', 'MCP name 必填')
    if (this.mcpServerManager.list().some((s) => s.name === name)) {
      throw new RpcError('ADMIN_MCP_SERVER_NAME_EXISTS', `MCP Server "${name}" 已存在`)
    }
    const created = await this.mcpServerManager.create({ ...params, name })
    const undo = await this.selfManagementService.undoStore.append({
      actor: params.actor ?? 'manager',
      operation: 'mcp:create',
      summary: `创建 MCP Server "${created.name}"`,
      preview_description: `删除 MCP Server "${created.name}" (${created.id})`,
      reverse: { kind: 'delete_mcp', server_id: created.id, server_name: created.name },
    })
    return { server: toMaskedMcpServerView(created), undo_id: undo.id }
  }

  private async handleUpdateMcpServerSelfMgmt(params: {
    ref?: string
    server_id?: string
    name?: string
    transport?: 'stdio' | 'streamable-http' | 'sse'
    command?: string
    args?: string[]
    url?: string
    description?: string
    enabled?: boolean
    is_essential?: boolean
    managed_runtime?: 'python' | 'node' | null
    env?: Record<string, string>
    env_set?: Record<string, string>
    env_unset?: string[]
    headers?: Record<string, string>
    headers_set?: Record<string, string>
    headers_unset?: string[]
    actor?: string
  }): Promise<{ server: MaskedMCPServerView; undo_id: string; runtime_changed: boolean }> {
    const entry = this.resolveMcpServerByRef(params.ref ?? params.server_id ?? '')
    const before = structuredClone(entry)
    if (params.name !== undefined && params.name.trim() !== entry.name) {
      const nextName = params.name.trim()
      if (!nextName) throw new RpcError('INVALID_PARAMS', 'MCP name 不能为空')
      if (this.mcpServerManager.list().some((s) => s.name === nextName && s.id !== entry.id)) {
        throw new RpcError('ADMIN_MCP_SERVER_NAME_EXISTS', `MCP Server "${nextName}" 已存在`)
      }
    }
    const nextEnv = this.mergeRecordPatch(entry.env, params.env, params.env_set, params.env_unset)
    const nextHeaders = this.mergeRecordPatch(entry.headers, params.headers, params.headers_set, params.headers_unset)
    const beforeRuntime = canonicalizeJson(this.mcpServerManager.runtimeSemanticEntries())
    const updated = await this.mcpServerManager.update(entry.id, {
      ...(params.name !== undefined ? { name: params.name.trim() } : {}),
      ...(params.transport !== undefined ? { transport: params.transport } : {}),
      ...(params.command !== undefined ? { command: params.command } : {}),
      ...(params.args !== undefined ? { args: params.args } : {}),
      ...(params.url !== undefined ? { url: params.url } : {}),
      ...(params.description !== undefined ? { description: params.description } : {}),
      ...(params.enabled !== undefined ? { enabled: params.enabled } : {}),
      ...(params.is_essential !== undefined ? { is_essential: params.is_essential } : {}),
      ...(params.managed_runtime !== undefined ? { managed_runtime: params.managed_runtime } : {}),
      ...(nextEnv !== entry.env ? { env: nextEnv ?? {} } : {}),
      ...(nextHeaders !== entry.headers ? { headers: nextHeaders ?? {} } : {}),
    })
    const afterRuntime = canonicalizeJson(this.mcpServerManager.runtimeSemanticEntries())
    const undo = await this.selfManagementService.undoStore.append({
      actor: params.actor ?? 'manager',
      operation: 'mcp:update',
      summary: `更新 MCP Server "${updated.name}"`,
      preview_description: `恢复 MCP Server "${before.name}" 更新前的配置`,
      reverse: { kind: 'restore_mcp', server_id: before.id, snapshot: before },
    })
    return {
      server: toMaskedMcpServerView(updated),
      undo_id: undo.id,
      runtime_changed: beforeRuntime !== afterRuntime,
    }
  }

  private async handleDeleteMcpServerSelfMgmt(params: {
    ref?: string
    server_id?: string
    confirmation_token?: string
  }): Promise<ConfirmationRequiredResult | { status: 'deleted'; deleted: true; server_id: string; server_name: string }> {
    const entry = this.resolveMcpServerByRef(params.ref ?? params.server_id ?? '')
    if (entry.is_builtin) {
      throw new RpcError('FORBIDDEN', `内置 MCP Server "${entry.name}" 不可删除`)
    }
    const targetParams = { server_id: entry.id }
    if (!params.confirmation_token) {
      return this.selfManagementService.confirmTokens.issue(
        'mcp:delete',
        targetParams,
        [{ type: entry.enabled ? 'mcp_tools_removed' : 'mcp_entry_removed', summary: `将永久删除 MCP "${entry.name}" (${entry.id})`, targets: [entry.id] }],
        '删除将丢失现有命令/参数/环境变量配置，且不记入 Undo 撤回队列。',
      )
    }
    const verify = this.selfManagementService.confirmTokens.verifyAndConsume(params.confirmation_token, 'mcp:delete', targetParams)
    if (!verify.valid) {
      throw new RpcError('INVALID_PARAMS', `确认令牌无效（${verify.reason}），请重新获取预览确认`)
    }
    await this.mcpServerManager.delete(entry.id)
    return { status: 'deleted', deleted: true, server_id: entry.id, server_name: entry.name }
  }

  private async handleRestartMcpServerSelfMgmt(params: { ref?: string; server_id?: string }): Promise<McpRestartResult> {
    const entry = this.resolveMcpServerByRef(params.ref ?? params.server_id ?? '')
    if (!entry.enabled) {
      throw new RpcError('ADMIN_MCP_SERVER_DISABLED', `MCP Server "${entry.name}" 当前未启用，请先启用后再重启`)
    }
    try {
      const rpcResult = await this.callAgentRpc<ReconnectMcpServerParams, ReconnectMcpServerResult>(
        'reconnect_mcp_server',
        { server_id: entry.id, server_name: entry.name },
      )
      return {
        restarted: rpcResult.reconnected,
        status: rpcResult.status,
        server_id: entry.id,
        server_name: entry.name,
        tool_count: rpcResult.tool_count,
        ...(rpcResult.error ? { error: maskTextSecrets(rpcResult.error) } : {}),
        reload_scope: MCP_RELOAD_SCOPE_DESCRIPTION,
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      const isAgentDown = msg.includes('Agent not available')
        || msg.includes('ECONNREFUSED')
        || msg.includes('connect failed')
        || msg.includes('cutover')
        || msg.includes('RUNTIME_CLOSING')
      if (!isAgentDown) throw error
      return {
        restarted: false,
        status: 'agent_unavailable',
        server_id: entry.id,
        server_name: entry.name,
        tool_count: 0,
        error: maskTextSecrets(msg),
        reload_scope: MCP_RELOAD_SCOPE_DESCRIPTION,
      }
    }
  }

  private async handleRestartMCPServerApi(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
    try {
      await this.readJsonBody<Record<string, unknown>>(req).catch(() => ({}))
      const result = await this.handleRestartMcpServerSelfMgmt({ ref: id })
      sendJson(res, result.status === 'agent_unavailable' ? 503 : 200, result)
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'restart failed'
      const code = (error as { code?: unknown }).code
      const status = code === 'NOT_FOUND' ? 404 : code === 'ADMIN_MCP_SERVER_DISABLED' ? 400 : 500
      sendJson(res, status, { error: msg, code })
    }
  }

  private async handleCreateSkillSelfMgmt(params: {
    name: string
    description: string
    content: string
    version?: string
    trigger_phrases?: string[]
    actor?: string
  }): Promise<{ skill: MaskedSkillDetailView; undo_id: string }> {
    const name = typeof params.name === 'string' ? params.name.trim() : ''
    if (!name || isRetiredNonAgentSkill(name)) {
      throw new RpcError('FORBIDDEN', `禁止创建保留或退役 Skill 名称 "${name}"`)
    }
    if (this.skillManager.findByName(name)) {
      throw new RpcError('ADMIN_SKILL_NAME_EXISTS', `Skill "${name}" 已存在`)
    }
    const created = await this.skillManager.create({
      name,
      description: params.description,
      content: params.content,
      version: params.version,
      trigger_phrases: params.trigger_phrases,
    })
    const undo = await this.selfManagementService.undoStore.append({
      actor: params.actor ?? 'manager',
      operation: 'skill:create',
      summary: `创建 Skill "${created.name}"`,
      preview_description: `删除 Skill "${created.name}" (${created.id})`,
      reverse: { kind: 'delete_skill', skill_id: created.id, skill_name: created.name },
    })
    return { skill: toMaskedSkillView(created, params.content), undo_id: undo.id }
  }

  private async handleUpdateSkillSelfMgmt(params: {
    ref?: string
    skill_id?: string
    name?: string
    description?: string
    version?: string
    content?: string
    trigger_phrases?: string[]
    enabled?: boolean
    is_essential?: boolean
    actor?: string
  }): Promise<{ skill: MaskedSkillView | MaskedSkillDetailView; undo_id: string }> {
    const entry = this.resolveSkillByRef(params.ref ?? params.skill_id ?? '')
    if (params.content !== undefined && entry.source_type === 'scanned') {
      throw new RpcError('FORBIDDEN', `Skill "${entry.name}" 来自工作区扫描，请直接维护工作区源文件或导入为管理版 Skill`)
    }
    if (params.name !== undefined && isRetiredNonAgentSkill(params.name.trim())) {
      throw new RpcError('FORBIDDEN', `禁止重命名为退役内部 Skill "${params.name}"`)
    }
    const beforeMeta = {
      name: entry.name,
      description: entry.description,
      version: entry.version,
      ...(entry.trigger_phrases ? { trigger_phrases: [...entry.trigger_phrases] } : {}),
      is_essential: entry.is_essential,
      enabled: entry.enabled,
    }
    const beforeSnapshotAt = entry.previous_snapshot?.snapshotted_at
    const updated = await this.skillManager.update(entry.id, {
      ...(params.name !== undefined ? { name: params.name.trim() } : {}),
      ...(params.description !== undefined ? { description: params.description } : {}),
      ...(params.version !== undefined ? { version: params.version } : {}),
      ...(params.content !== undefined ? { content: params.content } : {}),
      ...(params.trigger_phrases !== undefined ? { trigger_phrases: params.trigger_phrases } : {}),
      ...(params.enabled !== undefined ? { enabled: params.enabled } : {}),
      ...(params.is_essential !== undefined ? { is_essential: params.is_essential } : {}),
    })
    const snapshotCreated = updated.previous_snapshot?.snapshotted_at !== undefined
      && updated.previous_snapshot.snapshotted_at !== beforeSnapshotAt
    const contentChanged = params.content !== undefined && snapshotCreated
    const undo = await this.selfManagementService.undoStore.append({
      actor: params.actor ?? 'manager',
      operation: 'skill:update',
      summary: `更新 Skill "${updated.name}"`,
      preview_description: contentChanged
        ? `恢复 Skill "${beforeMeta.name}" 至更新前的内容与元数据状态`
        : `恢复 Skill "${beforeMeta.name}" 更新前的元数据/启停状态`,
      reverse: contentChanged
        ? { kind: 'restore_skill_snapshot', skill_id: updated.id, skill_name: updated.name, before_meta: beforeMeta }
        : { kind: 'restore_skill_meta', skill_id: updated.id, snapshot: beforeMeta },
    })
    const view = params.content !== undefined
      ? toMaskedSkillView(updated, (await this.skillManager.toRestEntry(updated)).content)
      : toMaskedSkillView(updated)
    return { skill: view, undo_id: undo.id }
  }

  private async handleRestoreSkillSelfMgmt(params: { ref?: string; skill_id?: string; actor?: string }): Promise<{
    skill: MaskedSkillDetailView
    undo_id: string
  }> {
    const entry = this.resolveSkillByRef(params.ref ?? params.skill_id ?? '')
    const restored = await this.skillManager.restore(entry.id)
    const restEntry = await this.skillManager.toRestEntry(restored)
    const undo = await this.selfManagementService.undoStore.append({
      actor: params.actor ?? 'manager',
      operation: 'skill:restore',
      summary: `回滚 Skill "${restored.name}" 到上一版本`,
      preview_description: `再次回滚恢复 Skill "${restored.name}" 的前一个快照`,
      reverse: { kind: 'restore_skill_snapshot', skill_id: restored.id, skill_name: restored.name },
    })
    return { skill: toMaskedSkillView(restored, restEntry.content), undo_id: undo.id }
  }

  private async handleDeleteSkillSelfMgmt(params: {
    ref?: string
    skill_id?: string
    confirmation_token?: string
  }): Promise<ConfirmationRequiredResult | { status: 'deleted'; deleted: true; skill_id: string; skill_name: string }> {
    const entry = this.resolveSkillByRef(params.ref ?? params.skill_id ?? '')
    if (entry.is_builtin) {
      throw new RpcError('FORBIDDEN', `内置 Skill "${entry.name}" 不可删除`)
    }
    const targetParams = { skill_id: entry.id }
    if (!params.confirmation_token) {
      return this.selfManagementService.confirmTokens.issue(
        'skill:delete',
        targetParams,
        [{ type: 'skill_removed', summary: `将永久删除 Skill "${entry.name}" (${entry.id}) 及其目录内容`, targets: [entry.id] }],
        '删除将清除 Skill 目录文件与历史快照，且不记入 Undo 撤回队列。',
      )
    }
    const verify = this.selfManagementService.confirmTokens.verifyAndConsume(params.confirmation_token, 'skill:delete', targetParams)
    if (!verify.valid) {
      throw new RpcError('INVALID_PARAMS', `确认令牌无效（${verify.reason}），请重新获取预览确认`)
    }
    await this.skillManager.delete(entry.id)
    return { status: 'deleted', deleted: true, skill_id: entry.id, skill_name: entry.name }
  }

  private async handleListUndoEntries(params: { limit?: number } = {}): Promise<{ items: AdminUndoEntryView[] }> {
    return { items: await this.selfManagementService.undoStore.listViews(params.limit ?? 20) }
  }

  private buildSkillMetaRestorePatch(
    current: SkillRegistryEntry,
    target: SkillMetaSnapshot,
  ): Partial<Pick<SkillRegistryEntry, 'name' | 'description' | 'version' | 'trigger_phrases' | 'is_essential' | 'enabled'>> {
    const patch: Partial<Pick<SkillRegistryEntry, 'name' | 'description' | 'version' | 'trigger_phrases' | 'is_essential' | 'enabled'>> = {}
    if (target.name !== current.name) patch.name = target.name
    if (target.description !== current.description) patch.description = target.description
    if (target.version !== current.version) patch.version = target.version
    if (target.is_essential !== current.is_essential) patch.is_essential = target.is_essential
    if (target.enabled !== current.enabled) patch.enabled = target.enabled
    if (JSON.stringify(current.trigger_phrases ?? []) !== JSON.stringify(target.trigger_phrases ?? [])) {
      patch.trigger_phrases = target.trigger_phrases ? [...target.trigger_phrases] : []
    }
    return patch
  }

  private async handleExecuteUndoSelfMgmt(params: { undo_id?: string; dry_run?: boolean } = {}): Promise<UndoExecutionResult> {
    const target = params.undo_id
      ? await this.selfManagementService.undoStore.findById(params.undo_id)
      : await this.selfManagementService.undoStore.latest()
    if (!target) {
      throw new RpcError(
        params.undo_id ? 'NOT_FOUND' : 'UNDO_EMPTY',
        params.undo_id ? `Undo record not found or expired: ${params.undo_id}` : '当前没有可撤回的变更记录',
      )
    }
    const affectedDomains: Array<'mcp' | 'skills'> =
      target.reverse.kind === 'delete_mcp' || target.reverse.kind === 'restore_mcp' ? ['mcp'] : ['skills']
    const view = toAdminUndoEntryView(target)
    if (params.dry_run) {
      return { undone: false, dry_run: true, entry: view, affected_domains: affectedDomains }
    }
    try {
      let result: unknown
      switch (target.reverse.kind) {
        case 'delete_mcp': {
          await this.mcpServerManager.delete(target.reverse.server_id)
          result = { deleted_server_id: target.reverse.server_id }
          break
        }
        case 'restore_mcp': {
          const snap = target.reverse.snapshot
          const restored = await this.mcpServerManager.update(snap.id, {
            name: snap.name,
            transport: snap.transport,
            command: snap.command,
            args: snap.args,
            env: snap.env ?? {},
            url: snap.url,
            headers: snap.headers ?? {},
            description: snap.description,
            is_essential: snap.is_essential,
            enabled: snap.enabled,
            managed_runtime: snap.managed_runtime ?? null,
          })
          result = { server: toMaskedMcpServerView(restored) }
          break
        }
        case 'delete_skill': {
          await this.skillManager.delete(target.reverse.skill_id)
          result = { deleted_skill_id: target.reverse.skill_id }
          break
        }
        case 'restore_skill_snapshot': {
          const current = this.skillManager.get(target.reverse.skill_id)
          if (!current) throw new Error(`Skill not found: ${target.reverse.skill_id}`)
          const beforeMeta = target.reverse.before_meta
          if (beforeMeta) {
            if (beforeMeta.name !== current.name) {
              const conflict = this.skillManager.findByName(beforeMeta.name)
              if (conflict && conflict.id !== current.id) {
                throw new Error(`Skill name "${beforeMeta.name}" 已被其他 entry 使用`)
              }
            }
            if (!current.can_disable && beforeMeta.enabled === false) {
              throw new Error(`Skill "${current.name}" cannot be disabled`)
            }
          }
          let restored = await this.skillManager.restore(target.reverse.skill_id)
          if (beforeMeta) {
            const metaPatch = this.buildSkillMetaRestorePatch(restored, beforeMeta)
            if (Object.keys(metaPatch).length > 0) {
              restored = await this.skillManager.update(restored.id, metaPatch)
            }
          }
          result = { skill: toMaskedSkillView(restored) }
          break
        }
        case 'restore_skill_meta': {
          const current = this.skillManager.get(target.reverse.skill_id)
          if (!current) throw new Error(`Skill not found: ${target.reverse.skill_id}`)
          const metaPatch = this.buildSkillMetaRestorePatch(current, target.reverse.snapshot)
          const restored = Object.keys(metaPatch).length > 0
            ? await this.skillManager.update(current.id, metaPatch)
            : current
          result = { skill: toMaskedSkillView(restored) }
          break
        }
      }
      await this.selfManagementService.undoStore.removeById(target.id)
      return { undone: true, dry_run: false, entry: view, affected_domains: affectedDomains, result }
    } catch (error) {
      await this.selfManagementService.undoStore.removeById(target.id).catch(() => {})
      throw new RpcError(
        'UNDO_STALE',
        `无法撤回（${error instanceof Error ? maskTextSecrets(error.message) : '目标已变更或删除'}），已移除失效撤回记录`,
      )
    }
  }

  private async handleExecuteUndoApi(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const body = await this.readJsonBody<{ undo_id?: string; dry_run?: boolean }>(req).catch(() => ({}))
      const result = await this.handleExecuteUndoSelfMgmt(body)
      sendJson(res, 200, result)
    } catch (error) {
      const code = (error as { code?: unknown }).code
      const msg = error instanceof Error ? error.message : 'undo failed'
      const status = code === 'NOT_FOUND' ? 404 : code === 'UNDO_EMPTY' || code === 'UNDO_STALE' ? 409 : 400
      sendJson(res, status, { error: msg, code })
    }
  }
}

export default AdminModule
