import type { WorkerRequestToolScope } from '../harness/request-tools.js'
import { PersonalTaskBusy, type PersonalTaskAdmission } from '../harness/personal-task-admission.js'
import type { EngineOptions } from '../../engine/types.js'
import { assertExecutionProtection } from '../../engine/execution-protection.js'
import { observationFile, persistObservation, requestObservation, readObservation, executionObservation } from '../../permissions/execution-observation.js'
import { authorizeTool, roleAuthorization } from '../../permissions/tool-authorization.js'
import { ChildExecutionSession } from './child-execution-session.js'
import { createBashTool } from '../../engine/tools/bash-tool.js'
import { createOutputTool } from '../../engine/tools/output-tool.js'
import { createKillTool } from '../../engine/tools/kill-tool.js'
import { createListEntitiesTool } from '../../engine/tools/list-entities-tool.js'
import { createAdapter } from '../../engine/llm-adapter.js'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { resolveImageFromPaths } from '../../agent/media-resolver.js'
import { thinkingParam, wrapAdapterWithUsageScope, type UsageRecorder } from '../../engine/llm-adapter-types.js'
import { spawnPersistentAgent } from '../../engine/bg-entities/bg-agent.js'
import type { BgEntityRegistry } from '../../engine/bg-entities/registry.js'
import type { BgAgentRegistryRecord, BgShellRegistryRecord } from '../../engine/bg-entities/types.js'
import { createLspDiagnosticsHook } from '../../hooks/defaults.js'
import type { TraceStore } from '../../core/trace-store.js'
import type { ResolvedPermissions, SkillConfig, SubAgentConfig } from '../../types.js'
import type { ToolCallContext, ToolCallResult, ToolDefinition, ToolPermissionConfig } from '../../engine/types.js'
import type { NormalizedTraceEvent, TraceCursor, WorkerSubagentStatus, WorkerSubagentSummary } from '../types.js'
import {
  buildCapabilitiesForSubAgent,
  permissionConfigForSubAgent,
} from '../../agent/subagent-tool-filter.js'
import { buildDelegatedTaskPrompt, type RunSubAgentInput } from '../../agent/delegate-task-tool.js'
import { assembleSubAgentPrompt } from '../../agent/subagent-prompt-assembler.js'
import { createBuiltinWorkerHookRegistry } from './runtime.js'

const WORKER_OWNER = '__builtin_worker__'

export interface BuiltinSubagentExecutionContext {
  readonly personalTasks?: PersonalTaskAdmission
  readonly assertExecutionProtectionReady?: () => Promise<void>
  readonly prepareTools?: () => Promise<void>
  readonly getParentTools?: () => ReadonlyArray<ToolDefinition>
  readonly getResolvedPermissions?: () => ResolvedPermissions
  readonly requestTools?: WorkerRequestToolScope
  readonly requestCliAuthorization?: EngineOptions['requestCliAuthorization']
  readonly permissionConfig: ToolPermissionConfig
  readonly resolvedPermissions: ResolvedPermissions
  readonly availableSkills: ReadonlyArray<SkillConfig>
  readonly getCwd: () => string
}

function statusOf(status: BgAgentRegistryRecord['status']): WorkerSubagentStatus {
  switch (status) {
    case 'running': return 'running'
    case 'completed': return 'completed'
    case 'failed': return 'failed'
    case 'killed': return 'stopped'
    case 'stalled': return 'interrupted'
  }
}

function summaryOf(workerId: string, record: BgAgentRegistryRecord): WorkerSubagentSummary {
  return {
    subagent_id: record.entity_id,
    worker_id: workerId,
    executor_impl: 'builtin',
    ...(record.subagent_type ? { type: record.subagent_type } : {}),
    name: record.subagent_type ?? record.entity_id,
    ...(record.task_description ? { task: record.task_description } : {}),
    status: statusOf(record.status),
    ...(record.spawned_at ? { started_at: record.spawned_at } : {}),
    ...(record.ended_at ? { ended_at: record.ended_at } : {}),
  }
}

/**
 * Small execution boundary for builtin Worker delegate_task. It shares the existing subagent
 * prompt, capability filtering and persistent registry, but does not re-enter AgentHandler's
 * old task loop or its delivery semantics.
 */
export class BuiltinSubagentRunner {
  private readonly abortControllers = new Map<string, AbortController>()
  private readonly executions = new Map<string, { session: ChildExecutionSession; callerInstanceId?: string }>()
  private shellExitNotifier?: (entityId: string) => Promise<void>
  private shellPromotedWatcher?: (record: BgShellRegistryRecord, workerGoal?: string) => void
  private shellKilledWatcher?: (entityId: string) => void
  private worktreeCommandObserver?: (
    workerId: string,
    command: string,
    cwd: string,
  ) => Promise<(() => Promise<void>) | undefined>
  private registry?: BgEntityRegistry
  private usageRecorder?: UsageRecorder
  private readonly redactText: (text: string) => string

  constructor(
    private readonly traceStore: TraceStore,
    private readonly lspManager: import('../../lsp/lsp-manager.js').LSPManager,
    private readonly deliverCompletion?: (workerId: string, entityId: string) => Promise<void>,
    registry?: BgEntityRegistry,
    redactText: (text: string) => string = (text) => text,
    private readonly observationsDir?: string,
  ) {
    this.registry = registry
    this.redactText = redactText
  }

  setShellExitNotifier(notify: (entityId: string) => Promise<void>): void { this.shellExitNotifier = notify }

  setShellPromotedWatcher(watch: (record: BgShellRegistryRecord, workerGoal?: string) => void): void {
    this.shellPromotedWatcher = watch
  }

  setShellKilledWatcher(unwatch: (entityId: string) => void): void {
    this.shellKilledWatcher = unwatch
  }

  setWorktreeCommandObserver(
    observer?: (workerId: string, command: string, cwd: string) => Promise<(() => Promise<void>) | undefined>,
  ): void {
    this.worktreeCommandObserver = observer
  }

  setRegistry(registry: BgEntityRegistry): void {
    this.registry = registry
  }

  setUsageRecorder(recorder: UsageRecorder | undefined): void {
    this.usageRecorder = recorder
  }

  /**
   * A builtin child runs in this process, so it cannot survive an Agent restart.
   * Mark only Worker-owned records as interrupted before the Admin read model opens.
   */
  async recoverAfterRestart(): Promise<number> {
    const registry = this.requireRegistry()
    const records = await registry.list({
      owner_friend_id: WORKER_OWNER,
      type: 'agent',
      status: ['running'],
    })
    const endedAt = new Date().toISOString()
    await Promise.all(records.map((record) => registry.update(record.entity_id, {
      status: 'stalled',
      ended_at: endedAt,
    })))
    return records.length
  }

  async run(
    subagent: SubAgentConfig,
    input: Pick<RunSubAgentInput, 'task' | 'context' | 'image_paths'>,
    context: ToolCallContext,
    parentTools: ReadonlyArray<ToolDefinition>,
    execution: BuiltinSubagentExecutionContext,
  ): Promise<ToolCallResult> {
    if (execution.assertExecutionProtectionReady) await assertExecutionProtection(execution.assertExecutionProtectionReady)
    const registry = this.requireRegistry()
    const worker = context.worker_subagent
    if (!worker?.parent_trace_id) {
      return { isError: true, output: 'builtin worker subagent trace is unavailable for this incarnation' }
    }
    let prompt: string | import('../../engine/types.js').ContentBlock[] = buildDelegatedTaskPrompt(input)
    if (subagent.model.supports_vision && input.image_paths?.length) {
      const read = parentTools.find(tool => tool.name === 'Read')?.authorization
      if (!read?.available()) return { isError: true, output: 'PERMISSION_DENIED: 未授权图片文件读取；由主控通过 fetch_image 直接识别。' }
      const paths = input.image_paths.map(file => path.resolve(execution.getCwd(), file))
      for (const file_path of paths) {
        const decision = await read.check({ file_path })
        if (!decision.allowed) return { isError: true, output: decision.reason }
      }
      const images = await resolveImageFromPaths(paths)
      if (images.length !== paths.length) return { isError: true, output: '图片文件不可读取或超过大小上限，未启动子 Agent。' }
      prompt = [{ type: 'text', text: prompt }, ...images]
    }
    const childCapabilities = this.capabilitiesFor(subagent, parentTools, execution)
    const childExecution = {
      ...execution,
      permissionConfig: permissionConfigForSubAgent(
        execution.permissionConfig,
        childCapabilities.skills,
      ) ?? execution.permissionConfig,
    }
    const childPrompt = assembleSubAgentPrompt(subagent, {
      parentTaskId: worker.worker_id,
      callerLabel: 'builtin worker (async)',
      availableSkills: childCapabilities.skills,
      asyncShellContinuation: true,
    })

    if (execution.assertExecutionProtectionReady) await assertExecutionProtection(execution.assertExecutionProtectionReady)
    try { execution.personalTasks?.checkPressure() }
    catch (error) {
      if (error instanceof PersonalTaskBusy) return { output: error.message, isError: true }
      throw error
    }
    const entityId = await spawnPersistentAgent({
      createExecution: (entityId, signal) => {
        const session = new ChildExecutionSession(registry, entityId, signal)
        this.executions.set(entityId, { session, callerInstanceId: worker.caller_instance_id })
        const owner = { friend_id: `__system_${worker.worker_id}`, worker_id: worker.worker_id,
          ...(worker.incarnation_id ? { incarnation_id: worker.incarnation_id } : {}), subagent_id: entityId }
        const deps = { registry, cursorMap: new Map<string, number>(), taskId: entityId,
          ownerWorkerId: worker.worker_id, ownerIncarnationId: worker.incarnation_id, ownerSubagentId: entityId, redactText: this.redactText,
          onShellKilled: (killedId: string) => this.shellKilledWatcher?.(killedId) }
        const rebound = [
          createBashTool(execution.getCwd, undefined, { registry, owner, taskId: worker.worker_id,
            onShellPromoted: record => this.shellPromotedWatcher?.(record, input.task),
            onWorktreeCommand: (command, cwd) => this.worktreeCommandObserver
              ? this.worktreeCommandObserver(worker.worker_id, command, cwd)
              : Promise.resolve(undefined),
            onShellExit: info => {
              this.shellKilledWatcher?.(info.entity_id)
              session.notifyShell()
              void this.shellExitNotifier?.(info.entity_id).catch(error => console.error('[builtin-child] shell notification pending:', error))
            } }),
          createOutputTool(deps), createKillTool(deps), createListEntitiesTool(deps),
        ]
        let capabilities = childCapabilities
        const currentCapabilities = () => this.capabilitiesFor(subagent, execution.getParentTools?.() ?? parentTools, execution)
        return {
          assertExecutionProtectionReady: execution.assertExecutionProtectionReady,
          prepareTools: execution.prepareTools,
          getResolvedPermissions: execution.getResolvedPermissions,
          tools: () => {
            capabilities = currentCapabilities()
            return capabilities.tools.map(tool => {
              const bound = rebound.find(bound => bound.name === tool.name)
              if (execution.requestTools && bound) return execution.requestTools.wrapChildBound(tool, bound)
              if (execution.requestTools && tool.name === 'Skill') return execution.requestTools.wrapChildSkill(tool, subagent.allowed_skill_ids)
              if (tool.authorization) return authorizeTool(bound ?? tool, { ...tool.authorization, role: 'child' })
              if (tool.name === 'Skill') {
                return authorizeTool({ ...tool, call: async (input, context) => {
                  const skill = currentCapabilities().tools.find(candidate => candidate.name === 'Skill')
                  return skill ? skill.call(input, context) : { output: 'PERMISSION_DENIED: Skill is no longer authorized', isError: true }
                } }, { ...roleAuthorization('child'), check: async input => {
                  await execution.prepareTools?.()
                  const skills = currentCapabilities().skills
                  const name = typeof input.skill === 'string' ? input.skill.trim().toLowerCase() : ''
                  return skills.length > 0 && (name === 'list' || skills.some(skill => skill.name.toLowerCase() === name))
                    ? { allowed: true } : { allowed: false, reason: 'PERMISSION_DENIED: Skill is no longer authorized' }
                } })
              }
              return bound ?? tool
            })
          },
          observeTools: this.observationsDir ? async tools => {
            const parentId = worker.parent_incarnation_id ?? worker.incarnation_id
            if (!parentId) throw new Error('CAPABILITY_UNKNOWN: 缺少父化身身份')
            await persistObservation(observationFile(this.observationsDir!, worker.worker_id, parentId, entityId),
              requestObservation(tools, { role: 'child', impl: 'builtin', source: 'builtin_request', worker_id: worker.worker_id,
                incarnation_id: parentId, subagent_id: entityId, skills: capabilities.skills.map(skill => skill.name),
                constraints: ['子 Agent 角色不含人类投递、桌面控制和继续派发。'] }))
          } : undefined,
          drainExternalInputs: session.drain, hasPendingExternalInputs: session.hasPending,
          onSystemInjection: session.onInjection,
          continueAfterTurn: () => session.continueAfterTurn(),
          stopAcceptingInput: session.stopAcceptingInput,
          close: async () => {
            this.executions.delete(entityId)
            await session.close()
          },
        }
      },
      prompt,
      task_description: input.task,
      subagent_type: subagent.name,
      tools: childCapabilities.tools,
      systemPrompt: childPrompt,
      model: subagent.model.model_id,
      supportsVision: subagent.model.supports_vision,
      ...(subagent.model.max_tokens !== undefined ? { maxTokens: subagent.model.max_tokens } : {}),
      ...(thinkingParam(subagent.model.thinking_level, subagent.model.thinking_custom) !== undefined
        ? { thinking: thinkingParam(subagent.model.thinking_level, subagent.model.thinking_custom) }
        : {}),
      adapter: (() => {
        const rawAdapter = createAdapter({
          endpoint: subagent.model.endpoint,
          apikey: subagent.model.apikey,
          format: subagent.model.format,
          ...(subagent.model.account_id ? { accountId: subagent.model.account_id } : {}),
          ...(subagent.model.provider_id ? { providerId: subagent.model.provider_id } : {}),
          ...(subagent.model.max_concurrency !== undefined ? { maxConcurrency: subagent.model.max_concurrency } : {}),
        })
        return this.usageRecorder
          ? wrapAdapterWithUsageScope(
              rawAdapter,
              {
                recorder: this.usageRecorder,
                actorKind: 'subagent',
                purpose: 'inference',
                ...(worker.manager_key ? { managerKey: worker.manager_key } : {}),
                workerId: worker.worker_id,
              },
              {
                providerId: subagent.model.provider_id,
                format: subagent.model.format,
              },
            )
          : rawAdapter
      })(),
      owner: { friend_id: WORKER_OWNER, worker_id: worker.worker_id, ...(worker.incarnation_id ? { incarnation_id: worker.incarnation_id } : {}) },
      spawned_by_task_id: worker.worker_id,
      registry,
      abortControllers: this.abortControllers,
      permissionConfig: childExecution.permissionConfig,
      resolvedPermissions: childExecution.resolvedPermissions,
      senderIsMaster: false,
      requestCliAuthorization: execution.requestCliAuthorization,
      hookRegistry: this.childHookRegistry(subagent),
      ...(subagent.hook_preset === 'lsp_diagnostics' ? { lspManager: this.lspManager } : {}),
      subTrace: {
        traceStore: this.traceStore,
        parentTraceId: worker.parent_trace_id,
        summaryPrefix: `[${subagent.name}]`,
        redactText: this.redactText,
      },
      onExit: async (info) => {
        const current = await registry.get(info.entity_id)
        if (current?.exit_notification?.status !== 'pending') return
        await this.deliverCompletion?.(worker.worker_id, info.entity_id)
      },
    })
    const record = await registry.get(entityId)
    return {
      isError: false,
      output: JSON.stringify({
        agent_id: entityId,
        status: 'launched',
        ...(record?.type === 'agent' && record.trace_id ? { child_trace_id: record.trace_id } : {}),
      }),
    }
  }

  async sendInput(entityId: string, text: string, context: ToolCallContext): Promise<ToolCallResult> {
    const worker = context.worker_subagent
    const record = await this.requireRegistry().get(entityId)
    if (!worker?.caller_instance_id || record?.type !== 'agent'
      || record.owner.worker_id !== worker.worker_id || record.spawned_by_task_id !== worker.worker_id
      || record.owner.incarnation_id !== worker.incarnation_id || record.owner.subagent_id !== undefined) {
      return { output: 'Entity not found or not accessible', isError: true }
    }
    const execution = this.executions.get(entityId)
    if (execution && execution.callerInstanceId !== worker.caller_instance_id) {
      return { output: 'Entity not found or not accessible', isError: true }
    }
    if (record.status !== 'running' || record.stop_requested_at || context.abortSignal?.aborted
      || !execution?.session.enqueue(text)) {
      return { output: 'Child is ended, closing, cancelled or its execution is unavailable; input not queued.', isError: true }
    }
    return { output: JSON.stringify({ agent_id: entityId, status: 'queued' }), isError: false }
  }

  /** Registry is the durable source; never redirect a child's Shell to the parent inbox. */
  async routeShellExit(entityId: string): Promise<boolean> {
    const record = await this.requireRegistry().get(entityId)
    if (!record?.owner.subagent_id) return false
    const execution = this.executions.get(record.owner.subagent_id)
    if (execution) execution.session.notifyShell()
    else await this.requireRegistry().settleExitNotification(entityId, 'dead_letter', 'subagent_execution_unavailable')
    return true
  }

  async list(workerId: string): Promise<WorkerSubagentSummary[]> {
    const records = await this.requireRegistry().list({ type: 'agent', spawned_by_task_id: workerId })
    return records
      .filter((record): record is BgAgentRegistryRecord => record.type === 'agent' && record.owner.worker_id === workerId)
      .map((record) => summaryOf(workerId, record))
      .sort((left, right) => (right.started_at ?? '').localeCompare(left.started_at ?? ''))
  }

  async renderCompletion(workerId: string, entityId: string): Promise<string> {
    const record = await this.requireRegistry().get(entityId)
    if (record?.type !== 'agent' || record.owner.worker_id !== workerId || record.spawned_by_task_id !== workerId) {
      throw new Error(`Worker child not found: ${entityId}`)
    }
    const detail = record.result_file ? await readFile(record.result_file, 'utf8') : record.error
    const fallback = record.status === 'stalled'
      ? 'Agent restarted; child execution interrupted.'
      : 'No readable result.'
    return this.redactText(`<sub_agent_notification>\n${entityId} (${record.subagent_type ?? 'subagent'}) status=${statusOf(record.status)}: ${detail || record.error || fallback}${record.diagnostics_file ? `\n诊断现场: ${record.diagnostics_file}` : ''}\n</sub_agent_notification>`)
  }

  async get(workerId: string, subagentId: string): Promise<WorkerSubagentSummary | undefined> {
    const record = await this.requireRegistry().get(subagentId)
    if (record?.type !== 'agent' || record.owner.worker_id !== workerId || record.spawned_by_task_id !== workerId) return undefined
    const summary = summaryOf(workerId, record)
    if (!this.observationsDir) return summary
    const fallback = executionObservation({ role: 'child', impl: 'builtin', source: 'legacy', state: 'legacy_unknown', worker_id: workerId, subagent_id: subagentId })
    return { ...summary, execution_observation: await readObservation(observationFile(this.observationsDir, workerId, 'unknown', subagentId), fallback) }
  }

  async readTrace(workerId: string, subagentId: string, cursor?: TraceCursor): Promise<{
    events: NormalizedTraceEvent[]
    nextCursor: TraceCursor
    unavailableReason?: string
  }> {
    const record = await this.requireRegistry().get(subagentId)
    if (record?.type !== 'agent' || record.owner.worker_id !== workerId || record.spawned_by_task_id !== workerId) {
      throw new Error(`worker subagent not found: ${subagentId}`)
    }
    if (!record.trace_id) {
      return { events: [], nextCursor: cursor ?? { offset: 0 }, unavailableReason: 'subagent trace unavailable' }
    }
    const trace = await this.traceStore.getFullTrace(record.trace_id)
    if (!trace) return { events: [], nextCursor: cursor ?? { offset: 0 }, unavailableReason: 'subagent trace expired' }
    const start = cursor?.offset ?? 0
    const events: NormalizedTraceEvent[] = []
    for (let index = start; index < trace.spans.length; index += 1) {
      events.push(...normalizeTraceSpan(trace.spans[index]).map((event) => ({ ...event, source_offset: index })))
    }
    return { events, nextCursor: { offset: trace.spans.length } }
  }

  async stopWorker(workerId: string, incarnationId?: string): Promise<void> {
    const registry = this.requireRegistry()
    const records = await registry.list({ type: 'agent', spawned_by_task_id: workerId })
    await Promise.all(records
      .filter((record): record is BgAgentRegistryRecord => record.type === 'agent' && record.owner.worker_id === workerId && record.owner.incarnation_id === incarnationId && record.status === 'running')
      .map((record) => this.stopAgent(workerId, record.entity_id)))
    // Harness verifies the remaining running records; abort submission is not exit proof.
  }

  async stopAgent(workerId: string, entityId: string): Promise<ToolCallResult> {
    const registry = this.requireRegistry()
    const record = await registry.get(entityId)
    if (record?.type !== 'agent' || record.owner.worker_id !== workerId || record.spawned_by_task_id !== workerId) {
      return { output: `Worker child not found: ${entityId}`, isError: true }
    }
    if (record.status !== 'running') return { output: `Already ${record.status}, no-op`, isError: false }
    const controller = this.abortControllers.get(entityId)
    if (!controller) return { output: `Child ${entityId} controller unavailable; stop not confirmed.`, isError: true }
    const updated = await registry.update(entityId, { stop_requested_at: new Date().toISOString() })
    if (updated?.status !== 'running') return { output: `Already ${updated?.status}, no-op`, isError: false }
    controller.abort()
    return { output: `Child ${entityId}: stop requested; execution exit not confirmed.`, isError: false }
  }

  private capabilitiesFor(
    subagent: SubAgentConfig,
    parentTools: ReadonlyArray<ToolDefinition>,
    execution: BuiltinSubagentExecutionContext,
  ) {
    return buildCapabilitiesForSubAgent({
      parentTools,
      capabilities: subagent.builtin_capabilities,
      allowedMcpServerIds: subagent.allowed_mcp_server_ids,
      allowedSkillIds: subagent.allowed_skill_ids,
      availableSkills: execution.availableSkills,
      getCwd: execution.getCwd,
      allowPermissionGatedSkills: execution.requestTools?.permitsChildUserSkills ?? (execution.getResolvedPermissions?.() ?? execution.resolvedPermissions).tool_access.mcp_skill,
    })
  }

  private requireRegistry(): BgEntityRegistry {
    if (!this.registry) {
      throw new Error('builtin subagent registry is unavailable before AgentHandler initialization')
    }
    return this.registry
  }

  private childHookRegistry(subagent: SubAgentConfig) {
    const registry = createBuiltinWorkerHookRegistry()
    if (subagent.hook_preset === 'lsp_diagnostics') registry.register(createLspDiagnosticsHook())
    return registry
  }
}

function normalizeTraceSpan(span: import('../../types.js').AgentSpan): NormalizedTraceEvent[] {
  const details = (span.details ?? {}) as Record<string, unknown>
  if (span.type === 'context_assembly' && Array.isArray(details.message_batch)) {
    return details.message_batch.flatMap((message) => typeof message?.text !== 'string' ? [] : [{
      ts: span.started_at, kind: 'message' as const, role: 'user' as const,
      summary: message.text.replace(/\s+/g, ' ').trim().slice(0, 200),
      detail: { content: message.text, sender: message.sender, injection_reason: 'external_input' },
    }])
  }
  if (span.type === 'llm_call') {
    const { assistant_text: recordedAssistantText, ...technicalDetails } = details
    const assistantText = typeof recordedAssistantText === 'string'
      ? recordedAssistantText
      : typeof details.output_summary === 'string' ? details.output_summary : undefined
    return [{ ts: span.started_at, kind: 'llm_call', summary: typeof details.stop_reason === 'string' ? `llm ${details.stop_reason}` : 'llm call', detail: technicalDetails }, ...(assistantText ? [{ ts: span.started_at, kind: 'message' as const, role: 'assistant' as const, summary: assistantText.replace(/\s+/g, ' ').trim().slice(0, 200), detail: { content: assistantText } }] : [])]
  }
  if (span.type === 'tool_call') {
    const name = typeof details.tool_name === 'string' ? details.tool_name : 'tool call'
    const input = typeof details.input_summary === 'string' ? details.input_summary : undefined
    const output = typeof details.output_summary === 'string' ? details.output_summary : undefined
    const callId = typeof details.call_id === 'string'
      ? details.call_id
      : output !== undefined ? span.span_id : undefined
    const normalizedDetails = {
      ...details,
      ...(callId !== undefined ? { call_id: callId } : {}),
    }
    return [
      {
        ts: span.started_at,
        kind: 'tool_call',
        role: 'assistant',
        summary: name,
        detail: { ...normalizedDetails, name, ...(input !== undefined ? { input } : {}) },
      },
      ...(output !== undefined ? [{
        ts: span.ended_at ?? span.started_at,
        kind: 'tool_result' as const,
        role: 'user' as const,
        summary: output,
        detail: normalizedDetails,
      }] : []),
    ]
  }
  if (span.type === 'tool_result') {
    const output = typeof details.output_summary === 'string'
      ? details.output_summary
      : typeof details.error === 'string' ? details.error : ''
    const subagentId = typeof details.subagent_id === 'string' ? details.subagent_id : undefined
    return [{
      ts: span.started_at,
      kind: 'tool_result',
      role: 'user',
      summary: output,
      detail: { ...details, output },
      ...(subagentId ? { subagent_id: subagentId } : {}),
    }]
  }
  return [{ ts: span.started_at, kind: 'lifecycle', summary: span.type, detail: details }]
}
