import { isMemoryDataRpcCall, type MemoryDataRpcMethod } from "./memory-access.js"
/**
 * Module Base - Crabot 模块基类
 *
 * 提供模块的标准实现，包括 HTTP 服务器、请求处理、健康检查等
 *
 * 这是超集版本，合并了 channel-telegram（onRawRequest）和 agent（tracing）的功能
 */

import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import type { Server as NetServer } from 'node:net'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  type Request,
  type Response,
  type HealthResult,
  type GetRuntimeIdentityResult,
  type Event,
  type ModuleId,
  type ResolvedModule,
  type RegisterParams,
  type PublishEventParams,
  type ProxyConfig,
  generateId,
  generateTimestamp,
  createSuccessResponse,
  createErrorResponse,
  GlobalErrorCode,
} from './base-protocol.js'
import { proxyManager } from './proxy-manager.js'
import { getProcessRpcPeer, RuntimeRpcError } from './runtime-rpc.js'

// ============================================================================
// 自定义错误类
// ============================================================================

/**
 * 模块 RPC handler 抛出此类时，module-base 会用对应 code 返回 createErrorResponse；
 * 否则统一压成 INTERNAL_ERROR。
 */
export class RpcError extends Error {
  public readonly code: string
  public readonly details?: Record<string, unknown>
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'RpcError'
    this.code = code
    this.details = details
  }
}

/**
 * RpcClient.call 收到失败 response 时 reject 此类，调用方可拿到原 code/details。
 */
export class RpcCallError extends Error {
  public readonly code: string
  public readonly details?: Record<string, unknown>
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'RpcCallError'
    this.code = code
    this.details = details
  }
}

export function rpcErrorHttpStatus(error: unknown): number {
  if ((error instanceof RpcError || error instanceof RpcCallError) && error.code === 'UNAUTHORIZED') return 401
  if ((error instanceof RpcError || error instanceof RpcCallError) && error.code === 'FORBIDDEN') return 403
  if ((error instanceof RpcError || error instanceof RpcCallError) && error.code === 'SERVICE_UNAVAILABLE') return 503
  return 500
}

/**
 * 把 handler 抛出的异常格式化为 ErrorResponse。
 * 抽出此函数是为了让单元测试不必起完整 ModuleBase。
 */
export function formatHandlerError(error: unknown, requestId: string): Response<never> {
  if (error instanceof RpcError || error instanceof RpcCallError) {
    return createErrorResponse(requestId, error.code, error.message, error.details)
  }
  const errorMessage = error instanceof Error ? error.message : String(error)
  return createErrorResponse(requestId, GlobalErrorCode.INTERNAL_ERROR, errorMessage)
}

// ============================================================================
// 类型定义
// ============================================================================

/**
 * 模块配置
 */
export interface ModuleConfig {
  /** 模块实例 ID */
  moduleId: ModuleId
  /** 模块类型 */
  moduleType: string
  /** 模块版本 */
  version: string
  /** 协议版本 */
  protocolVersion: string
  /** 监听端口 */
  port: number
  /** 要订阅的事件类型 */
  subscriptions?: string[]
}

/**
 * 模块元数据
 */
export interface ModuleMetadata {
  module_id: ModuleId
  module_type: string
  version: string
  protocol_version: string
  host: string
  port: number
}

/**
 * 方法处理器
 */
type MethodHandler<P = unknown, R = unknown> = (params: P, context?: RpcHandlerContext) => Promise<R> | R

export interface RpcHandlerContext {
  authorizationBearer?: string
}

export interface SensitiveRpcTransportOptions {
  authorizationBearer?: string
  timeoutMs?: number
}

export type SensitiveRpcMethod = DirectIntakeMethod | 'voice_agent_action' | 'get_pending_voice_agent_operations' | 'resolve_request_permission_source' | 'resolve_request_permission_sources' | 'manage_voice_contacts' | 'get_voice_management_result' | 'sync_voice_terminal' | 'get_voice_config' | 'submit_voice_turn' | 'get_voice_turn_status' | 'get_authorized_voice_turn' | 'confirm_voice_turn' | 'verify_voice_runtime' | 'register_voice_runtime' | 'voice_admin_action' | 'verify_voice_admin' | 'verify_voice_agent' | 'voice_output' | 'get_voice_output_state' | 'get_voice_playback_receipt' | MemoryDataRpcMethod | 'verify_memory_access' | 'get_agent_config' | 'resolve_worker_connection' | 'issue_agent_cli_credential' | 'verify_core_agent_runtime' | 'verify_execution_ready' | 'complete_core_agent_cutover' | 'complete_daily_reflection' | 'consume_daily_reflection_trigger' | 'trigger_schedule' | 'register_core_agent' | 'consume_admin_chat_assertion' | 'request_admin_chat_reactivation' | 'reactivate_admin_chat' | 'consume_workboard_admin_assertion' | 'consume_worker_operation_assertion' | 'process_message' | 'change_workboard_admin' | 'install_worker_implementation' | 'verify_worker_implementation' | 'cancel_worker_implementation_operation' | 'verify_workspace_relocation_job_query' | 'preview_workspace_relocation_recovery' | 'start_workspace_relocation_recovery' | 'get_workspace_relocation_status' | 'start_workspace_relocation' | 'verify_workspace_relocation_start' | 'verify_workspace_relocation_request' | 'quiesce_workspace_relocation_web' | 'verify_workspace_relocation_recovery_request' | 'verify_workspace_relocation_recovery_admission' | 'verify_workspace_relocation_finalization' | 'prepare_workspace_relocation_completion' | 'resume_workspace_relocation_web' | 'resume_workspace_relocation_recovery_web' | 'verify_workspace_relocation_recovery_release' | 'verify_workspace_relocation_recovery_finalization' | 'prepare_workspace_relocation_recovery_completion' | 'verify_workspace_relocation_recovery_runtime' | 'verify_workspace_relocation_recovery_root' | 'verify_workspace_relocation_runtime' | 'verify_workspace_relocation_root' | 'verify_workspace_relocation_coordinator' | 'capture_workspace_relocation_processes' | 'capture_workspace_relocation_workers' | 'stop_workspace_relocation_workers' | 'prepare_workspace_relocation_worker_stops' | 'complete_workspace_relocation_worker_stops' | 'verify_workspace_interrupted_recovery_runtime' | 'verify_workspace_interrupted_recovery_root' | 'prepare_workspace_interrupted_recovery_web' | 'resume_workspace_interrupted_recovery_web' | 'verify_workspace_interrupted_recovery_web' | WorkspaceInterruptedExecutionRpcMethod | 'agent_mcp' | 'agent_schedule_script' | 'get_execution_protection_status' | 'system_execution_turn' | 'verify_admin_chat_execution_ready' | 'get_mcp_call_admission_status' | 'agent_builtin_shell' | 'agent_builtin_file' | 'agent_worker_terminal' | 'agent_user_external_worker' | 'verify_user_external_worker_source' | 'agent_managed_codex_session' | 'admin_managed_codex_approval' | 'verify_managed_codex_human' | 'verify_user_sandbox_human' | 'admin_user_sandbox_setting' | 'verify_managed_codex_worker' | 'managed_desktop'

type WorkspaceInterruptedExecutionRpcMethod = 'verify_workspace_interrupted_recovery_execution' | 'capture_workspace_interrupted_recovery_execution' | 'stop_workspace_interrupted_recovery_workers' | 'prepare_workspace_interrupted_recovery_worker_stops' | 'complete_workspace_interrupted_recovery_worker_stops'

const DIRECT_INTAKE_METHODS = [
  'get_system_admin_chat_intake', 'system_channel_intake', 'accept_system_channel_intake',
  'system_channel_handoff', 'receive_system_channel_handoff',
] as const
type DirectIntakeMethod = typeof DIRECT_INTAKE_METHODS[number]
const directIntakeMethods = new Set<string>(DIRECT_INTAKE_METHODS)

const SENSITIVE_RPC_METHODS = new Set<SensitiveRpcMethod>([
  ...DIRECT_INTAKE_METHODS,
  'agent_builtin_shell',
  'agent_builtin_file',
  'agent_worker_terminal',
  'agent_user_external_worker',
  'verify_user_external_worker_source',
  'get_execution_protection_status',
  'system_execution_turn',
  'verify_admin_chat_execution_ready',
  'agent_managed_codex_session',
  'admin_managed_codex_approval',
  'verify_managed_codex_human',
  'verify_user_sandbox_human',
  'admin_user_sandbox_setting',
  'verify_managed_codex_worker',
  'managed_desktop',
  'get_mcp_call_admission_status',
  'agent_mcp',
  'agent_schedule_script',
  'verify_workspace_interrupted_recovery_execution', 'capture_workspace_interrupted_recovery_execution', 'stop_workspace_interrupted_recovery_workers', 'prepare_workspace_interrupted_recovery_worker_stops', 'complete_workspace_interrupted_recovery_worker_stops',
  'voice_agent_action', 'get_pending_voice_agent_operations',
  'resolve_request_permission_source', 'resolve_request_permission_sources',
  'manage_voice_contacts', 'get_voice_management_result', 'sync_voice_terminal', 'get_voice_config', 'submit_voice_turn', 'get_voice_turn_status', 'get_authorized_voice_turn', 'confirm_voice_turn', 'verify_voice_runtime', 'register_voice_runtime', 'voice_admin_action', 'verify_voice_admin', 'verify_voice_agent', 'voice_output', 'get_voice_output_state', 'get_voice_playback_receipt',
  'verify_workspace_relocation_job_query', 'preview_workspace_relocation_recovery', 'start_workspace_relocation_recovery', 'get_workspace_relocation_status', 'start_workspace_relocation', 'verify_workspace_relocation_start', 'verify_workspace_relocation_request', 'quiesce_workspace_relocation_web',
  'verify_workspace_relocation_recovery_request', 'verify_workspace_relocation_recovery_admission',
  'verify_workspace_relocation_recovery_runtime', 'verify_workspace_relocation_recovery_root',
  'resume_workspace_relocation_recovery_web', 'verify_workspace_relocation_recovery_release', 'verify_workspace_relocation_recovery_finalization', 'prepare_workspace_relocation_recovery_completion',
  'verify_workspace_relocation_finalization', 'prepare_workspace_relocation_completion', 'resume_workspace_relocation_web', 'verify_workspace_relocation_runtime', 'verify_workspace_relocation_root', 'verify_workspace_relocation_coordinator', 'capture_workspace_relocation_processes', 'capture_workspace_relocation_workers', 'stop_workspace_relocation_workers',
  'prepare_workspace_relocation_worker_stops', 'complete_workspace_relocation_worker_stops',
  'verify_workspace_interrupted_recovery_runtime', 'verify_workspace_interrupted_recovery_root', 'prepare_workspace_interrupted_recovery_web', 'resume_workspace_interrupted_recovery_web', 'verify_workspace_interrupted_recovery_web',
  'verify_memory_access', 'get_agent_config', 'resolve_worker_connection', 'issue_agent_cli_credential', 'verify_core_agent_runtime', 'verify_execution_ready', 'complete_core_agent_cutover', 'register_core_agent',
  'consume_admin_chat_assertion', 'request_admin_chat_reactivation', 'reactivate_admin_chat', 'consume_workboard_admin_assertion', 'consume_worker_operation_assertion', 'change_workboard_admin', 'install_worker_implementation',
  'verify_worker_implementation', 'cancel_worker_implementation_operation', 'complete_daily_reflection', 'consume_daily_reflection_trigger', 'trigger_schedule',
])

function isDirectChildIpcMethod(method: string): boolean {
  return directIntakeMethods.has(method) || method === 'admin_user_sandbox_setting' || method === 'verify_user_sandbox_human' || method === 'agent_user_external_worker'
    || method === 'system_execution_turn' || method === 'verify_user_external_worker_source'
}

export function isSensitiveRpcCall(method: string, params: unknown): boolean {
  if (isMemoryDataRpcCall(method, params)) return true
  if (method === 'trigger_schedule') return !!params && typeof params === 'object' && (params as { reflection_proof?: unknown }).reflection_proof !== undefined
  if (method === 'process_message') return !!params && typeof params === 'object' && (params as { source_type?: unknown }).source_type === 'admin_chat'
  return SENSITIVE_RPC_METHODS.has(method as SensitiveRpcMethod)
}

/**
 * 回调处理器
 */
type CallbackHandler<P = unknown> = (payload: P) => Promise<void> | void

// ============================================================================
// Trace 接口（与 crabot-agent 的 TraceStore 对齐，但不直接依赖）
// ============================================================================

/**
 * Trace span 结构
 */
interface TraceSpan {
  span_id: string
}

/**
 * Trace store 接口（与 crabot-agent 的 TraceStore 对齐，但不直接依赖）
 */
export interface TraceStoreInterface {
  startSpan(traceId: string, opts: {
    type: string
    parent_span_id?: string
    details?: Record<string, unknown>
  }): TraceSpan
  endSpan(traceId: string, spanId: string, status: string, details?: Record<string, unknown>): void
}

/**
 * Trace 上下文 - 传给 RpcClient.call() 以自动记录 rpc_call span
 */
export interface RpcTraceContext {
  traceStore: TraceStoreInterface
  traceId: string
  parentSpanId?: string
}

// ============================================================================
// RPC 客户端
// ============================================================================

/**
 * RPC 客户端 - 用于模块间通信
 */
export class RpcClient {
  private readonly moduleManagerPort: number

  constructor(moduleManagerPort = parseInt(process.env.CRABOT_MM_PORT || '19000', 10)) {
    this.moduleManagerPort = moduleManagerPort
  }

  /**
   * 调用 Module Manager 方法（使用构造时的 MM 端口）
   */
  async callModuleManager<P, R>(method: string, params: P, source: ModuleId): Promise<R> {
    return this.call<P, R>(this.moduleManagerPort, method, params, source)
  }

  /**
   * 调用远程模块方法
   *
   * @param traceCtx 可选的 Trace 上下文，提供时自动记录 rpc_call span
   */
  async call<P, R>(
    targetPort: number,
    method: string,
    params: P,
    source: ModuleId,
    traceCtx?: RpcTraceContext,
    options: { timeoutMs?: number } = {}
  ): Promise<R> {
    if (isSensitiveRpcCall(method, params)) {
      throw new RpcError('SENSITIVE_RPC_REQUIRES_NO_TRACE_TRANSPORT', `Sensitive RPC "${method}" must use callSensitive()`)
    }
    return this.callInternal(targetPort, method, params, source, traceCtx, options)
  }

  get moduleManagerTargetPort(): number { return this.moduleManagerPort }

  async callSensitive<P, R>(targetPort: number, method: SensitiveRpcMethod, params: P, source: ModuleId, options: SensitiveRpcTransportOptions = {}): Promise<R> {
    if (!isSensitiveRpcCall(method, params)) {
      throw new RpcError('INVALID_SENSITIVE_RPC_METHOD', `RPC "${method}" is not in the sensitive method closure`)
    }
    return this.callInternal(targetPort, method, params, source, undefined, options)
  }

  async callModuleManagerSensitive<P, R>(method: SensitiveRpcMethod, params: P, source: ModuleId, options: SensitiveRpcTransportOptions = {}): Promise<R> {
    return this.callSensitive(this.moduleManagerPort, method, params, source, options)
  }

  private async callInternal<P, R>(
    targetPort: number,
    method: string,
    params: P,
    source: ModuleId,
    traceCtx?: RpcTraceContext,
    options: SensitiveRpcTransportOptions = {}
  ): Promise<R> {
    const request: Request<P> = {
      id: generateId(),
      source,
      method,
      params,
      timestamp: generateTimestamp(),
    }

    // 开始 rpc_call span（如果提供了 trace 上下文）
    const span = traceCtx
      ? traceCtx.traceStore.startSpan(traceCtx.traceId, {
          type: 'rpc_call',
          parent_span_id: traceCtx.parentSpanId,
          details: {
            target_module: `port:${targetPort}`,
            target_port: targetPort,
            method,
            request_summary: JSON.stringify(params).slice(0, 200),
          },
        })
      : null

    const standalone = process.env.CRABOT_RPC_TRANSPORT === 'ipc' && !process.send
    const peer = standalone ? undefined : getProcessRpcPeer()
    if (!peer && isDirectChildIpcMethod(method)) {
      if (directIntakeMethods.has(method)) throw new RpcError('FORBIDDEN', '原件只接受本人当前受管模块之间的直接连接。')
      if (method === 'agent_user_external_worker') throw new RpcError('FORBIDDEN', '个人外部 Worker 只接受原 Agent 到 Core 的直接连接。')
      if (method === 'verify_user_external_worker_source') throw new RpcError('FORBIDDEN', '外部 Worker 派工来源只接受原 Core 到 Agent 的直接核验。')
      if (method === 'system_execution_turn') throw new RpcError('FORBIDDEN', '执行机会只接受原 Admin 到 Core 的直接连接。')
      throw new RpcError('FORBIDDEN', '沙盒设置只接受当前 Admin 与 Core 之间的直接连接。')
    }
    if (peer || standalone) {
      try {
        const call = { target: targetPort, source, method, params,
          ...(options.authorizationBearer ? { metadata: { authorizationBearer: options.authorizationBearer } } : {}),
        }
        let result: R
        if (peer) result = await peer.call<R>(call, options.timeoutMs)
        else {
          const root = process.env.CRABOT_HOME
          const dataDir = process.env.CRABOT_RUNTIME_DATA_DIR
          if (!root || !path.isAbsolute(root) || !dataDir || !path.isAbsolute(dataDir)) {
            throw new RuntimeRpcError('SERVICE_UNAVAILABLE', 'Managed runtime scope is missing')
          }
          const control = await import(pathToFileURL(path.join(root, 'scripts/lib/runtime-control.cjs')).href)
          result = await control.default.callRuntimeControl(dataDir, call, { timeoutMs: options.timeoutMs })
        }
        if (span && traceCtx) traceCtx.traceStore.endSpan(traceCtx.traceId, span.span_id, 'completed', {
          target_module: `port:${targetPort}`, target_port: targetPort, method,
          transport: 'ipc', response_summary: JSON.stringify(result).slice(0, 200),
        })
        return result
      } catch (error) {
        if (span && traceCtx) traceCtx.traceStore.endSpan(traceCtx.traceId, span.span_id, 'failed', {
          target_module: `port:${targetPort}`, target_port: targetPort, method,
          transport: 'ipc', error: error instanceof Error ? error.message : String(error),
        })
        if (error instanceof RuntimeRpcError || standalone && error instanceof Error && error.name === 'RuntimeRpcError') {
          const failure = error as RuntimeRpcError
          throw new RpcCallError(failure.code, failure.message, failure.details)
        }
        throw error
      }
    }

    const body = JSON.stringify(request)
    return new Promise((resolve, reject) => {
      let finished = false
      const req = http.request(
        {
          hostname: 'localhost',
          port: targetPort,
          method: 'POST',
          path: `/${method}`,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
            ...(options.authorizationBearer ? { Authorization: `Bearer ${options.authorizationBearer}` } : {}),
          },
        },
        (res) => {
          res.on('aborted', () => transportError(new Error('RPC response was interrupted')))
          res.on('error', transportError)
          let data = ''
          res.on('data', (chunk) => {
            data += chunk
          })
          res.on('end', () => {
            if (finished) return
            finished = true
            if (timer) clearTimeout(timer)
            try {
              const response = JSON.parse(data) as Response<R>
              if (response.success) {
                if (span && traceCtx) {
                  traceCtx.traceStore.endSpan(traceCtx.traceId, span.span_id, 'completed', {
                    target_module: `port:${targetPort}`,
                    target_port: targetPort,
                    method,
                    request_summary: JSON.stringify(params).slice(0, 200),
                    response_summary: JSON.stringify(response.data).slice(0, 200),
                    status_code: res.statusCode,
                  })
                }
                resolve(response.data as R)
              } else {
                const errMsg = response.error?.message ?? 'Unknown error'
                if (span && traceCtx) {
                  traceCtx.traceStore.endSpan(traceCtx.traceId, span.span_id, 'failed', {
                    target_module: `port:${targetPort}`,
                    target_port: targetPort,
                    method,
                    request_summary: JSON.stringify(params).slice(0, 200),
                    status_code: res.statusCode,
                    error: errMsg,
                  })
                }
                reject(new RpcCallError(
                  response.error?.code ?? 'INTERNAL_ERROR',
                  response.error?.message ?? 'Unknown error',
                  response.error?.details,
                ))
              }
            } catch (e) {
              const errMsg = `Failed to parse response: ${String(e)}`
              if (span && traceCtx) {
                traceCtx.traceStore.endSpan(traceCtx.traceId, span.span_id, 'failed', {
                  target_module: `port:${targetPort}`,
                  target_port: targetPort,
                  method,
                  request_summary: JSON.stringify(params).slice(0, 200),
                  error: errMsg,
                })
              }
              reject(new Error(errMsg))
            }
          })
        }
      )

      const timer = options.timeoutMs === undefined ? undefined : setTimeout(() => {
        transportError(new Error(`RPC timed out after ${options.timeoutMs}ms`))
      }, options.timeoutMs)

      const transportError = (err: Error): void => {
        if (finished) return
        finished = true
        if (timer) clearTimeout(timer)
        req.destroy()
        if (span && traceCtx) {
          traceCtx.traceStore.endSpan(traceCtx.traceId, span.span_id, 'failed', {
            target_module: `port:${targetPort}`,
            target_port: targetPort,
            method,
            request_summary: JSON.stringify(params).slice(0, 200),
            error: err.message,
          })
        }
        reject(err)
      }
      req.on('error', transportError)
      req.write(body)
      req.end()
    })
  }

  /**
   * 解析模块地址
   */
  async resolve(
    params: { module_id?: ModuleId; module_type?: string },
    source: ModuleId
  ): Promise<ResolvedModule[]> {
    return this.call<ResolveParams, { modules: ResolvedModule[] }>(
      this.moduleManagerPort,
      'resolve',
      params,
      source
    ).then((r) => r.modules)
  }

  /**
   * 发布事件
   */
  async publishEvent(event: Event, source: ModuleId): Promise<number> {
    const result = await this.call<PublishEventParams, { subscriber_count: number }>(
      this.moduleManagerPort,
      'publish_event',
      { event },
      source
    )
    return result.subscriber_count
  }

  /**
   * 注册模块定义
   */
  async registerModuleDefinition(
    moduleDefinition: ModuleDefinition,
    source: ModuleId
  ): Promise<{ module_id: string; registered: true }> {
    return this.call(
      this.moduleManagerPort,
      'register_module_definition',
      { module_definition: moduleDefinition },
      source
    )
  }

  /**
   * 启动模块
   */
  async startModule(
    moduleId: string,
    source: ModuleId,
    entryOverride?: string,
    env?: Record<string, string>
  ): Promise<{ status: 'accepted'; tracking_id: string }> {
    return this.call(
      this.moduleManagerPort,
      'start_module',
      { module_id: moduleId, entry_override: entryOverride, env },
      source
    )
  }

  /**
   * 停止模块
   */
  async stopModule(
    moduleId: string,
    source: ModuleId
  ): Promise<{ status: 'accepted'; tracking_id: string }> {
    return this.call(
      this.moduleManagerPort,
      'stop_module',
      { module_id: moduleId },
      source
    )
  }

  /**
   * 注销模块定义
   */
  async unregisterModuleDefinition(
    moduleId: string,
    source: ModuleId
  ): Promise<{ module_id: string; unregistered: true }> {
    return this.call(
      this.moduleManagerPort,
      'unregister_module_definition',
      { module_id: moduleId },
      source
    )
  }

  /**
   * 更新模块定义（模块必须处于停止状态）
   */
  async updateModuleDefinition(
    moduleId: string,
    updates: Partial<Omit<ModuleDefinition, 'module_id' | 'module_type'>>,
    source: ModuleId
  ): Promise<{ module_definition: ModuleDefinition }> {
    return this.call(
      this.moduleManagerPort,
      'update_module_definition',
      { module_id: moduleId, updates },
      source
    )
  }
}

interface ModuleDefinition {
  module_id: string
  module_type: string
  entry: string
  cwd: string
  env?: Record<string, string>
  auto_start: boolean
  /**
   * 模块意外退出（exit code ≠ 0 或信号）时是否自动重启。
   * 重启策略：指数退避 1s/2s/4s/10s 上限；5 分钟内最多 3 次，超限置 error。
   * 仅 crashed 原因触发；shutdown/forced/health_check_failed 不重启。
   * 默认 false（保守）。
   */
  auto_restart?: boolean
  start_priority: number
}

interface ResolveParams {
  module_id?: ModuleId
  module_type?: string
}

// ============================================================================
// 模块基类
// ============================================================================

/**
 * Crabot 模块基类
 *
 * 所有模块都应该继承此类，它提供了：
 * - HTTP 服务器
 * - 请求信封解析和响应封装
 * - 健康检查端点
 * - Shutdown 端点
 * - 事件订阅/发布
 * - 原始 HTTP 请求钩子（onRawRequest）
 * - 代理配置热更新
 */
export abstract class ModuleBase {
  private removeRuntimeHandler?: () => void
  private removeParentDisconnect?: () => void
  private managedIpcStarted = false
  protected readonly config: ModuleConfig
  protected readonly rpcClient: RpcClient
  protected readonly methodHandlers: Map<string, MethodHandler> = new Map()
  protected readonly callbackHandlers: Map<string, CallbackHandler> = new Map()

  private server: NetServer | null = null
  private isShuttingDown = false
  private stopPromise: Promise<void> | null = null
  /** Managed entries that own in-flight work opt in; a completed stop then exits instead of waiting for stray handles. */
  exitProcessOnStop = false

  constructor(config: ModuleConfig) {
    this.config = config
    this.rpcClient = new RpcClient()

    // 注册必需端点
    this.registerMethod('health', this.handleHealth.bind(this))
    this.registerMethod('get_runtime_identity', this.handleGetRuntimeIdentity.bind(this))
    this.registerMethod('shutdown', this.handleShutdown.bind(this))
    this.registerMethod('on_event', this.handleOnEvent.bind(this))
    this.registerMethod('callback', this.handleCallback.bind(this))

    // 启动时代理：优先恢复 admin 上次推送并持久化的配置（模块启动即要联网的场景——
    // 如 telegram getMe——等不到注册后的 update_proxy_config 推送）；无记录回退 system。
    proxyManager.updateConfig(this.loadPersistedProxyConfig())

    // 代理配置热更新
    this.registerMethod('update_proxy_config', this.handleUpdateProxyConfig.bind(this))
  }

  // ============================================================================
  // 公共方法
  // ============================================================================

  /**
   * 启动模块
   */
  async start(): Promise<void> {
    const managedIpc = process.env.CRABOT_RPC_TRANSPORT === 'ipc' && Boolean(process.send)
    if (managedIpc) this.managedIpcStarted = true
    try {
      await this.onStart()
    } catch (error) {
      if (managedIpc) process.channel?.unref()
      throw error
    }

    const peer = getProcessRpcPeer()
    if (peer) {
      this.removeRuntimeHandler = peer.handle(async ({ target, method, params, metadata }) => {
        if (target !== this.config.port) throw new RpcError('NOT_FOUND', 'Runtime target does not match this module')
        const handler = this.methodHandlers.get(method)
        if (!handler) throw new RpcError(GlobalErrorCode.METHOD_NOT_FOUND, `Method "${method}" not found`)
        return handler(params, { authorizationBearer: metadata?.authorizationBearer })
      })
      const parentDisconnected = (): void => {
        void this.stop().catch(() => {
          console.error(`[${this.config.moduleId}] Cleanup failed after manager disconnected`)
          process.exitCode = 1
        })
      }
      process.once('disconnect', parentDisconnected)
      this.removeParentDisconnect = () => process.removeListener('disconnect', parentDisconnected)
      return
    }

    this.server = this.createServer((req, res) => {
      this.handleRequest(req, res).catch((error) => {
        console.error('Unhandled error in request handler:', error)
        res.writeHead(500)
        res.end(JSON.stringify({ error: 'Internal server error' }))
      })
    })

    return new Promise((resolve, reject) => {
      this.server!.listen(this.config.port, this.listenHost, () => {
        console.log(`[${this.config.moduleId}] Listening on port ${this.config.port}`)
        resolve()
      })

      this.server!.on('error', reject)
    })
  }

  protected get listenHost(): string | undefined { return undefined }

  /** Default HTTP transport; modules may provide their own transport. */
  protected createServer(handler: (req: IncomingMessage, res: ServerResponse) => void): NetServer {
    return http.createServer(handler)
  }

  /**
   * 停止模块
   */
  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise
    this.isShuttingDown = true
    this.stopPromise = this.performStop()
    return this.stopPromise
  }

  private async performStop(): Promise<void> {
    console.log(`[${this.config.moduleId}] Shutting down...`)

    try {
      await this.onStop()
    } finally {
      this.removeParentDisconnect?.()
      this.removeParentDisconnect = undefined
      const releaseManagedIpc = Boolean(this.removeRuntimeHandler) || this.managedIpcStarted
      if (this.removeRuntimeHandler) {
        this.removeRuntimeHandler()
        this.removeRuntimeHandler = undefined
      }
      this.managedIpcStarted = false
      if (releaseManagedIpc) {
        process.channel?.unref()
      }

      if (this.server) {
        const server = this.server
        this.server = null
        await new Promise<void>((resolve) => {
          server.close(() => resolve())
        })
      }
    }
    if (this.exitProcessOnStop) this.exitAfterStop()
  }

  protected exitAfterStop(): void {
    process.exit(0)
  }

  /** Platform business only; the Cordis host owns transport, identity and shutdown. */
  channelService() {
    const methods = Object.fromEntries([...this.methodHandlers].filter(([method]) =>
      !['health', 'get_runtime_identity', 'shutdown'].includes(method)))
    return {
      methods,
      start: () => this.onStart(),
      stop: () => this.stop(),
      getHealthDetails: () => this.getHealthDetails(),
      getHealthStatus: (details: Record<string, unknown>) => this.getHealthStatus(details),
    }
  }

  /**
   * 向 Module Manager 注册
   */
  async register(authorizationBearer?: string): Promise<void> {
    const params: RegisterParams = {
      module_id: this.config.moduleId,
      module_type: this.config.moduleType,
      version: this.config.version,
      protocol_version: this.config.protocolVersion,
      port: this.config.port,
      subscriptions: this.config.subscriptions ?? [],
    }

    if (this.config.moduleId === 'crabot-agent') {
      if (!authorizationBearer) throw new RpcError('UNAUTHORIZED', 'Core Agent registration requires its runtime credential')
      await this.rpcClient.callSensitive(
        this.rpcClient.moduleManagerTargetPort,
        'register_core_agent',
        params,
        this.config.moduleId,
        { authorizationBearer },
      )
    } else if (this.config.moduleType === 'channel' && process.env.CRABOT_CHANNEL_IMPLEMENTATION_ID === 'channel-voice') {
      if (!authorizationBearer) throw new RpcError('UNAUTHORIZED', 'Voice registration requires its runtime credential')
      await this.rpcClient.callSensitive(this.rpcClient.moduleManagerTargetPort, 'register_voice_runtime', params, this.config.moduleId, { authorizationBearer })
    } else {
      await this.rpcClient.callModuleManager('register', params, this.config.moduleId)
    }
    console.log(`[${this.config.moduleId}] Registered to Module Manager`)
  }

  /**
   * 获取模块元数据
   */
  getMetadata(): ModuleMetadata {
    return {
      module_id: this.config.moduleId,
      module_type: this.config.moduleType,
      version: this.config.version,
      protocol_version: this.config.protocolVersion,
      host: 'localhost',
      port: this.config.port,
    }
  }

  /**
   * 注册方法处理器
   */
  protected registerMethod<P, R>(method: string, handler: MethodHandler<P, R>): void {
    this.methodHandlers.set(method, handler as MethodHandler)
  }

  /**
   * 注册回调处理器
   */
  protected registerCallback<P>(trackingId: string, handler: CallbackHandler<P>): void {
    this.callbackHandlers.set(trackingId, handler as CallbackHandler)
  }

  // ============================================================================
  // 子类可重写的方法
  // ============================================================================

  /**
   * 子类重写：启动时的初始化逻辑
   */
  protected async onStart(): Promise<void> {
    // 默认空实现，子类可重写
  }

  /**
   * 子类重写：停止时的清理逻辑
   */
  protected async onStop(): Promise<void> {
    // 默认空实现，子类可重写
  }

  /**
   * 子类重写：自定义健康检查逻辑
   */
  protected async getHealthDetails(): Promise<Record<string, unknown>> {
    return {}
  }

  protected async getHealthStatus(_details: Record<string, unknown>): Promise<HealthResult['status']> {
    return this.isShuttingDown ? 'degraded' : 'healthy'
  }

  /**
   * 子类重写：处理接收到的事件
   */
  protected async onEvent(_event: Event): Promise<void> {
    // 默认空实现，子类可重写
  }

  /**
   * 子类重写：处理原始 HTTP 请求
   * 在标准方法处理之前调用。
   * 如果返回 true，表示请求已处理，不再走标准流程。
   */
  protected async onRawRequest(
    _req: IncomingMessage,
    _res: ServerResponse,
    _method: string,
    _body: string
  ): Promise<boolean> {
    return false
  }

  // ============================================================================
  // 内部方法
  // ============================================================================

  /**
   * 处理 HTTP 请求
   */
  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // 提取方法名（去掉开头的 /）
    const method = req.url?.slice(1) ?? ''

    if (req.method !== 'POST') {
      res.writeHead(405)
      res.end(JSON.stringify({ error: 'Method not allowed' }))
      return
    }

    // 读取请求体
    const body = await this.readBody(req)

    // 先给子类机会处理原始请求（如 Feishu Webhook）
    const handled = await this.onRawRequest(req, res, method, body)
    if (handled) return

    // 尝试解析为信封格式
    let request: Request | null = null
    try {
      request = JSON.parse(body) as Request
    } catch {
      // 如果不是信封格式，创建一个简单的请求
    }

    // 查找方法处理器
    const handler = isDirectChildIpcMethod(method) ? undefined : this.methodHandlers.get(method)
    if (!handler) {
      const errorResponse = createErrorResponse(
        request?.id ?? generateId(),
        GlobalErrorCode.METHOD_NOT_FOUND,
        `Method "${method}" not found`
      )
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(errorResponse))
      return
    }

    try {
      const params = request?.params ?? this.parseQueryParams(req.url ?? '')
      const authorization = req.headers.authorization
      const authorizationBearer = authorization?.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : undefined
      if (authorization && (!authorization.startsWith('Bearer ') || !authorizationBearer || /[\r\n]/.test(authorizationBearer))) {
        throw new RpcError('UNAUTHORIZED', 'Invalid Authorization metadata')
      }

      // 调用处理器
      const result = await handler(params, { authorizationBearer })

      // 如果是 AcceptedResponse，保持格式
      if (
        result &&
        typeof result === 'object' &&
        'status' in result &&
        result.status === 'accepted'
      ) {
        const response = {
          id: request?.id ?? generateId(),
          success: true,
          data: result,
          timestamp: generateTimestamp(),
        }
        res.writeHead(202, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(response))
        return
      }

      // 普通成功响应
      const response = createSuccessResponse(request?.id ?? generateId(), result)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(response))
    } catch (error) {
      const errorResponse = formatHandlerError(error, request?.id ?? generateId())
      res.writeHead(rpcErrorHttpStatus(error), { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(errorResponse))
    }
  }

  /**
   * 读取请求体
   */
  private readBody(req: IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      let body = ''
      req.on('data', (chunk) => {
        body += chunk
      })
      req.on('end', () => resolve(body))
      req.on('error', reject)
    })
  }

  /**
   * 解析查询参数
   */
  private parseQueryParams(url: string): Record<string, string> {
    const params: Record<string, string> = {}
    const queryIndex = url.indexOf('?')
    if (queryIndex === -1) return params

    const query = url.slice(queryIndex + 1)
    for (const pair of query.split('&')) {
      const [key, value] = pair.split('=')
      if (key) {
        params[decodeURIComponent(key)] = decodeURIComponent(value ?? '')
      }
    }
    return params
  }

  // ============================================================================
  // 必需端点处理器
  // ============================================================================

  /**
   * 健康检查处理器
   */
  private async handleHealth(): Promise<HealthResult> {
    const details = await this.getHealthDetails()
    return {
      status: await this.getHealthStatus(details),
      details,
    }
  }

  private async handleGetRuntimeIdentity(): Promise<GetRuntimeIdentityResult> {
    const instanceId = process.env.CRABOT_INSTANCE_ID
    const runtimeId = process.env.CRABOT_MODULE_RUNTIME_ID
    if (!instanceId || !runtimeId) {
      throw new RpcError(
        GlobalErrorCode.SERVICE_UNAVAILABLE,
        'Module runtime identity was not injected by Module Manager',
      )
    }
    return {
      instance_id: instanceId,
      module_id: this.config.moduleId,
      runtime_id: runtimeId,
    }
  }

  /**
   * Shutdown 处理器
   */
  private async handleShutdown(): Promise<Record<string, never>> {
    // 异步执行停止，不阻塞响应
    void this.stop().catch(console.error)

    return {}
  }

  /**
   * 事件接收处理器
   */
  private async handleOnEvent(params: { event: Event }): Promise<{ received: true }> {
    // 异步处理事件，不阻塞响应
    setTimeout(() => {
      this.onEvent(params.event).catch((error) => {
        console.error(`[${this.config.moduleId}] Error handling event:`, error)
      })
    }, 0)

    return { received: true }
  }

  /**
   * 回调处理器
   */
  private async handleCallback(params: {
    tracking_id: string
    success: boolean
    data?: unknown
    error?: { code: string; message: string }
  }): Promise<{ received: true }> {
    const handler = this.callbackHandlers.get(params.tracking_id)
    if (handler) {
      this.callbackHandlers.delete(params.tracking_id)
      await handler(params)
    }
    return { received: true }
  }

  /** 读取本模块持久化的代理配置（损坏/缺失回退 system，不阻塞启动）。 */
  private loadPersistedProxyConfig(): ProxyConfig {
    try {
      const filePath = this.persistedProxyConfigPath()
      if (!filePath) return { mode: 'system' }
      const raw = fs.readFileSync(filePath, 'utf-8')
      const parsed = JSON.parse(raw) as Partial<ProxyConfig>
      if (parsed && (parsed.mode === 'system' || parsed.mode === 'custom' || parsed.mode === 'none')) {
        return { mode: parsed.mode, ...(typeof parsed.custom_url === 'string' ? { custom_url: parsed.custom_url } : {}) }
      }
    } catch { /* 缺失/损坏回退 system */ }
    return { mode: 'system' }
  }

  private persistedProxyConfigPath(): string | null {
    // 模块数据目录由 MM 经 DATA_DIR 注入（各模块 main.ts 同源）；缺失则跳过持久化。
    const dir = process.env.DATA_DIR
    return dir ? path.join(dir, 'proxy-config.json') : null
  }

  /**
   * 代理配置更新处理器
   */
  private handleUpdateProxyConfig(params: { proxy: ProxyConfig }): { success: true } {
    proxyManager.updateConfig(params.proxy)
    // 持久化到本模块 data_dir：下次启动在注册/推送之前就生效（启动即联网的模块依赖）。
    // 写失败不阻塞热更新（运行时已生效），只记 warn。
    try {
      const filePath = this.persistedProxyConfigPath()
      if (!filePath) throw new Error('DATA_DIR not set')
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
      const tmpPath = `${filePath}.tmp-${process.pid}`
      fs.writeFileSync(tmpPath, JSON.stringify(params.proxy), { mode: 0o600 })
      fs.renameSync(tmpPath, filePath)
    } catch (error) {
      console.warn(`[${this.config.moduleId}] persist proxy config failed:`, error instanceof Error ? error.message : String(error))
    }
    console.log(`[${this.config.moduleId}] Proxy config updated: mode=${params.proxy.mode}`)
    return { success: true }
  }
}
