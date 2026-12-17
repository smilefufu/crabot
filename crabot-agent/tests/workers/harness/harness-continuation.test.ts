import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  WorkerHarness,
  WorkerNotFoundError,
  TaskCancelledError,
  ImplAlreadyUsedError,
  type HarnessDeps,
  type SpawnWorkerParams,
} from '../../../src/workers/harness/harness'
import { LedgerStore, managerKeyToFilename } from '../../../src/workers/harness/ledger-store'
import { PersonalWorkerPresences } from '../../../src/workers/harness/personal-worker-presence'
import { WorkspaceManager } from '../../../src/workers/harness/workspace-manager'
import type { LedgerWorker, ManagerKey } from '../../../src/workers/harness/ledger-types'
import type { HarnessEvent } from '../../../src/workers/harness/worker-events'
import { WorkerEventLog } from '../../../src/workers/harness/worker-events'
import { CliInputStallError, WorkerExitedError } from '../../../src/workers/errors'
import { BuiltinWorkerAdapter } from '../../../src/workers/builtin/adapter'
import { BUILTIN_WORKER_PERMISSIONS } from '../../../src/workers/builtin/runtime'
import { assertExecutionPolicy } from '../../../src/workers/execution-policy'
import type { BuiltinRuntimeContext } from '../../../src/workers/builtin/runtime'
import type { LLMAdapter } from '../../../src/engine/llm-adapter-types.js'
import { chunksFromContent } from '../../engine/helpers/mock-stream'
import { sha256CanonicalJson } from 'crabot-shared'
import { observationFile, persistObservation, requestObservation } from '../../../src/permissions/execution-observation'
import type {
  WorkerAdapter,
  WorkerImplId,
  WorkerContractState,
  IncarnationHandle,
  IncarnationRef,
  IncarnationEndReason,
  StateChangeReport,
  SpawnSpec,
  Workspace,
  CapabilityBundle,
  AdapterCapabilities,
  DetectResult,
  NormalizedTraceEvent,
  ResumeOptions,
} from '../../../src/workers/types'

// ---- FakeAdapter：与 Task 7 harness-lifecycle.test.ts 同款可编程桩，本文件独立一份
// （resume/kill/readTerminal 需要按接续场景编程，不复用别的测试文件的实现）。----

function handleKey(h: IncarnationHandle): string {
  return `${h.worker_id}#${h.seq}`
}

interface FakeAdapterOpts {
  readonly implId?: WorkerImplId
  readonly caps?: Partial<AdapterCapabilities>
  readonly onStateChange?: (h: IncarnationHandle, state: WorkerContractState, report?: StateChangeReport) => void
  readonly sendInputBehavior?: (h: IncarnationHandle, text: string, opts?: { raw?: boolean }) => Promise<void> | void
  readonly resumeBehavior?: (prev: IncarnationRef, wakeInput: string) => Promise<IncarnationHandle> | IncarnationHandle
  readonly spawnBehavior?: (spec: SpawnSpec) => Promise<IncarnationHandle> | IncarnationHandle
  readonly provisionBehavior?: (ws: Workspace, caps: CapabilityBundle) => Promise<void> | void
  readonly preflightProvisionBehavior?: (ws: Workspace, caps: CapabilityBundle) => Promise<void> | void
  readonly outputChunk?: string
  readonly acceptedExitReport?: StateChangeReport
  readonly updatedSessionRef?: string
  readonly nativeTrace?: NormalizedTraceEvent[]
}

class FakeAdapter implements WorkerAdapter {
  readonly implId: WorkerImplId
  readonly preflightProvisionCalls: Array<{ ws: Workspace; caps: CapabilityBundle }> = []
  readonly provisionCalls: Array<{ ws: Workspace; caps: CapabilityBundle }> = []
  readonly spawnCalls: SpawnSpec[] = []
  readonly resumeCalls: Array<{ prev: IncarnationRef; wakeInput: string; opts?: ResumeOptions }> = []
  readonly sendInputCalls: Array<{ h: IncarnationHandle; text: string; opts?: { raw?: boolean } }> = []
  readonly killCalls: IncarnationHandle[] = []
  readonly readTerminalCalls: IncarnationHandle[] = []
  readonly readTrace?: WorkerAdapter['readTrace']
  private readonly states = new Map<string, WorkerContractState>()
  private acceptedExitReport?: StateChangeReport
  private updatedSessionRef?: string
  private nextSeq = 1

  constructor(private readonly opts: FakeAdapterOpts = {}) {
    this.implId = opts.implId ?? 'builtin'
    if (opts.nativeTrace) {
      this.readTrace = async (_h, cursor) => {
        const start = cursor?.offset ?? 0
        return {
          events: opts.nativeTrace!.slice(start).map((event, index) => ({ ...event, source_offset: start + index })),
          nextCursor: { offset: opts.nativeTrace!.length },
        }
      }
    }
  }

  async detect(): Promise<DetectResult> {
    return { installed: true, activated: true }
  }

  async preflightProvision(ws: Workspace, caps: CapabilityBundle): Promise<void> {
    this.preflightProvisionCalls.push({ ws, caps })
    await this.opts.preflightProvisionBehavior?.(ws, caps)
  }

  async provision(ws: Workspace, caps: CapabilityBundle): Promise<void> {
    this.provisionCalls.push({ ws, caps })
    await this.opts.provisionBehavior?.(ws, caps)
  }

  async spawn(spec: SpawnSpec): Promise<IncarnationHandle> {
    this.spawnCalls.push(spec)
    if (this.opts.spawnBehavior) {
      const handle = await this.opts.spawnBehavior(spec)
      this.states.set(handleKey(handle), 'running')
      return handle
    }
    const seq = this.nextSeq++
    const handle: IncarnationHandle = { worker_id: spec.worker_id, seq, impl: this.implId, session_ref: `ref-${spec.worker_id}#${seq}` }
    this.states.set(handleKey(handle), 'running')
    return handle
  }

  async resume(prev: IncarnationRef, wakeInput: string, opts?: ResumeOptions): Promise<IncarnationHandle> {
    this.resumeCalls.push({ prev, wakeInput, opts })
    if (this.opts.resumeBehavior) {
      const handle = await this.opts.resumeBehavior(prev, wakeInput)
      this.states.set(handleKey(handle), 'running')
      return handle
    }
    const seq = Math.max(this.nextSeq, prev.seq + 1)
    this.nextSeq = seq + 1
    const handle: IncarnationHandle = { worker_id: prev.worker_id, seq, impl: this.implId, session_ref: `resumed-ref-${prev.worker_id}#${seq}` }
    this.states.set(handleKey(handle), 'running')
    return handle
  }

  async fork(_prev: IncarnationRef, _forkInput: string): Promise<IncarnationHandle> {
    throw new Error('FakeAdapter.fork: not exercised by Task 8 continuation tests')
  }

  async sendInput(h: IncarnationHandle, text: string, opts?: { raw?: boolean }): Promise<void> {
    this.sendInputCalls.push({ h, text, opts })
    if (this.opts.sendInputBehavior) await this.opts.sendInputBehavior(h, text, opts)
    if (this.opts.updatedSessionRef) this.updatedSessionRef = this.opts.updatedSessionRef
    if (this.opts.acceptedExitReport) this.acceptedExitReport = this.opts.acceptedExitReport
  }

  takeUpdatedSessionRef(): string | undefined {
    const value = this.updatedSessionRef
    this.updatedSessionRef = undefined
    return value
  }

  takeAcceptedInputExit(): StateChangeReport | undefined {
    const value = this.acceptedExitReport
    this.acceptedExitReport = undefined
    return value
  }

  async readTerminal(h: IncarnationHandle) {
    this.readTerminalCalls.push(h)
    const text = this.opts.outputChunk ?? ''
    return text
      ? { kind: 'headless_text' as const, text }
      : { kind: 'unavailable' as const, unavailable_reason: 'headless_without_text' }
  }

  async state(h: IncarnationHandle): Promise<WorkerContractState> {
    return this.states.get(handleKey(h)) ?? 'exited'
  }

  async inspectSupervisionActivity(_h: IncarnationHandle, cursor?: { offset: number }) {
    return { kind: 'unknown' as const, next_cursor: cursor ?? { offset: 0 } }
  }

  async kill(h: IncarnationHandle): Promise<void> {
    this.killCalls.push(h)
    this.states.set(handleKey(h), 'exited')
  }

  capabilities(): AdapterCapabilities {
    return { fork: false, revive: false, goalMode: false, subagent: false, structuredTrace: false, ...this.opts.caps }
  }

  /** 测试专用：模拟 adapter 自己触发一次状态回调（镜像真实 adapter 内部调用 deps.onStateChange）。
   *
   * `endReason` 对齐真实 adapter 的 `report.endReason`。三个真实 adapter 的 `transitionExited`
   * 形参本就是**必填**的 `ended_reason`，不存在"退出了却说不出原因"的情况——所以这个桩在
   * `state==='exited'` 时也必须给出一个具体值，缺省取 `'completed'`（化身自然结束、非 kill，
   * 即本文件绝大多数接续用例的剧本：worker 自己干完一轮退出，manager 再投递新消息触发接续）。
   * 需要复现 failed/crashed/killed 的用例显式传 endReason 形参。`report.lastText` 这个桩不模拟
   * （对齐 cc/codex：它们刻意不报）。 */
  emitStateChange(h: IncarnationHandle, state: WorkerContractState, endReason?: IncarnationEndReason): void {
    this.states.set(handleKey(h), state)
    this.opts.onStateChange?.(h, state, state === 'exited' ? { endReason: endReason ?? 'completed' } : undefined)
  }
}

// ---- 测试夹具（与 harness-lifecycle.test.ts 同款：FakeAdapter 桩场景）----

let dataDir: string
let nowValue: number
const events: HarnessEvent[] = []

function now(): string {
  nowValue += 1000
  return new Date(nowValue).toISOString()
}

async function makeHarness(
  depsOverrides: Partial<Pick<HarnessDeps, 'capabilityBundle' | 'builtinSpawnDefaults' | 'validateLegacyContinuationAuth' | 'assertExecutionPolicy' | 'getPersonalWorkerPresences' | 'issueAgentCliCredential'>> = {},
): Promise<{
  harness: WorkerHarness
  ledger: LedgerStore
  adaptersMap: Map<WorkerImplId, WorkerAdapter>
  workersDir: string
}> {
  const ledgersDir = join(dataDir, 'ledgers')
  const workspacesRoot = join(dataDir, 'workspaces')
  const workersDir = join(dataDir, 'workers')
  await fs.mkdir(workspacesRoot, { recursive: true })

  const ledger = new LedgerStore(ledgersDir)
  const profile = join(dataDir, 'profile')
  await fs.mkdir(profile, { recursive: true })
  const workspaces = new WorkspaceManager(workspacesRoot, profile)

  const adaptersMap = new Map<WorkerImplId, WorkerAdapter>()
  const deps: HarnessDeps = {
    adapters: adaptersMap,
    defaultImpl: 'builtin',
    ledger,
    workspaces,
    workersDir,
    now,
    onEvent: (e) => events.push(e),
    // 无回调时 durable 通知不投递、turn_completed 不落 events.jsonl（见 harness-lifecycle 同款注释）
    onOperationNotification: async () => undefined,
    mintActivityCursor: async ({ offset }) => `opaque-activity-${['start', 'one', 'two', 'three'][offset] ?? 'later'}`,
    // 本文件里 FakeAdapter 缺省 implId 就是 'builtin'（多数测试拿它当泛化的"随便一个实现"
    // 桩用，不关心真实 LLM 注入）；handoffIncarnation 的 pre-flight（裁决 B 修复）对目标
    // impl==='builtin' 硬性要求 HarnessDeps.builtinSpawnDefaults，这里给个无害的桩值，
    // 让不专门测这条 pre-flight 的既有用例不受影响。专门测 pre-flight 行为的用例会自建
    // 不含这个字段的 deps（见下面两个 describe 块）。
    builtinSpawnDefaults: () => ({ adapter: {} as LLMAdapter, model: 'test-model', systemPrompt: '', tools: [] }),
    ...depsOverrides,
  }
  const harness = new WorkerHarness(deps)
  return { harness, ledger, adaptersMap, workersDir }
}

function spawnParams(overrides: Partial<SpawnWorkerParams> = {}): SpawnWorkerParams {
  return {
    managerKey: (`test::${'friend-1'}` as ManagerKey),
    title: '测试任务',
    goal: '把活干完',
    prompt: '把活干完',
    origin: { spawned_by_episode: 'wechat::sess-1', trigger_type: 'message' },
    report_to: { channel_id: 'wechat', session_id: 'sess-1' },
    principal_permissions: { ...BUILTIN_WORKER_PERMISSIONS, storage: { workspace_path: overrides.workspace ?? dataDir, access: 'readwrite' } },
    ...overrides,
  }
}

beforeEach(async () => {
  dataDir = await fs.mkdtemp(join(tmpdir(), 'harness-continuation-test-'))
  nowValue = Date.parse('2026-01-01T00:00:00.000Z')
  events.length = 0
})

afterEach(async () => {
  await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 })
})

async function waitUntil(cond: () => Promise<boolean>, timeoutMs = 2000, intervalMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await cond()) return
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error('waitUntil timed out')
}

async function readHandoffPackage(workersDir: string, workerId: string, prompt: string): Promise<Record<string, unknown>> {
  const handoffId = /^Handoff package: ([0-9a-f-]{36})$/m.exec(prompt)?.[1]
  if (!handoffId) throw new Error('spawn prompt did not include a Harness handoff package id')
  return JSON.parse(await fs.readFile(join(workersDir, workerId, 'handoffs', `${handoffId}.json`), 'utf8')) as Record<string, unknown>
}

/** lifecycle_changed 事件的 detail.change 取值（事件面收敛后 handoff 进度节点只落审计日志）。 */
const changeOf = (e: HarnessEvent): string | undefined => (e.detail as { change?: string } | undefined)?.change

/** 读 worker 的 events.jsonl 审计日志（handoff 进度节点等审计事件不走 onEvent 唤醒面）。 */
async function readAuditLog(workersDir: string, workerId: string): Promise<HarnessEvent[]> {
  return new WorkerEventLog(join(workersDir, workerId)).readAll()
}

it.each(['resume', 'handoff'] as const)('project identity, shared files and authority survive %s without creating a second project', async mode => {
  const { harness, adaptersMap, workersDir } = await makeHarness()
  const source = new FakeAdapter({ caps: { revive: mode === 'resume' }, onStateChange: harness.handleStateChange,
    sendInputBehavior: h => { throw new WorkerExitedError(h.worker_id, h.seq) } })
  const target = new FakeAdapter({ implId: 'claude-code', onStateChange: harness.handleStateChange })
  adaptersMap.set('builtin', source); adaptersMap.set('claude-code', target)
  await fs.mkdir(join(dataDir, 'shared-project'))
  const project = await fs.realpath(join(dataDir, 'shared-project'))
  const input = spawnParams({ workspace: project })
  const worker = await harness.spawnWorker(input)
  await fs.writeFile(join(project, 'result.txt'), 'shared result')
  const peer = await harness.spawnWorker(input)
  expect(peer.workspace_id).toBe(worker.workspace_id)
  expect(source.spawnCalls[1].workspace.root).toBe(source.spawnCalls[0].workspace.root)
  expect(source.spawnCalls[1].workspace.runtime_root).not.toBe(source.spawnCalls[0].workspace.runtime_root)
  const contextBefore = JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'context.json'), 'utf8'))
  await harness.sendToWorker(worker.worker_id, 'continue the project')
  const current = (await harness.listWorkers(worker.manager_key)).find(item => item.worker_id === worker.worker_id)!
  expect(current.workspace_id).toBe(worker.workspace_id)
  const catalog = JSON.parse(await fs.readFile(join(dataDir, 'profile/workspace-control/catalog.json'), 'utf8'))
  expect(catalog.workspaces.find((item: { workspace_id: string }) => item.workspace_id === worker.workspace_id).last_used_at).toBe(current.updated_at)
  expect(current.manager_key).toBe(worker.manager_key)
  expect(current.origin).toEqual(worker.origin); expect(current.report_to).toEqual(worker.report_to)
  expect(current.incarnations.every(item => item.workspace === project)).toBe(true)
  const continuation = mode === 'resume' ? source.resumeCalls[0].opts!.workspace : target.spawnCalls[0].workspace
  expect(continuation).toEqual(source.spawnCalls[0].workspace)
  const contextAfter = JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'context.json'), 'utf8'))
  expect(contextAfter.principal_permissions).toEqual(contextBefore.principal_permissions)
  expect(await fs.readFile(join(project, 'result.txt'), 'utf8')).toBe('shared result')
})

describe('current permission updates keep the logical Worker', () => {
  it('builtin worker 权限变化不触发任何 harness 输入：每轮 engine turn 经 prepareTools 实时重解析（2026-11-17~18 事故拆除通知机制）', async () => {
    const initial = { ...structuredClone(BUILTIN_WORKER_PERMISSIONS), storage: { scope: 'all' as const, access: 'readwrite' as const } }
    let current = initial
    const { harness, adaptersMap } = await makeHarness({ resolvePermissions: async () => current, assertExecutionPolicy })
    const adapter = new FakeAdapter({ onStateChange: harness.handleStateChange })
    adaptersMap.set('builtin', adapter)
    await harness.spawnWorker(spawnParams({ principal_permissions: initial }))
    current = { ...initial, tool_access: { ...initial.tool_access, mcp_skill: false } }
    await harness.refreshPermissions()
    expect(adapter.sendInputCalls).toHaveLength(0)
    expect(adapter.killCalls).toHaveLength(0)
    current = initial
    await harness.refreshPermissions()
    expect(adapter.sendInputCalls).toHaveLength(0)
    expect(adapter.killCalls).toHaveLength(0)
  })

  it.each(['builtin', 'claude-code', 'codex'] as const)('%s does not restart a finalized Worker when permissions change', async impl => {
    let current = { ...structuredClone(BUILTIN_WORKER_PERMISSIONS), storage: { scope: 'all' as const, access: 'readwrite' as const } }
    const { harness, adaptersMap, ledger } = await makeHarness({ resolvePermissions: async () => current, assertExecutionPolicy })
    const adapter = new FakeAdapter({ implId: impl, caps: { revive: true }, onStateChange: harness.handleStateChange })
    adaptersMap.set(impl, adapter)
    const worker = await harness.spawnWorker(spawnParams({ impl, principal_permissions: current }))
    await ledger.upsertWorker(worker.manager_key, worker.worker_id, value => ({ ...value!, task: { ...value!.task, status: 'halted',
      halt: { halted_at: now(), halt_reason: 'worker_finalized', worker_self_report: { outcome: 'completed', summary: 'done' } } } }))
    current = { ...current, tool_access: { ...current.tool_access, mcp_skill: false } }
    await harness.refreshPermissions()
    expect(adapter.sendInputCalls).toHaveLength(0)
    expect(adapter.killCalls).toHaveLength(0)
    expect(adapter.resumeCalls).toHaveLength(0)
  })

  it.each(['builtin', 'claude-code', 'codex'] as const)('%s does not apply the same permission change again after host restart', async impl => {
    let current = { ...structuredClone(BUILTIN_WORKER_PERMISSIONS), storage: { scope: 'all' as const, access: 'readwrite' as const } }
    const resolvePermissions = async () => current
    const { harness, adaptersMap, workersDir } = await makeHarness({ resolvePermissions, assertExecutionPolicy })
    const adapter = new FakeAdapter({ implId: impl, caps: { revive: true }, onStateChange: harness.handleStateChange })
    adaptersMap.set(impl, adapter)
    const worker = await harness.spawnWorker(spawnParams({ impl, principal_permissions: current }))
    current = { ...current, tool_access: { ...current.tool_access, mcp_skill: false } }
    await harness.refreshPermissions()
    if (impl === 'builtin') {
      // FakeAdapter does not execute an Engine turn; model its completed tool assembly.
      await persistObservation(observationFile(workersDir, worker.worker_id, worker.incarnations[0].incarnation_id!),
        requestObservation([], { role: 'worker', impl, source: 'builtin_request', worker_id: worker.worker_id,
          incarnation_id: worker.incarnations[0].incarnation_id, authorization_revision: sha256CanonicalJson(current) }))
    }
    const delivered = adapter.sendInputCalls.length, resumed = adapter.resumeCalls.length, stopped = adapter.killCalls.length
    const restored = await makeHarness({ resolvePermissions, assertExecutionPolicy })
    restored.adaptersMap.set(impl, adapter)
    await restored.harness.refreshPermissions()
    expect(adapter.sendInputCalls).toHaveLength(delivered)
    expect(adapter.resumeCalls).toHaveLength(resumed)
    expect(adapter.killCalls).toHaveLength(stopped)
  })

  it.each(['claude-code', 'codex'] as const)('%s stops before reprovisioning and does not revive a closed task', async impl => {
    let current = { ...structuredClone(BUILTIN_WORKER_PERMISSIONS), storage: { scope: 'all' as const, access: 'readwrite' as const } }
    const capabilities = vi.fn(async (_context: unknown) => ({ skills: [], mcp_servers: [] }))
    const { harness, adaptersMap } = await makeHarness({ resolvePermissions: async () => current, capabilityBundle: capabilities, assertExecutionPolicy })
    const adapter = new FakeAdapter({ implId: impl, caps: { revive: true }, onStateChange: harness.handleStateChange })
    adaptersMap.set(impl, adapter)
    const worker = await harness.spawnWorker(spawnParams({ impl, principal_permissions: current }))
    const origin = structuredClone(worker.origin), reportTo = structuredClone(worker.report_to)
    current = { ...current, tool_access: { ...current.tool_access, shell: false } }
    await harness.refreshPermissions()
    expect(adapter.killCalls).toHaveLength(1)
    expect(adapter.resumeCalls).toHaveLength(0)
    expect((await harness.findWorker(worker.worker_id))!.worker.task.status).not.toBe('closed')
    current = { ...current, tool_access: { ...current.tool_access, shell: true, mcp_skill: false } }
    await harness.refreshPermissions()
    expect(adapter.resumeCalls).toHaveLength(1)
    expect(adapter.provisionCalls).toHaveLength(2)
    expect(capabilities.mock.calls.at(-1)![0]).toMatchObject({ worker_id: worker.worker_id, principal_permissions: current })
    const updated = (await harness.findWorker(worker.worker_id))!.worker
    expect(updated.origin).toEqual(origin); expect(updated.report_to).toEqual(reportTo)
    expect(updated.incarnations).toHaveLength(2)
    await harness.refreshPermissions()
    expect(adapter.resumeCalls).toHaveLength(1)
    await harness.killWorker(worker.worker_id)
    current = { ...current, tool_access: { ...current.tool_access, mcp_skill: true } }
    await harness.refreshPermissions()
    expect(adapter.resumeCalls).toHaveLength(1)
  })

  it.each(['claude-code', 'codex'] as const)('%s stops on authority failure and resumes after host restart with the same permissions', async impl => {
    const current = { ...structuredClone(BUILTIN_WORKER_PERMISSIONS), storage: { scope: 'all' as const, access: 'readwrite' as const } }
    let unavailable = false
    const resolvePermissions = async () => { if (unavailable) throw new Error('authority unavailable'); return current }
    const { harness, adaptersMap } = await makeHarness({ resolvePermissions, assertExecutionPolicy })
    const adapter = new FakeAdapter({ implId: impl, caps: { revive: true }, onStateChange: harness.handleStateChange })
    adaptersMap.set(impl, adapter)
    const worker = await harness.spawnWorker(spawnParams({ impl, principal_permissions: current }))
    unavailable = true
    await harness.refreshPermissions()
    expect(adapter.killCalls).toHaveLength(1); expect(adapter.resumeCalls).toHaveLength(0)
    unavailable = false
    const restored = await makeHarness({ resolvePermissions, assertExecutionPolicy })
    restored.adaptersMap.set(impl, adapter)
    await restored.harness.refreshPermissions()
    expect(adapter.resumeCalls).toHaveLength(1)
    expect((await restored.harness.findWorker(worker.worker_id))!.worker.origin).toEqual(worker.origin)
  })

  it.each(['claude-code', 'codex'] as const)('%s cannot start a replacement while carrier stop is unconfirmed', async impl => {
    let current = { ...structuredClone(BUILTIN_WORKER_PERMISSIONS), storage: { scope: 'all' as const, access: 'readwrite' as const } }
    const { harness, adaptersMap } = await makeHarness({ resolvePermissions: async () => current, assertExecutionPolicy })
    const adapter = new FakeAdapter({ implId: impl, caps: { revive: true }, onStateChange: harness.handleStateChange })
    adaptersMap.set(impl, adapter)
    const worker = await harness.spawnWorker(spawnParams({ impl, principal_permissions: current }))
    vi.spyOn(adapter, 'kill').mockResolvedValue(undefined)
    current = { ...current, tool_access: { ...current.tool_access, mcp_skill: false } }
    await harness.refreshPermissions()
    expect(adapter.kill).toHaveBeenCalledOnce()
    expect(adapter.resumeCalls).toHaveLength(0)
    expect(adapter.provisionCalls).toHaveLength(1)
    expect((await harness.findWorker(worker.worker_id))!.worker.incarnations).toHaveLength(1)
  })
})

describe('WorkerHarness — 透明接续：revive (capabilities().revive === true)', () => {
  it('CLI 接续重新装配当前配置，配置未变时观察 revision 保持一致', async () => {
    const { harness, adaptersMap, workersDir } = await makeHarness({ assertExecutionPolicy })
    const fake = new FakeAdapter({ implId: 'codex', caps: { revive: true }, onStateChange: harness.handleStateChange })
    adaptersMap.set('codex', fake)
    const worker = await harness.spawnWorker(spawnParams({ impl: 'codex', principal_permissions: {
      ...BUILTIN_WORKER_PERMISSIONS, storage: { scope: 'all', access: 'readwrite' },
    } }))
    const read = async (id: string) => JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'observations', `${id}.json`), 'utf8'))
    const first = await read(worker.incarnations[0].incarnation_id!)
    let previous = worker.incarnations[0]
    const observations = []
    for (let turn = 0; turn < 2; turn++) {
      fake.emitStateChange({ worker_id: worker.worker_id, seq: previous.seq, impl: 'codex', session_ref: previous.session_ref }, 'exited')
      await waitUntil(async () => (await harness.listWorkers('test::friend-1'))[0].incarnations.at(-1)?.state === 'exited')
      await harness.sendToWorker(worker.worker_id, '继续执行')
      const [revived] = await harness.listWorkers('test::friend-1')
      previous = revived.incarnations.at(-1)!
      observations.push(await read(previous.incarnation_id!))
    }
    expect(observations[0].revision).toBe(first.revision)
    expect(observations[1].revision).toBe(observations[0].revision)
    expect(observations[1].constraints).toEqual(first.constraints)
    expect(observations[1].mcp_servers).toEqual(first.mcp_servers)
    expect(observations[1].skills).toEqual(first.skills)
    expect(observations[1].native_tools).toBeNull()
    expect(fake.provisionCalls).toHaveLength(3)
  })

  it('台账主线化身已 exited → adapter.resume 被调用（prevRef 用主线化身的 handle）→ 新化身入主线链 → sendToWorker 无感返回 → 事件 resumed', async () => {
    const { harness, adaptersMap } = await makeHarness()
    const fake = new FakeAdapter({ caps: { revive: true }, onStateChange: harness.handleStateChange })
    adaptersMap.set('builtin', fake)

    const worker = await harness.spawnWorker(spawnParams())
    const mainlineHandle: IncarnationHandle = { worker_id: worker.worker_id, seq: 1, impl: 'builtin', session_ref: `ref-${worker.worker_id}#1` }

    // 化身自然结束（非 kill）→ processStateChange 把台账主线化身落 exited(completed)。
    fake.emitStateChange(mainlineHandle, 'exited')
    await waitUntil(async () => {
      const [w] = await harness.listWorkers((`test::${'friend-1'}` as ManagerKey))
      return w.incarnations[0].state === 'exited'
    })
    events.length = 0
    fake.sendInputCalls.length = 0

    // sendToWorker 命中终态化身：deliver() 在调用 adapter.sendInput 之前就发现台账已
    // exited，直接走透明接续，resume 被调用、adapter.sendInput 完全不会被触碰。
    await expect(harness.sendToWorker(worker.worker_id, '还有件事要办')).resolves.toBeUndefined()

    expect(fake.sendInputCalls).toHaveLength(0)
    expect(fake.resumeCalls).toHaveLength(1)
    expect(fake.resumeCalls[0].prev).toMatchObject({ worker_id: worker.worker_id, seq: 1, session_ref: mainlineHandle.session_ref })
    expect(fake.resumeCalls[0].wakeInput).toMatch(/^还有件事要办\n\n<workspace-git-observation>/)

    const [w] = await harness.listWorkers((`test::${'friend-1'}` as ManagerKey))
    expect(w.incarnations).toHaveLength(2)
    expect(w.incarnations[1].forked_from).toBeUndefined() // 入主线链，不是侧问分支
    expect(w.incarnations[1].state).toBe('running')
    expect(w.incarnations[1].impl).toBe('builtin')
    expect(w.task.status).toBe('running') // 终态化身之上接续，task 重新回到 running

    const resumedEvents = events.filter((e) => e.kind === 'lifecycle_changed')
    expect(resumedEvents).toHaveLength(1)
    expect(resumedEvents[0].detail).toMatchObject({ change: 'resumed' })
    expect(resumedEvents[0].seq).toBe(w.incarnations[1].seq)
  })

  it('新 revive 化身读取最新 AGENTS.md，旧化身快照保持不可变', async () => {
    const workspace = join(dataDir, 'revive-workspace')
    const firstRules = '# 第一版规则\n'
    const secondRules = '# 第二版规则\n'
    await fs.mkdir(workspace, { recursive: true })
    await fs.writeFile(join(workspace, 'AGENTS.md'), firstRules)
    const { harness, adaptersMap, workersDir } = await makeHarness()
    const fake = new FakeAdapter({ caps: { revive: true }, onStateChange: harness.handleStateChange })
    adaptersMap.set('builtin', fake)

    const worker = await harness.spawnWorker(spawnParams({ workspace }))
    const source = worker.incarnations[0]
    expect(fake.spawnCalls[0].workspace_instructions?.text).toBe(firstRules)

    await fs.writeFile(join(workspace, 'AGENTS.md'), secondRules)
    expect(await fs.readFile(
      join(workersDir, worker.worker_id, 'workspace-instructions', `${source.incarnation_id}.md`),
      'utf-8',
    )).toBe(firstRules)

    fake.emitStateChange({
      worker_id: worker.worker_id,
      incarnation_id: source.incarnation_id,
      seq: source.seq,
      impl: source.impl,
      session_ref: source.session_ref,
    }, 'exited')
    await waitUntil(async () => (await harness.listWorkers((`test::${'friend-1'}` as ManagerKey)))[0].task.status === 'halted')
    await harness.sendToWorker(worker.worker_id, '按最新规则继续')

    expect(fake.resumeCalls[0].opts?.workspace_instructions?.text).toBe(secondRules)
    const [revived] = await harness.listWorkers((`test::${'friend-1'}` as ManagerKey))
    const target = revived.incarnations[1]
    expect(await fs.readFile(
      join(workersDir, worker.worker_id, 'workspace-instructions', `${target.incarnation_id}.md`),
      'utf-8',
    )).toBe(secondRules)
    expect(await fs.readlink(join(workspace, 'CLAUDE.md'))).toBe('AGENTS.md')
  })

  it('升级后首次 CLI复活先建立源 session 基线，不重放旧 activity', async () => {
    const nativeTrace: NormalizedTraceEvent[] = [
      { ts: '2026-08-21T00:00:00.000Z', kind: 'message', role: 'assistant', summary: '旧化身的第一段输出' },
      { ts: '2026-08-21T00:01:00.000Z', kind: 'message', role: 'assistant', summary: '旧化身的第二段输出' },
    ]
    const { harness, adaptersMap, workersDir } = await makeHarness()
    const fake = new FakeAdapter({
      implId: 'claude-code',
      caps: { revive: true },
      nativeTrace,
      onStateChange: harness.handleStateChange,
      resumeBehavior: (prev) => ({
        worker_id: prev.worker_id,
        seq: prev.seq + 1,
        impl: 'claude-code',
        session_ref: prev.session_ref,
      }),
    })
    adaptersMap.set('claude-code', fake)
    const worker = await harness.spawnWorker(spawnParams({ impl: 'claude-code' }))
    const source = worker.incarnations[0]
    const sourceHandle: IncarnationHandle = {
      worker_id: worker.worker_id,
      incarnation_id: source.incarnation_id,
      seq: source.seq,
      impl: 'claude-code',
      session_ref: source.session_ref,
    }
    const activityStore = (harness as unknown as {
      nativeActivityStore: { cursor(workerId: string, incarnationId: string): Promise<number> }
    }).nativeActivityStore

    fake.emitStateChange(sourceHandle, 'exited')
    await waitUntil(async () => (await harness.listWorkers((`test::${'friend-1'}` as ManagerKey)))[0].task.status === 'halted')

    await harness.sendToWorker(worker.worker_id, '继续执行')
    const [revived] = await harness.listWorkers((`test::${'friend-1'}` as ManagerKey))
    const target = revived.incarnations[1]
    const targetHandle: IncarnationHandle = {
      worker_id: worker.worker_id,
      incarnation_id: target.incarnation_id,
      seq: target.seq,
      impl: 'claude-code',
      session_ref: target.session_ref,
    }
    expect(await activityStore.cursor(worker.worker_id, source.incarnation_id!)).toBe(2)
    expect(await activityStore.cursor(worker.worker_id, target.incarnation_id!)).toBe(2)

    events.length = 0
    harness.handleNativeActivity(targetHandle)
    await harness.sendToWorker(worker.worker_id, '同锁屏障')
    expect(events.some((event) => event.kind === 'activity_available')).toBe(false)

    nativeTrace.push({ ts: '2026-08-21T00:02:00.000Z', kind: 'message', role: 'assistant', summary: '复活后的新输出' })
    harness.handleStateChange(targetHandle, 'idle', { completionSource: 'claude_stop' })
    await waitUntil(async () => (await harness.getWorkerTurn(worker.worker_id))?.incarnation_id === target.incarnation_id)

    const turn = await harness.getWorkerTurn(worker.worker_id)
    expect(turn).toMatchObject({ activity_from: '2', activity_through: '3' })
    if (!turn) throw new Error('expected resumed worker turn')
    await expect(harness.getWorkerTurnActivities(turn)).resolves.toEqual({
      events: [expect.objectContaining({ summary: '复活后的新输出', source_offset: 2 })],
    })
    const activityState = JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8')) as {
      activities: Array<{ incarnation_id: string; summary: string; source_offset?: number }>
    }
    expect(activityState.activities.filter((activity) => activity.incarnation_id === target.incarnation_id)).toEqual([
      expect.objectContaining({ summary: '复活后的新输出', source_offset: 2 }),
    ])
  })

  it('CLI 接续后首个回合的 activity 不被重启 seed 跳过', async () => {
    const nativeTrace: NormalizedTraceEvent[] = [
      { ts: '2026-08-21T00:00:00.000Z', kind: 'message', role: 'assistant', summary: '旧化身输出' },
    ]
    const { harness, adaptersMap } = await makeHarness()
    const fake = new FakeAdapter({
      implId: 'claude-code',
      caps: { revive: true },
      nativeTrace,
      onStateChange: harness.handleStateChange,
      resumeBehavior: (prev) => ({
        worker_id: prev.worker_id,
        seq: prev.seq + 1,
        impl: 'claude-code',
        session_ref: prev.session_ref,
      }),
    })
    adaptersMap.set('claude-code', fake)
    const worker = await harness.spawnWorker(spawnParams({ impl: 'claude-code' }))
    const source = worker.incarnations[0]
    fake.emitStateChange({
      worker_id: worker.worker_id, incarnation_id: source.incarnation_id, seq: source.seq,
      impl: 'claude-code', session_ref: source.session_ref,
    }, 'exited')
    await waitUntil(async () => (await harness.listWorkers((`test::${'friend-1'}` as ManagerKey)))[0].task.status === 'halted')

    await harness.sendToWorker(worker.worker_id, '继续执行')
    const target = (await harness.listWorkers((`test::${'friend-1'}` as ManagerKey)))[0].incarnations[1]
    const targetHandle: IncarnationHandle = {
      worker_id: worker.worker_id, incarnation_id: target.incarnation_id, seq: target.seq,
      impl: 'claude-code', session_ref: target.session_ref,
    }
    nativeTrace.push({ ts: '2026-08-21T00:02:00.000Z', kind: 'message', role: 'assistant', summary: '接续后首个回合输出' })
    events.length = 0
    harness.handleNativeActivity(targetHandle)
    await waitUntil(async () =>
      (await harness.getPersistedNativeActivityTrace(worker.worker_id, target.incarnation_id!, { offset: 1 })).events.length > 0)
    const persisted = await harness.getPersistedNativeActivityTrace(worker.worker_id, target.incarnation_id!, { offset: 1 })
    expect(persisted.events).toEqual([expect.objectContaining({ summary: '接续后首个回合输出' })])
  })

  it('resume首投accepted后同步completed：新化身与task按endReason落completed', async () => {
    const { harness, adaptersMap } = await makeHarness()
    const fake = new FakeAdapter({
      caps: { revive: true },
      onStateChange: harness.handleStateChange,
      resumeBehavior: (prev) => ({
        worker_id: prev.worker_id,
        seq: 2,
        impl: 'builtin',
        session_ref: `resumed-${prev.worker_id}`,
        initial_input: {
          control_state: 'exited',
          disposition: 'accepted',
          report: { endReason: 'completed' },
        },
      }),
    })
    adaptersMap.set('builtin', fake)
    const worker = await harness.spawnWorker(spawnParams())
    const h: IncarnationHandle = { worker_id: worker.worker_id, seq: 1, impl: 'builtin', session_ref: `ref-${worker.worker_id}#1` }
    fake.emitStateChange(h, 'exited')
    await waitUntil(async () => (await harness.listWorkers((`test::${'friend-1'}` as ManagerKey)))[0].task.status === 'halted')

    await harness.sendToWorker(worker.worker_id, 'continue')
    const [settled] = await harness.listWorkers((`test::${'friend-1'}` as ManagerKey))
    expect(settled.task.status).toBe('halted')
    expect(settled.incarnations[1]).toMatchObject({ state: 'exited', ended_reason: 'completed' })
  })

  it('resume首投not_pasted保留原durable receipt，kill后结算dead-letter', async () => {
    const { harness, adaptersMap } = await makeHarness()
    const fake = new FakeAdapter({
      caps: { revive: true },
      onStateChange: harness.handleStateChange,
      resumeBehavior: (prev) => ({
        worker_id: prev.worker_id,
        seq: 2,
        impl: 'builtin',
        session_ref: `resumed-${prev.worker_id}`,
        initial_input: {
          control_state: 'waiting_action',
          disposition: 'not_pasted',
          report: { waitReason: 'input_surface_unavailable' },
        },
      }),
    })
    adaptersMap.set('builtin', fake)
    const worker = await harness.spawnWorker(spawnParams())
    fake.emitStateChange({ worker_id: worker.worker_id, seq: 1, impl: 'builtin', session_ref: `ref-${worker.worker_id}#1` }, 'exited')
    await waitUntil(async () => (await harness.listWorkers((`test::${'friend-1'}` as ManagerKey)))[0].task.status === 'halted')
    const settlements: string[] = []

    await harness.sendToWorker(worker.worker_id, 'durable bg', {
      dedupeKey: 'bg-shell:resume-not-pasted',
      onSettled: async (settlement) => { settlements.push(settlement) },
    })
    expect(settlements).toEqual([])

    await harness.killWorker(worker.worker_id, 'test')
    expect(settlements).toEqual(['dead_letter'])
  })

  it('resume首投exited+not_pasted不提前结算durable receipt，继续接续到真正accepted', async () => {
    const { harness, adaptersMap } = await makeHarness()
    let resumeCount = 0
    const fake = new FakeAdapter({
      caps: { revive: true },
      onStateChange: harness.handleStateChange,
      resumeBehavior: (prev) => {
        resumeCount++
        if (resumeCount === 1) {
          return {
            worker_id: prev.worker_id,
            seq: 2,
            impl: 'builtin',
            session_ref: `resumed-${prev.worker_id}-2`,
            initial_input: {
              control_state: 'exited',
              disposition: 'not_pasted',
              report: { endReason: 'crashed' },
            },
          }
        }
        return {
          worker_id: prev.worker_id,
          seq: 3,
          impl: 'builtin',
          session_ref: `resumed-${prev.worker_id}-3`,
          initial_input: { control_state: 'running', disposition: 'accepted' },
        }
      },
    })
    adaptersMap.set('builtin', fake)
    const worker = await harness.spawnWorker(spawnParams())
    fake.emitStateChange({ worker_id: worker.worker_id, seq: 1, impl: 'builtin', session_ref: `ref-${worker.worker_id}#1` }, 'exited')
    await waitUntil(async () => (await harness.listWorkers((`test::${'friend-1'}` as ManagerKey)))[0].task.status === 'halted')
    const settlements: string[] = []

    await harness.sendToWorker(worker.worker_id, 'durable terminal retry', {
      dedupeKey: 'bg-shell:resume-terminal-not-pasted',
      onSettled: async (settlement) => { settlements.push(settlement) },
    })

    expect(fake.resumeCalls).toHaveLength(2)
    expect(settlements).toEqual(['delivered'])
    const [settled] = await harness.listWorkers((`test::${'friend-1'}` as ManagerKey))
    expect(settled.incarnations[settled.incarnations.length - 1]).toMatchObject({
      seq: 3,
      state: 'running',
    })
  })

  it('resume首投pending_in_ui保留原durable receipt，raw提交后才结算delivered', async () => {
    const { harness, adaptersMap } = await makeHarness()
    const fake = new FakeAdapter({
      caps: { revive: true },
      onStateChange: harness.handleStateChange,
      resumeBehavior: (prev) => ({
        worker_id: prev.worker_id,
        seq: 2,
        impl: 'builtin',
        session_ref: `resumed-${prev.worker_id}`,
        initial_input: {
          control_state: 'waiting_action',
          disposition: 'pending_in_ui',
          report: { waitReason: 'input_pending' },
        },
      }),
    })
    adaptersMap.set('builtin', fake)
    const worker = await harness.spawnWorker(spawnParams())
    fake.emitStateChange({ worker_id: worker.worker_id, seq: 1, impl: 'builtin', session_ref: `ref-${worker.worker_id}#1` }, 'exited')
    await waitUntil(async () => (await harness.listWorkers((`test::${'friend-1'}` as ManagerKey)))[0].task.status === 'halted')
    const settlements: string[] = []

    await harness.sendToWorker(worker.worker_id, 'durable bg', {
      dedupeKey: 'bg-shell:resume-pending',
      onSettled: async (settlement) => { settlements.push(settlement) },
    })
    expect(settlements).toEqual([])

    await harness.sendToWorker(worker.worker_id, 'Enter', { raw: true })
    expect(settlements).toEqual(['delivered'])
  })

  it('adapter.sendInput 抛 WorkerExitedError（台账还没追上）→ 同样透明接续，事件 resumed', async () => {
    const { harness, adaptersMap } = await makeHarness()
    const fake = new FakeAdapter({
      caps: { revive: true },
      onStateChange: harness.handleStateChange,
      sendInputBehavior: (h) => {
        throw new WorkerExitedError(h.worker_id, h.seq)
      },
    })
    adaptersMap.set('builtin', fake)

    const worker = await harness.spawnWorker(spawnParams())
    events.length = 0

    await expect(harness.sendToWorker(worker.worker_id, '继续')).resolves.toBeUndefined()

    expect(fake.sendInputCalls).toHaveLength(1) // 确实尝试过一次正常投递，才捕获到 WorkerExitedError
    expect(fake.resumeCalls).toHaveLength(1)
    const resumedEvents = events.filter((e) => e.kind === 'lifecycle_changed')
    expect(resumedEvents).toHaveLength(1)
    expect(resumedEvents[0].detail).toMatchObject({ change: 'resumed' })
  })

  it('adapter.sendInput 抛 WorkerExitedError 时台账主线化身仍是 running（迟到状态回调没追上）→ revive 前先把旧化身回填终态，不再永久卡在 running（评审 PoC 实证的修复）', async () => {
    const { harness, adaptersMap } = await makeHarness()
    const fake = new FakeAdapter({
      caps: { revive: true },
      onStateChange: harness.handleStateChange,
      sendInputBehavior: (h) => {
        throw new WorkerExitedError(h.worker_id, h.seq)
      },
    })
    adaptersMap.set('builtin', fake)

    const worker = await harness.spawnWorker(spawnParams())
    // 没有触发过任何 fake.emitStateChange —— 台账里 incarnations[0].state 此刻仍是
    // 'running'（spawnWorker 落定后就是 running），模拟"adapter 内部已经退出，但迟到的
    // 状态回调还没追上"的竞态：这正是评审 PoC 复现的场景。
    const before = (await harness.listWorkers((`test::${'friend-1'}` as ManagerKey)))[0]
    expect(before.incarnations[0].state).toBe('running')
    expect(before.incarnations[0].ended_at).toBeUndefined()
    events.length = 0

    await expect(harness.sendToWorker(worker.worker_id, '继续')).resolves.toBeUndefined()

    const [w] = await harness.listWorkers((`test::${'friend-1'}` as ManagerKey))
    expect(w.incarnations).toHaveLength(2)
    // 修复点：旧化身（seq=1）不再永久卡在 running —— revive 之前已经被回填了终态。
    const oldEntry = w.incarnations[0]
    expect(oldEntry.state).toBe('exited')
    expect(oldEntry.ended_at).toBeTruthy()
    // 这里的 'completed' 是**兜底缺省**：本用例的桩抛的 WorkerExitedError 不带 ended_reason，
    // 对应真实场景是"重启后 adapter 常驻 runtime 表为空、连落盘 meta 都读不回来"，此时
    // adapter 确实无原因可给。带得出原因的场景见下一条用例。
    expect(oldEntry.ended_reason).toBe('completed')

    // 之后即便迟到的状态回调才追上来，也不应该覆盖已经回填的终态记录 —— 此时台账主线
    // 已经换成 revive 产出的新化身（mainline.seq 已前进），processStateChange 的既有短路
    // 规则（mainline.seq !== h.seq）会把这条迟到回调当成"非当前主线化身的迟到回调"忽略，
    // 但这不是本测试要验证的点：本测试要证明的是旧化身在 revive 时已经同步回填，不依赖
    // 这条本就可能永远不会到达的迟到回调。
    const staleHandle: IncarnationHandle = {
      worker_id: worker.worker_id,
      seq: 1,
      impl: 'builtin',
      session_ref: oldEntry.session_ref,
    }
    fake.emitStateChange(staleHandle, 'exited')
    await new Promise((resolve) => setTimeout(resolve, 20))
    const [w2] = await harness.listWorkers((`test::${'friend-1'}` as ManagerKey))
    expect(w2.incarnations[0].ended_reason).toBe('completed')
  })

  it('WorkerExitedError 带着 adapter 侧的 ended_reason=failed 时，revive 前的回填记 failed，不再记成 completed', async () => {
    // 上一条用例的兜底缺省（'completed'）曾经是**唯一**行为：WorkerExitedError 不携带原因，
    // reviveIncarnation 只能硬编码。真实场景里 adapter 是知道的——builtin 的 sendInput 在
    // `instance.state === 'exited'` 时手上就有 `instance.ended_reason`（finish_task 写进去
    // 的结构化真值），cc/codex 同理有 `runtime.ended_reason`。现在这个真值随错误上抛。
    const { harness, adaptersMap } = await makeHarness()
    const fake = new FakeAdapter({
      caps: { revive: true },
      onStateChange: harness.handleStateChange,
      sendInputBehavior: (h) => {
        throw new WorkerExitedError(h.worker_id, h.seq, 'failed')
      },
    })
    adaptersMap.set('builtin', fake)

    const worker = await harness.spawnWorker(spawnParams())
    // 同上一条：台账主线此刻仍是 running（迟到的状态回调没追上），所以 revive 的回填段
    // 会真正触发——这正是原来把失败记成成功的那一处。
    const before = (await harness.listWorkers((`test::${'friend-1'}` as ManagerKey)))[0]
    expect(before.incarnations[0].state).toBe('running')

    await expect(harness.sendToWorker(worker.worker_id, '继续')).resolves.toBeUndefined()

    const [w] = await harness.listWorkers((`test::${'friend-1'}` as ManagerKey))
    expect(w.incarnations).toHaveLength(2)
    expect(w.incarnations[0].state).toBe('exited')
    expect(w.incarnations[0].ended_reason).toBe('failed')
    // 接续本身照常发生：回填的是"上一棒怎么结束的"，不是"这次接续要不要做"。
    expect(fake.resumeCalls).toHaveLength(1)
    expect(w.incarnations[1].state).toBe('running')
  })

  it('台账已经记着 failed 的化身触发 revive → 回填段不动它，终态记录不被 completed 覆盖', async () => {
    // 另一条到达 revive 的路径：状态回调已经追上（台账里就是 exited/failed），此时
    // reviveIncarnation 的回填段按既有规则整段跳过。钉住"接续不会把已确证的失败洗成成功"。
    const { harness, adaptersMap } = await makeHarness()
    const fake = new FakeAdapter({ caps: { revive: true }, onStateChange: harness.handleStateChange })
    adaptersMap.set('builtin', fake)

    const worker = await harness.spawnWorker(spawnParams())
    const h: IncarnationHandle = { worker_id: worker.worker_id, seq: 1, impl: 'builtin', session_ref: `ref-${worker.worker_id}#1` }
    fake.emitStateChange(h, 'exited', 'failed')
    await waitUntil(async () => {
      const [w] = await harness.listWorkers((`test::${'friend-1'}` as ManagerKey))
      return w.task.status === 'halted'
    })

    await expect(harness.sendToWorker(worker.worker_id, '再试一次')).resolves.toBeUndefined()

    const [w] = await harness.listWorkers((`test::${'friend-1'}` as ManagerKey))
    expect(w.incarnations).toHaveLength(2)
    expect(w.incarnations[0].ended_reason).toBe('failed') // 没被洗成 completed
    expect(fake.resumeCalls).toHaveLength(1)
  })
})

describe('WorkerHarness — 透明接续：handoff (capabilities().revive === false)', () => {
  it('私有 package 含任务/来源会话事实，新化身获得受限摘要且不读写 HANDOFF.md，旧化身标 superseded', async () => {
    const { harness, adaptersMap, workersDir } = await makeHarness()
    const fake = new FakeAdapter({
      caps: { revive: false },
      onStateChange: harness.handleStateChange,
      sendInputBehavior: (h) => {
        throw new WorkerExitedError(h.worker_id, h.seq)
      },
    })
    adaptersMap.set('builtin', fake)
    // 三轮 review 修复后，revive:false 的自动 handoff 不再"原 impl 沿用"（mainline.impl 在
    // worker.incarnations 里必然已经用过，沿用会被 ImplAlreadyUsedError pre-flight 拒绝），
    // 而是改选一个该 worker 尚未用过的实现（pickUnusedImpl）——必须再注册一个未用过的
    // adapter，否则 handoff 会因为"全都用过"而抛 ImplAlreadyUsedError，无法测到 handoff 本体。
    const target = new FakeAdapter({ implId: 'claude-code', onStateChange: harness.handleStateChange })
    adaptersMap.set('claude-code', target)

    const worker = await harness.spawnWorker(spawnParams({ principal_permissions: {
      tool_access: { file_io: true, shell: true, task: false, browser: false, remote_exec: false, desktop: false, memory: false, messaging: false, mcp_skill: false },
      cli_access: {} as never, storage: { workspace_path: dataDir, access: 'readwrite' }, memory_scopes: [],
    } }))
    const workspaceRoot = worker.incarnations[0].workspace
    const latestRules = '# Handoff 前更新的规则\n'
    await fs.writeFile(join(workspaceRoot, 'AGENTS.md'), latestRules)
    events.length = 0

    await expect(harness.sendToWorker(worker.worker_id, '接着把剩下的做完')).resolves.toBeUndefined()

    // resume 完全没被调用（revive:false 分支）；handoff 走的是 spawn，且目标是未用过的
    // 'claude-code'（不是原 impl 'builtin'）。
    expect(fake.resumeCalls).toHaveLength(0)
    expect(target.resumeCalls).toHaveLength(0)
    expect(target.spawnCalls).toHaveLength(1)
    const handoffSpawn = target.spawnCalls[0]
    expect(handoffSpawn.workspace_instructions).toBeUndefined()
    expect(handoffSpawn.prompt).toContain('Handoff package:')
    expect(handoffSpawn.prompt).not.toContain('HANDOFF.md')
    expect(handoffSpawn.prompt).toContain('接着把剩下的做完')
    expect(handoffSpawn.workspace_git).toMatchObject({ worker_id: worker.worker_id,
      incarnation_id: handoffSpawn.incarnation_id, workspace_root: workspaceRoot, baseline: { state: { status: 'not_repository' } } })
    expect(handoffSpawn.workspace_git!.incarnation_id).not.toBe(worker.incarnations[0].incarnation_id)

    const handoff = await readHandoffPackage(workersDir, worker.worker_id, handoffSpawn.prompt)
    expect(handoff).toMatchObject({
      worker_id: worker.worker_id,
      package_id: expect.any(String),
      source_incarnation_id: worker.incarnations[0].incarnation_id,
      workspace: workspaceRoot,
      sources: ['ledger'],
      evidence: expect.arrayContaining([
        expect.objectContaining({ source: 'ledger', reference: expect.stringContaining('task:') }),
      ]),
      unavailable: expect.arrayContaining(['native_session: adapter has no structured trace reader']),
      summary: expect.stringContaining('Task: 测试任务'),
    })
    expect(Object.keys(handoff).sort()).toEqual([
      'created_at', 'evidence', 'package_id', 'source_incarnation_id', 'sources', 'summary', 'unavailable', 'worker_id', 'workspace',
    ])
    expect(fake.readTerminalCalls).toHaveLength(0)
    await expect(fs.stat(join(workspaceRoot, 'HANDOFF.md'))).rejects.toMatchObject({ code: 'ENOENT' })

    // 旧化身（seq=1，impl='builtin'）标 superseded：源化身在台账里还非终态时，先 kill 再落
    // exited(superseded)。
    expect(fake.killCalls).toHaveLength(1)
    expect(fake.killCalls[0].seq).toBe(1)
    const [w] = await harness.listWorkers((`test::${'friend-1'}` as ManagerKey))
    const oldEntry = w.incarnations.find((i) => i.seq === 1)!
    expect(oldEntry.state).toBe('exited')
    expect(oldEntry.ended_reason).toBe('superseded')

    // 新化身入主线链，impl 是改选出来的 'claude-code'。
    const newEntry = w.incarnations[w.incarnations.length - 1]
    expect(newEntry).toMatchObject({ workspace_git: handoffSpawn.workspace_git!.baseline })
    expect(newEntry.impl).toBe('claude-code')
    expect(newEntry.forked_from).toBeUndefined()
    expect(newEntry.state).toBe('running')
    expect(newEntry.workspace_instructions.source).toBe('agents_md')
    expect(await fs.readFile(
      join(workersDir, worker.worker_id, 'workspace-instructions', `${newEntry.incarnation_id}.md`),
      'utf-8',
    )).toBe(latestRules)
    expect(await fs.readlink(join(workspaceRoot, 'CLAUDE.md'))).toBe('AGENTS.md')
    expect(w.task.status).toBe('running')

    // handoff 进度节点（handoff_started / superseded）已降为审计事件：不出现在唤醒面，
    // 只落 events.jsonl。
    const audit = await readAuditLog(workersDir, worker.worker_id)
    const handoffEvents = audit.filter((e) => e.kind === 'lifecycle_changed' && changeOf(e) === 'handoff_started')
    expect(handoffEvents).toHaveLength(1)
    expect(handoffEvents[0].seq).toBe(1)
    const supersededEvents = audit.filter((e) => e.kind === 'lifecycle_changed' && changeOf(e) === 'superseded')
    expect(supersededEvents).toHaveLength(1)
  })

  it('handoff目标首投accepted后同步completed：新化身与task按endReason落completed', async () => {
    const { harness, adaptersMap } = await makeHarness()
    const source = new FakeAdapter({
      caps: { revive: false },
      onStateChange: harness.handleStateChange,
      sendInputBehavior: (h) => { throw new WorkerExitedError(h.worker_id, h.seq) },
    })
    const target = new FakeAdapter({
      implId: 'claude-code',
      onStateChange: harness.handleStateChange,
      spawnBehavior: (spec) => ({
        worker_id: spec.worker_id,
        seq: 1,
        impl: 'claude-code',
        session_ref: `target-${spec.worker_id}`,
        initial_input: {
          control_state: 'exited',
          disposition: 'accepted',
          report: { endReason: 'completed' },
        },
      }),
    })
    adaptersMap.set('builtin', source)
    adaptersMap.set('claude-code', target)
    const worker = await harness.spawnWorker(spawnParams())

    await harness.sendToWorker(worker.worker_id, 'continue')
    const [settled] = await harness.listWorkers((`test::${'friend-1'}` as ManagerKey))
    expect(settled.task.status).toBe('halted')
    expect(settled.incarnations[settled.incarnations.length - 1]).toMatchObject({
      impl: 'claude-code',
      state: 'exited',
      ended_reason: 'completed',
    })
  })

  it('源原生 session 不可读时使用已持久化 activity，而不是 terminal tail', async () => {
    const { harness, adaptersMap, workersDir } = await makeHarness()
    const source = new FakeAdapter({ implId: 'builtin', caps: { revive: false }, onStateChange: harness.handleStateChange })
    const target = new FakeAdapter({ implId: 'claude-code', onStateChange: harness.handleStateChange })
    adaptersMap.set('builtin', source)
    adaptersMap.set('claude-code', target)
    const worker = await harness.spawnWorker(spawnParams())
    const sourceIncarnation = worker.incarnations[0]
    const nativeActivityStore = (harness as unknown as {
      nativeActivityStore: {
        commitObservation(params: {
          worker_id: string
          cursor: { incarnation_id: string; impl: WorkerImplId; seq: number; offset: number }
          activity: NormalizedTraceEvent[]
        }): Promise<void>
      }
    }).nativeActivityStore
    await nativeActivityStore.commitObservation({
      worker_id: worker.worker_id,
      cursor: {
        incarnation_id: sourceIncarnation.incarnation_id!,
        impl: 'builtin',
        seq: sourceIncarnation.seq,
        offset: 1,
      },
      activity: [{
        ts: '2026-08-20T00:00:00.000Z',
        kind: 'message',
        role: 'assistant',
        summary: '已完成配置检查，正在等待下一步。',
        source_offset: 0,
      }],
    })

    await harness.switchWorkerImpl(worker.worker_id, 'claude-code', '继续处理')

    const handoff = await readHandoffPackage(workersDir, worker.worker_id, target.spawnCalls[0].prompt)
    expect(handoff.sources).toEqual(expect.arrayContaining(['ledger', 'persisted_activity']))
    expect(handoff.summary).toContain('已完成配置检查')
    expect(handoff.unavailable).toContain('native_session: adapter has no structured trace reader')
    expect(source.readTerminalCalls).toHaveLength(0)
  })

  it('活跃源停止仍在 verifying 时不启动目标化身，也不标记 superseded', async () => {
    const { harness, adaptersMap, workersDir } = await makeHarness()
    const source = new FakeAdapter({ implId: 'builtin', onStateChange: harness.handleStateChange })
    const target = new FakeAdapter({ implId: 'claude-code', onStateChange: harness.handleStateChange })
    adaptersMap.set('builtin', source)
    adaptersMap.set('claude-code', target)
    const worker = await harness.spawnWorker(spawnParams())
    vi.spyOn(source, 'kill').mockImplementation(async (handle) => {
      source.killCalls.push(handle)
      // Native stop accepted, but state() still proves the source is running.
    })

    await expect(harness.switchWorkerImpl(worker.worker_id, 'claude-code', '切换实现')).rejects.toThrow(
      'source stop did not verify (verifying)',
    )

    expect(target.spawnCalls).toHaveLength(0)
    const current = (await harness.findWorker(worker.worker_id))!.worker
    expect(current.task.status).toBe('running')
    expect(current.incarnations).toHaveLength(1)
    expect(current.incarnations[0].state).toBe('running')
    expect(current.incarnations[0]).not.toHaveProperty('ended_reason')
    const operations = JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'control-operations.json'), 'utf8'))
    expect(operations.operations).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'stop', status: 'verifying' }),
    ]))
  })

  it('handoff首投not_pasted保留原durable receipt和完整handoff prompt', async () => {
    const { harness, adaptersMap } = await makeHarness()
    const source = new FakeAdapter({
      caps: { revive: false },
      onStateChange: harness.handleStateChange,
      sendInputBehavior: (h) => { throw new WorkerExitedError(h.worker_id, h.seq) },
    })
    const target = new FakeAdapter({
      implId: 'claude-code',
      onStateChange: harness.handleStateChange,
      spawnBehavior: (spec) => ({
        worker_id: spec.worker_id,
        seq: 1,
        impl: 'claude-code',
        session_ref: `target-${spec.worker_id}`,
        initial_input: {
          control_state: 'waiting_action',
          disposition: 'not_pasted',
          report: { waitReason: 'input_surface_unavailable' },
        },
      }),
    })
    adaptersMap.set('builtin', source)
    adaptersMap.set('claude-code', target)
    const worker = await harness.spawnWorker(spawnParams())
    const settlements: string[] = []

    await harness.sendToWorker(worker.worker_id, 'durable handoff', {
      dedupeKey: 'bg-shell:handoff-not-pasted',
      onSettled: async (settlement) => { settlements.push(settlement) },
    })
    expect(settlements).toEqual([])
    expect(target.spawnCalls[0].prompt).toContain('durable handoff')
    expect(target.spawnCalls[0].prompt).toContain('Harness-generated, read-only handoff')

    await harness.killWorker(worker.worker_id, 'test')
    expect(settlements).toEqual(['dead_letter'])
  })

  it('源化身台账已记 failed 时，私有 package 摘要保留 failed outcome', async () => {
    const { harness, adaptersMap, workersDir } = await makeHarness()
    const fake = new FakeAdapter({
      caps: { revive: false },
      onStateChange: harness.handleStateChange,
      outputChunk: '跑到一半就失败了',
    })
    adaptersMap.set('builtin', fake)
    const target = new FakeAdapter({ implId: 'claude-code', onStateChange: harness.handleStateChange })
    adaptersMap.set('claude-code', target)

    const worker = await harness.spawnWorker(spawnParams())

    // 状态回调已经追上：台账里源化身就是 exited/failed（builtin 的 finish_task(outcome:'failed')）。
    const h: IncarnationHandle = { worker_id: worker.worker_id, seq: 1, impl: 'builtin', session_ref: `ref-${worker.worker_id}#1` }
    fake.emitStateChange(h, 'exited', 'failed')
    await waitUntil(async () => {
      const [w] = await harness.listWorkers((`test::${'friend-1'}` as ManagerKey))
      return w.task.status === 'halted'
    })

    await expect(harness.sendToWorker(worker.worker_id, '接着把剩下的做完')).resolves.toBeUndefined()

    const handoff = await readHandoffPackage(workersDir, worker.worker_id, target.spawnCalls[0].prompt)
    expect(handoff.summary).toContain('Source outcome: failed')
    expect(target.spawnCalls[0].prompt).toContain('Source outcome: failed')
    expect(target.spawnCalls[0].prompt).not.toContain('Source outcome: completed')
  })

  it('用户已有的 HANDOFF.md 不被 Harness 覆盖或追加', async () => {
    const { harness, adaptersMap } = await makeHarness()
    const fake = new FakeAdapter({
      caps: { revive: false },
      onStateChange: harness.handleStateChange,
      sendInputBehavior: (h) => {
        throw new WorkerExitedError(h.worker_id, h.seq)
      },
    })
    adaptersMap.set('builtin', fake)
    // 同上：需要一个未用过的目标 impl，否则 pickUnusedImpl 找不到可用目标，handoff 会被
    // ImplAlreadyUsedError pre-flight 拒绝。
    adaptersMap.set('claude-code', new FakeAdapter({ implId: 'claude-code', onStateChange: harness.handleStateChange }))

    const worker = await harness.spawnWorker(spawnParams())
    const workspaceRoot = worker.incarnations[0].workspace
    const handoffPath = join(workspaceRoot, 'HANDOFF.md')
    await fs.mkdir(workspaceRoot, { recursive: true })
    await fs.writeFile(handoffPath, '# 手工写入的既有交接记录\n旧内容不能丢\n', 'utf-8')

    await harness.sendToWorker(worker.worker_id, '第二次交接')

    const content = await fs.readFile(handoffPath, 'utf-8')
    expect(content).toBe('# 手工写入的既有交接记录\n旧内容不能丢\n')
  })
})

describe('WorkerHarness.handoffIncarnation — fixed capability snapshot', () => {
  it('reuses the CLI-first worker snapshot for target provision and builtin injection', async () => {
    const capabilityBundle = vi.fn(async () => ({ skills: [], mcp_servers: [] }))
    const builtinSpawnDefaults = vi.fn(() => ({ adapter: {} as LLMAdapter, model: 'test-model', systemPrompt: '', tools: [] }))
    const { harness, adaptersMap } = await makeHarness({ capabilityBundle, builtinSpawnDefaults })
    const source = new FakeAdapter({ implId: 'claude-code', caps: { revive: true }, onStateChange: harness.handleStateChange })
    const target = new FakeAdapter({ implId: 'builtin', caps: { revive: true }, onStateChange: harness.handleStateChange })
    adaptersMap.set('claude-code', source)
    adaptersMap.set('builtin', target)
    const principalPermissions = {
      tool_access: { memory: true, messaging: false, task: false, mcp_skill: false, file_io: true, browser: true, shell: true, remote_exec: false, desktop: false },
      cli_access: { provider: 'none', agent: 'none', mcp: 'none', skill: 'none', schedule: 'none', channel: 'none', friend: 'none', permission: 'none', config: 'none', undo: 'none' },
      storage: null,
      memory_scopes: ['friend-1'],
    } as const
    const worker = await harness.spawnWorker(spawnParams({ impl: 'claude-code', principal_permissions: principalPermissions }))

    await harness.switchWorkerImpl(worker.worker_id, 'builtin', 'switch with fixed identity')

    expect(capabilityBundle).toHaveBeenLastCalledWith({
      worker_id: worker.worker_id,
      impl: 'builtin',
      principal_permissions: principalPermissions,
    })
    expect(builtinSpawnDefaults).toHaveBeenLastCalledWith(expect.objectContaining({
      worker_id: worker.worker_id,
      principal_permissions: principalPermissions,
    }))
    expect(target.spawnCalls[0].principal_permissions).toEqual(principalPermissions)
  })

  it('fails before HANDOFF.md or source kill when the persisted context is malformed', async () => {
    const { harness, adaptersMap, workersDir } = await makeHarness()
    const source = new FakeAdapter({ implId: 'claude-code', caps: { revive: true }, onStateChange: harness.handleStateChange })
    const target = new FakeAdapter({ implId: 'codex', caps: { revive: true }, onStateChange: harness.handleStateChange })
    adaptersMap.set('claude-code', source)
    adaptersMap.set('codex', target)
    const worker = await harness.spawnWorker(spawnParams({ impl: 'claude-code' }))
    const workspace = (await harness.listWorkers((`test::${'friend-1'}` as ManagerKey)))[0].incarnations[0].workspace
    await fs.writeFile(join(workersDir, worker.worker_id, 'context.json'), '{')

    await expect(harness.switchWorkerImpl(worker.worker_id, 'codex', 'must not mutate')).rejects.toThrow(/invalid JSON/)
    expect(source.killCalls).toEqual([])
    expect(target.provisionCalls).toEqual([])
    await expect(fs.access(join(workspace, 'HANDOFF.md'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('fails before HANDOFF.md or source kill when target provision pre-flight fails', async () => {
    const { harness, adaptersMap } = await makeHarness()
    const source = new FakeAdapter({ implId: 'claude-code', caps: { revive: true }, onStateChange: harness.handleStateChange })
    const target = new FakeAdapter({
      implId: 'codex',
      caps: { revive: true },
      onStateChange: harness.handleStateChange,
      preflightProvisionBehavior: () => { throw new Error('tracked credential target') },
    })
    adaptersMap.set('claude-code', source)
    adaptersMap.set('codex', target)
    const worker = await harness.spawnWorker(spawnParams({ impl: 'claude-code' }))
    const workspace = (await harness.listWorkers((`test::${'friend-1'}` as ManagerKey)))[0].incarnations[0].workspace
    events.length = 0

    await expect(harness.switchWorkerImpl(worker.worker_id, 'codex', 'must not break source')).rejects.toThrow(/tracked credential target/)

    expect(target.preflightProvisionCalls).toHaveLength(1)
    expect(target.provisionCalls).toEqual([])
    expect(target.spawnCalls).toEqual([])
    expect(source.killCalls).toEqual([])
    await expect(fs.access(join(workspace, 'HANDOFF.md'))).rejects.toMatchObject({ code: 'ENOENT' })
    const [current] = await harness.listWorkers((`test::${'friend-1'}` as ManagerKey))
    expect(current.incarnations).toHaveLength(1)
    expect(current.incarnations[0].state).toBe('running')
    expect(events.filter((event) => event.kind === 'lifecycle_changed')).toEqual([])
  })
})

describe('WorkerHarness.switchWorkerImpl — 跨实现切换', () => {
  it('走同一条 handoff 路径，目标 adapter 由参数指定，源化身仍存活时先 kill 再标 superseded', async () => {
    const { harness, adaptersMap, workersDir } = await makeHarness()
    const source = new FakeAdapter({ implId: 'claude-code', caps: { revive: true }, onStateChange: harness.handleStateChange, outputChunk: '侧问一半的输出' })
    const target = new FakeAdapter({ implId: 'codex', caps: { revive: true }, onStateChange: harness.handleStateChange })
    adaptersMap.set('claude-code', source)
    adaptersMap.set('codex', target)

    const worker = await harness.spawnWorker(spawnParams({ impl: 'claude-code' }))
    events.length = 0

    await harness.switchWorkerImpl(worker.worker_id, 'codex', '手工切换到 codex')

    // 源化身仍是 running（没有触发过任何自然退出），走"仍非终态"分支：先 kill 再标 superseded。
    expect(source.killCalls).toHaveLength(1)
    expect(source.killCalls[0].seq).toBe(1)
    // 目标 adapter 正确：codex 的 spawn 被调用一次；claude-code 只有最初 spawnWorker
    // 那一次调用，没有因为这次切换被再 spawn 第二次。
    expect(target.spawnCalls).toHaveLength(1)
    expect(source.spawnCalls).toHaveLength(1)
    expect(target.spawnCalls[0].prompt).toContain('手工切换到 codex')

    const [w] = await harness.listWorkers((`test::${'friend-1'}` as ManagerKey))
    const oldEntry = w.incarnations.find((i) => i.seq === 1)!
    expect(oldEntry.ended_reason).toBe('superseded')
    const newEntry = w.incarnations[w.incarnations.length - 1]
    expect(newEntry.impl).toBe('codex')
    expect(newEntry.forked_from).toBeUndefined()

    // handoff 进度节点（handoff_started / superseded）已降为审计事件，只落 events.jsonl。
    const auditSwitch = await readAuditLog(workersDir, worker.worker_id)
    expect(auditSwitch.filter((e) => e.kind === 'lifecycle_changed' && changeOf(e) === 'handoff_started')).toHaveLength(1)
    expect(auditSwitch.filter((e) => e.kind === 'lifecycle_changed' && changeOf(e) === 'superseded')).toHaveLength(1)
  })

  it('replays and settles a consumed durable receipt on the target incarnation', async () => {
    const { harness, adaptersMap } = await makeHarness()
    const source = new FakeAdapter({
      implId: 'claude-code',
      caps: { revive: true },
      onStateChange: harness.handleStateChange,
      sendInputBehavior: async (_h, text, opts) => {
        if (!opts?.raw && text === 'bg') {
          throw new CliInputStallError('pending_in_ui', 'running', {
            waitReason: 'input_pending',
            terminal: { kind: 'live_terminal', text: '❯ bg', captured_at: '2026-08-19T00:00:00.000Z' },
          })
        }
      },
    })
    const target = new FakeAdapter({ implId: 'codex', caps: { revive: true }, onStateChange: harness.handleStateChange })
    adaptersMap.set('claude-code', source)
    adaptersMap.set('codex', target)
    const worker = await harness.spawnWorker(spawnParams({ impl: 'claude-code' }))
    const settlements: string[] = []

    await harness.sendToWorker(worker.worker_id, 'bg', {
      dedupeKey: 'bg-shell:1',
      onSettled: async (settlement) => { settlements.push(settlement) },
    })
    expect(settlements).toEqual([])

    await harness.switchWorkerImpl(worker.worker_id, 'codex', 'move durable notification')

    expect(target.sendInputCalls.filter((call) => call.text === 'bg')).toHaveLength(1)
    expect(settlements).toEqual(['delivered'])
  })

  it('replays an in-flight durable stall that resolves after the explicit switch', async () => {
    const { harness, adaptersMap } = await makeHarness()
    let markEntered!: () => void
    const entered = new Promise<void>((resolve) => { markEntered = resolve })
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const source = new FakeAdapter({
      implId: 'claude-code',
      caps: { revive: true },
      onStateChange: harness.handleStateChange,
      sendInputBehavior: async (_h, text, opts) => {
        if (!opts?.raw && text === 'bg') {
          markEntered()
          await gate
          throw new CliInputStallError('pending_in_ui', 'running', {
            waitReason: 'input_pending',
            terminal: { kind: 'live_terminal', text: '❯ bg', captured_at: '2026-08-19T00:00:00.000Z' },
          })
        }
      },
    })
    const target = new FakeAdapter({ implId: 'codex', caps: { revive: true }, onStateChange: harness.handleStateChange })
    adaptersMap.set('claude-code', source)
    adaptersMap.set('codex', target)
    const worker = await harness.spawnWorker(spawnParams({ impl: 'claude-code' }))
    const settlements: string[] = []

    const send = harness.sendToWorker(worker.worker_id, 'bg', {
      dedupeKey: 'bg-shell:1',
      onSettled: async (settlement) => { settlements.push(settlement) },
    })
    await entered
    await harness.switchWorkerImpl(worker.worker_id, 'codex', 'switch while old send is in flight')
    release()
    await send

    expect(target.sendInputCalls.filter((call) => call.text === 'bg')).toHaveLength(1)
    expect(settlements).toEqual(['delivered'])
  })
})

describe('WorkerHarness — 接续过程中的并发', () => {
  it('接续进行中来的 sendToWorker 不与之交错（在同一把 per-worker 锁内排队）', async () => {
    const { harness, adaptersMap } = await makeHarness()
    let releaseResume!: () => void
    const resumeGate = new Promise<void>((resolve) => {
      releaseResume = resolve
    })
    const fake = new FakeAdapter({
      caps: { revive: true },
      onStateChange: harness.handleStateChange,
      resumeBehavior: async (prev) => {
        await resumeGate
        return { worker_id: prev.worker_id, seq: prev.seq + 1, impl: 'builtin', session_ref: `resumed-${prev.worker_id}` }
      },
    })
    adaptersMap.set('builtin', fake)

    const worker = await harness.spawnWorker(spawnParams())
    const mainlineHandle: IncarnationHandle = { worker_id: worker.worker_id, seq: 1, impl: 'builtin', session_ref: `ref-${worker.worker_id}#1` }
    fake.emitStateChange(mainlineHandle, 'exited')
    await waitUntil(async () => {
      const [w] = await harness.listWorkers((`test::${'friend-1'}` as ManagerKey))
      return w.incarnations[0].state === 'exited'
    })

    // 第一次 sendToWorker 触发接续，卡在 resumeGate 上（resume 还没返回，per-worker 锁被占着）。
    const firstSend = harness.sendToWorker(worker.worker_id, '第一条')
    await waitUntil(() => fake.resumeCalls.length === 1)

    // 第二次 sendToWorker 此时应该排队等锁：它的 deliver() 也会经 inbox 尝试投递，但由于
    // inbox.flush 内部同样串行、且第一条的接续持有 per-worker 锁，第二条不会在接续完成前
    // 观察到"半接续"的中间态（比如两条化身同时挂进主线链）。
    let secondResolved = false
    const secondSend = harness.sendToWorker(worker.worker_id, '第二条').then(() => {
      secondResolved = true
    })

    await waitUntil(async () => fake.resumeCalls.length === 1)
    expect(secondResolved).toBe(false)
    expect(fake.resumeCalls).toHaveLength(1) // 第二次没有并发触发第二次 resume

    releaseResume()
    await firstSend
    await secondSend

    expect(secondResolved).toBe(true)
    // 接续完成后台账只多了一个新主线化身（不是两个并发接续各自产出一个）。
    const [w] = await harness.listWorkers((`test::${'friend-1'}` as ManagerKey))
    expect(w.incarnations).toHaveLength(2)
    expect(fake.resumeCalls).toHaveLength(1)
    // 第二条消息通过"mainline.seq !== sourceSeq"分支，作为普通投递补送到了新主线。
    expect(fake.sendInputCalls.some((c) => c.text === '第二条')).toBe(true)
  })
})

describe('WorkerHarness.handoffIncarnation — handoff 目标是 builtin 时的 pre-flight（裁决 B 修复）', () => {
  it('目标是 builtin 且未配置 HarnessDeps.builtinSpawnDefaults → pre-flight 直接抛错，旧化身状态与 HANDOFF.md 均未被改动（可重试）', async () => {
    // 不用共享的 makeHarness() —— 它为了不影响其它不专门测这条 pre-flight 的既有用例，
    // 默认给 builtinSpawnDefaults 配了桩值；这里要专门测"没配置"的场景，必须自建 deps。
    const ledgersDir = join(dataDir, 'ledgers')
    const workspacesRoot = join(dataDir, 'workspaces')
    const workersDir = join(dataDir, 'workers')
    await fs.mkdir(workspacesRoot, { recursive: true })
    const ledger = new LedgerStore(ledgersDir)
    const profile = join(dataDir, 'profile')
    await fs.mkdir(profile, { recursive: true })
    const workspaces = new WorkspaceManager(workspacesRoot, profile)
    const adaptersMap = new Map<WorkerImplId, WorkerAdapter>()
    const deps: HarnessDeps = {
      adapters: adaptersMap,
      defaultImpl: 'claude-code',
      ledger,
      workspaces,
      workersDir,
      now,
      onEvent: (e) => events.push(e),
      // 关键：没有 builtinSpawnDefaults。
    }
    const harness = new WorkerHarness(deps)
    const source = new FakeAdapter({
      implId: 'claude-code',
      caps: { revive: true },
      onStateChange: harness.handleStateChange,
      outputChunk: '还没做完的工作',
    })
    const builtinTarget = new FakeAdapter({ implId: 'builtin', onStateChange: harness.handleStateChange })
    adaptersMap.set('claude-code', source)
    adaptersMap.set('builtin', builtinTarget)

    const worker = await harness.spawnWorker(spawnParams({ impl: 'claude-code' }))
    const workspaceRoot = worker.incarnations[0].workspace
    events.length = 0

    await expect(harness.switchWorkerImpl(worker.worker_id, 'builtin', '切到 builtin')).rejects.toThrow(
      /builtinSpawnDefaults/
    )

    // pre-flight 失败必须发生在"碰旧化身"之前：不能 kill、不能改台账、不能写 HANDOFF.md，
    // 否则下次重试会重复整套 handoff（重复追加 HANDOFF.md），且 worker 卡在"旧的没了、
    // 新的没建成"的死结里。
    expect(source.killCalls).toHaveLength(0)
    expect(builtinTarget.spawnCalls).toHaveLength(0)
    const [w] = await harness.listWorkers((`test::${'friend-1'}` as ManagerKey))
    expect(w.incarnations).toHaveLength(1)
    expect(w.incarnations[0].state).toBe('running') // 源化身原样存活，未被标 superseded
    expect(w.incarnations[0].ended_reason).toBeUndefined()

    await expect(fs.readFile(join(workspaceRoot, 'HANDOFF.md'), 'utf-8')).rejects.toThrow() // 文件未被创建

    expect(events.filter((e) => e.kind === 'lifecycle_changed')).toHaveLength(0)
  })

  it('目标是 builtin 且配置了 HarnessDeps.builtinSpawnDefaults → handoff 正常完成，新化身 spawn 时带上了注入的 builtin 配置', async () => {
    const ledgersDir = join(dataDir, 'ledgers')
    const workspacesRoot = join(dataDir, 'workspaces')
    const workersDir = join(dataDir, 'workers')
    await fs.mkdir(workspacesRoot, { recursive: true })
    const ledger = new LedgerStore(ledgersDir)
    const profile = join(dataDir, 'profile')
    await fs.mkdir(profile, { recursive: true })
    const workspaces = new WorkspaceManager(workspacesRoot, profile)
    const builtinDefaults: NonNullable<SpawnSpec['builtin']> = {
      adapter: {} as LLMAdapter,
      model: 'test-model',
      systemPrompt: '',
      tools: [],
    }
    const factoryCtxs: BuiltinRuntimeContext[] = []

    // 见 harness.ts 文件头"onStateChange 接线契约":先建空壳 Map、建 harness，再建各 adapter
    // （构造时把 harness.handleStateChange 传进去），最后把 adapter 塞进 Map。
    const adaptersMap = new Map<WorkerImplId, WorkerAdapter>()
    const deps: HarnessDeps = {
      adapters: adaptersMap,
      defaultImpl: 'claude-code',
      ledger,
      workspaces,
      workersDir,
      now,
      onEvent: (e) => events.push(e),
      builtinSpawnDefaults: (ctx) => {
        factoryCtxs.push(ctx)
        return builtinDefaults
      },
    }
    const harness = new WorkerHarness(deps)
    const source = new FakeAdapter({
      implId: 'claude-code',
      caps: { revive: true },
      onStateChange: harness.handleStateChange,
      outputChunk: '还没做完的工作',
    })
    const builtinTarget = new FakeAdapter({ implId: 'builtin', onStateChange: harness.handleStateChange })
    adaptersMap.set('claude-code', source)
    adaptersMap.set('builtin', builtinTarget)

    const worker = await harness.spawnWorker(spawnParams({ impl: 'claude-code' }))
    events.length = 0

    await harness.switchWorkerImpl(worker.worker_id, 'builtin', '切到 builtin')

    expect(builtinTarget.spawnCalls).toHaveLength(1)
    expect(builtinTarget.spawnCalls[0].builtin).toBe(builtinDefaults)
    // 工厂带 per-worker 上下文（PR F）：交接沿用源化身的 workspace（§5.3 同 workspace 交接），
    // origin 取台账上这条 worker 自己的——不是随便给一份缺省值。
    expect(factoryCtxs).toHaveLength(1)
    expect(factoryCtxs[0].worker_id).toBe(worker.worker_id)
    expect(factoryCtxs[0].workspace.root).toBe(worker.incarnations[0].workspace)
    expect(factoryCtxs[0].origin).toEqual(worker.origin)

    const [w] = await ledger.listWorkers((`test::${'friend-1'}` as ManagerKey))
    const newEntry = w.incarnations[w.incarnations.length - 1]
    expect(newEntry.impl).toBe('builtin')
    expect(newEntry.state).toBe('running')
  })
})

describe('WorkerHarness — 化身 seq 跨实例撞号（protocol-agent-v3 §6.1 已知限制）', () => {
  it('接续产出的新化身与已归档的旧化身 seq 相同（跨 adapter 实例重新从 1 计数）→ 状态回调只改最后一条，不篡改已归档记录', async () => {
    const { harness, adaptersMap } = await makeHarness()
    const fake = new FakeAdapter({
      caps: { revive: true },
      onStateChange: harness.handleStateChange,
      sendInputBehavior: (h) => {
        throw new WorkerExitedError(h.worker_id, h.seq)
      },
      // 模拟"跨 adapter 实例"场景：resume 产出的新化身复用 seq=1，与已经在台账里的旧化身
      // （同样 seq=1，同 impl='builtin'）撞号——真实场景下这是"新的 adapter 实例内部
      // nextSeq 从头计数"（进程重启 / 跨实现切换回同一实现）。
      resumeBehavior: (prev) => ({
        worker_id: prev.worker_id,
        seq: 1,
        impl: 'builtin',
        session_ref: `resumed-collision-ref-${prev.worker_id}`,
      }),
    })
    adaptersMap.set('builtin', fake)

    const worker = await harness.spawnWorker(spawnParams())
    events.length = 0

    // 触发接续：旧化身（seq=1）台账态仍是 running，WorkerExitedError 触发 revive；revive
    // 前会先把旧化身回填终态（Task 8 修复 1），resume 产出的新化身同样是 seq=1（撞号）。
    await harness.sendToWorker(worker.worker_id, '继续')

    const [afterRevive] = await harness.listWorkers((`test::${'friend-1'}` as ManagerKey))
    expect(afterRevive.incarnations).toHaveLength(2)
    const archived = afterRevive.incarnations[0]
    const active = afterRevive.incarnations[1]
    expect(archived.seq).toBe(1)
    expect(active.seq).toBe(1) // 撞号：两条记录 seq 相同
    expect(archived.state).toBe('exited') // 已归档（revive 前回填的终态）
    expect(active.state).toBe('running')
    const archivedSessionRefBefore = archived.session_ref
    const archivedEndedReasonBefore = archived.ended_reason

    // 新化身（active，seq=1）自然结束（非 kill）→ processStateChange 状态回调命中 seq=1。
    // 撞号意味着"按 seq 匹配"会同时命中 archived 和 active 两条记录——修复前
    // patchIncarnationBySeq 用 .map 逐条匹配 seq，会把 archived 也一起改写；修复后按
    // (impl, seq) 只改最后一条（active），archived 保持原样。
    const activeHandle: IncarnationHandle = {
      worker_id: worker.worker_id,
      seq: 1,
      impl: 'builtin',
      session_ref: active.session_ref,
    }
    fake.emitStateChange(activeHandle, 'exited')
    await waitUntil(async () => {
      const [w] = await harness.listWorkers((`test::${'friend-1'}` as ManagerKey))
      return w.incarnations[1].state === 'exited'
    })

    const [afterStateChange] = await harness.listWorkers((`test::${'friend-1'}` as ManagerKey))
    const archivedAfter = afterStateChange.incarnations[0]
    const activeAfter = afterStateChange.incarnations[1]

    // active（最后一条同 (impl,seq) 记录）被正确更新。
    expect(activeAfter.state).toBe('exited')
    expect(activeAfter.ended_reason).toBe('completed')

    // archived（已归档的同 (impl,seq) 旧记录）必须完全不受这次状态回调影响。
    expect(archivedAfter.state).toBe('exited')
    expect(archivedAfter.ended_reason).toBe(archivedEndedReasonBefore)
    expect(archivedAfter.session_ref).toBe(archivedSessionRefBefore)
  })
})

// ---- session_ref 时效性修复：用真实 BuiltinWorkerAdapter（mock LLM），跑两轮 burst，
// 断言台账里的 session_ref 已经推进到新 tip，而不是 spawn 时的初值。----

function makeMockLLMAdapter(
  responses: Array<{ text?: string; stopReason: 'end_turn' | 'tool_use' }>,
): LLMAdapter {
  let i = 0
  return {
    stream: async function* () {
      const r = responses[i++] ?? responses[responses.length - 1]
      const content: unknown[] = []
      if (r.text) content.push({ type: 'text', text: r.text })
      yield* chunksFromContent(content, r.stopReason, { inputTokens: 100, outputTokens: 50 })
    },
    updateConfig: () => {},
  } as unknown as LLMAdapter
}

describe('BuiltinWorkerAdapter → WorkerHarness — session_ref 时效性修复', () => {
  it('两轮 burst 后，台账里的 session_ref 已推进到新 tip（不是 spawn 时的初值）', async () => {
    const builtinDataDir = join(dataDir, 'builtin-runtime')
    await fs.mkdir(builtinDataDir, { recursive: true })

    const { harness, adaptersMap } = await makeHarness()
    const builtinAdapter = new BuiltinWorkerAdapter({ dataDir: builtinDataDir, onStateChange: harness.handleStateChange })
    adaptersMap.set('builtin', builtinAdapter)

    const llmAdapter = makeMockLLMAdapter([
      { text: '第一轮回复', stopReason: 'end_turn' },
      { text: '第二轮回复', stopReason: 'end_turn' },
    ])

    const worker = await harness.spawnWorker(
      spawnParams({ builtin: { adapter: llmAdapter, model: 'test', systemPrompt: '', tools: [] } })
    )
    const spawnTimeSessionRef = worker.incarnations[0].session_ref
    expect(spawnTimeSessionRef).toBeTruthy()

    await waitUntil(async () => {
      const [w] = await harness.listWorkers((`test::${'friend-1'}` as ManagerKey))
      return w.incarnations[0].state === 'idle'
    })
    const [afterFirstBurst] = await harness.listWorkers((`test::${'friend-1'}` as ManagerKey))
    // 第一轮 burst 结束后，台账的 session_ref 已经从 spawn 时的根节点前进到新 tip——
    // 不再是创建时刻的快照，而是"最近一次完成的状态转换点"。
    expect(afterFirstBurst.incarnations[0].session_ref).not.toBe(spawnTimeSessionRef)
    const afterFirstBurstRef = afterFirstBurst.incarnations[0].session_ref

    await harness.sendToWorker(worker.worker_id, '第二轮输入')
    await waitUntil(async () => {
      const [w] = await harness.listWorkers((`test::${'friend-1'}` as ManagerKey))
      return w.incarnations[0].state === 'idle' && w.incarnations[0].session_ref !== afterFirstBurstRef
    })

    const [afterSecondBurst] = await harness.listWorkers((`test::${'friend-1'}` as ManagerKey))
    expect(afterSecondBurst.incarnations[0].session_ref).not.toBe(afterFirstBurstRef)
    expect(afterSecondBurst.incarnations[0].session_ref).not.toBe(spawnTimeSessionRef)
    // 两轮 idle 拍各落一条 enriched turn_completed（回合边界唯一唤醒，durable 通道，
    // 写 events.jsonl，不经 onEvent 的 events 数组）。
    await waitUntil(async () =>
      (await harness.readWorkerEvents(worker.worker_id)).filter((event) =>
        event.kind === 'turn_completed' && event.detail?.to === 'idle',
      ).length >= 2)
    await builtinAdapter.dispose()
  })
})

describe('WorkerHarness.processStateChange — 化身查找: 同 (impl, seq) 撞号场景下按最后一条处理', () => {
  it('同 impl 同 seq 的两条记录（旧的已 exited、新的 running）→ 新的状态回调应该被处理而非被旧条目短路吞掉 (PoC 修复验证)', async () => {
    const { harness, ledger, adaptersMap } = await makeHarness()
    const fake = new FakeAdapter({ caps: { revive: true }, onStateChange: harness.handleStateChange })
    adaptersMap.set('builtin', fake)

    // 1. spawn 初始化身
    const worker = await harness.spawnWorker(spawnParams())
    const workerId = worker.worker_id
    const dialogId = (`test::${'friend-1'}` as ManagerKey)

    // 2. 让初始化身进入 exited 状态（旧的已归档化身）
    const handle: IncarnationHandle = { worker_id: workerId, seq: 1, impl: 'builtin', session_ref: worker.incarnations[0].session_ref }
    fake.emitStateChange(handle, 'exited')
    await waitUntil(async () => {
      const [w] = await harness.listWorkers(dialogId)
      return w.incarnations[0].state === 'exited'
    })

    const afterFirstExit = (await harness.listWorkers(dialogId))[0]
    expect(afterFirstExit.incarnations).toHaveLength(1)
    expect(afterFirstExit.incarnations[0].state).toBe('exited')

    // 3. 人工插入一条新的同 (impl, seq=1) 记录到 incarnations（模拟撞号场景）
    // —— 新记录仍然是 running，代表真正的活跃化身。这模拟"进程重启后 adapter 又分配了 seq=1"的场景
    // 同时把 task.status 恢复到 running（模拟新化身入链后的状态）
    await ledger.upsertWorker(dialogId, workerId, (prev) => {
      if (!prev) return undefined
      const newIncarnation = {
        seq: 1,
        impl: 'builtin' as const,
        state: 'running' as const,
        workspace: prev.incarnations[0].workspace,
        session_ref: `ref-${workerId}#1-new`,
        started_at: prev.incarnations[0].started_at,
      }
      return {
        ...prev,
        incarnations: [...prev.incarnations, newIncarnation],
        task: { ...prev.task, status: 'running' as const },
        updated_at: prev.updated_at,
      }
    })

    const beforeStateChange = (await harness.listWorkers(dialogId))[0]
    expect(beforeStateChange.incarnations).toHaveLength(2)
    expect(beforeStateChange.incarnations[0].state).toBe('exited') // 旧的
    expect(beforeStateChange.incarnations[1].state).toBe('running') // 新的，真正的活跃化身

    events.length = 0

    // 4. 新化身自然退出，发送状态回调。注意这里用的是新化身的 session_ref
    const newHandle: IncarnationHandle = { worker_id: workerId, seq: 1, impl: 'builtin', session_ref: `ref-${workerId}#1-new` }
    fake.emitStateChange(newHandle, 'exited')
    await new Promise((resolve) => setTimeout(resolve, 50))

    // 修复前会失败：
    // - processStateChange 用 find(seq===1) 找到第一条（旧的 exited）
    // - 被"if (target.state==='exited') return"短路，事件丢失、台账不更新
    // - incarnations[1]（新的 running 化身）永远保持 running 状态，无人驾驶
    //
    // 修复后应该正确处理：
    // - processStateChange 用 findIncarnation(impl, seq) 按最后一条处理，命中新的（incarnations[1]）
    // - 新的被更新为 exited(completed)，台账更新 + 事件发出

    const afterStateChange = (await harness.listWorkers(dialogId))[0]
    // 关键断言：新化身（数组最后一条）被正确更新为 exited
    expect(afterStateChange.incarnations[1].state).toBe('exited')
    expect(afterStateChange.incarnations[1].ended_reason).toBe('completed')
    // 旧化身保持不变（已经是 completed，不被新状态回调覆盖）
    expect(afterStateChange.incarnations[0].state).toBe('exited')
    expect(afterStateChange.incarnations[0].ended_reason).toBe('completed') // 旧的没被改动，保持原值

    // 确保事件被正确记录（如果被短路吞掉就不会有事件）
    const stateChangedEvents = events.filter((e) => e.kind === 'state_changed')
    expect(stateChangedEvents.length).toBeGreaterThan(0)
    expect(stateChangedEvents[0].seq).toBe(1)
  })

  it('同 seq 同 impl 两条 fork 分支化身（旧的已 exited、新的 running）→ 状态更新只影响新的那条，mainline task 不受影响', async () => {
    const { harness, ledger, adaptersMap } = await makeHarness()
    const fake = new FakeAdapter({ caps: { fork: false, revive: true }, onStateChange: harness.handleStateChange })
    adaptersMap.set('builtin', fake)

    // 1. spawn 主线化身 seq=1
    const worker = await harness.spawnWorker(spawnParams())
    const workerId = worker.worker_id
    const dialogId = (`test::${'friend-1'}` as ManagerKey)
    const mainlineHandle: IncarnationHandle = {
      worker_id: workerId,
      seq: 1,
      impl: 'builtin',
      session_ref: worker.incarnations[0].session_ref,
    }

    // 2. 模拟一个 fork 化身（手动插入，因为 FakeAdapter 不支持 fork）
    const forkSeq = 2
    await ledger.upsertWorker(dialogId, workerId, (prev) => {
      if (!prev) return undefined
      const forkIncarnation = {
        seq: forkSeq,
        impl: 'builtin' as const,
        state: 'running' as const,
        workspace: prev.incarnations[0].workspace,
        session_ref: `fork-${forkSeq}`,
        started_at: prev.incarnations[0].started_at,
        forked_from: 1,
      }
      return { ...prev, incarnations: [...prev.incarnations, forkIncarnation], updated_at: prev.updated_at }
    })

    let current = (await harness.listWorkers(dialogId))[0]
    expect(current.incarnations).toHaveLength(2)
    expect(current.incarnations[1].forked_from).toBe(current.incarnations[0].incarnation_id)
    expect(current.task.status).toBe('running')

    // 3. fork 化身终态（旧的记录）
    const oldForkHandle: IncarnationHandle = { worker_id: workerId, seq: forkSeq, impl: 'builtin', session_ref: `fork-${forkSeq}` }
    fake.emitStateChange(oldForkHandle, 'exited')
    await new Promise((resolve) => setTimeout(resolve, 50))

    current = (await harness.listWorkers(dialogId))[0]
    expect(current.incarnations[1].state).toBe('exited') // fork 化身已终态
    expect(current.task.status).toBe('running') // mainline task 不受影响

    // 4. 人工插入第二个同 seq 的 fork 化身（模拟撞号）
    await ledger.upsertWorker(dialogId, workerId, (prev) => {
      if (!prev) return undefined
      const newForkIncarnation = {
        seq: forkSeq,
        impl: 'builtin' as const,
        state: 'running' as const,
        workspace: prev.incarnations[0].workspace,
        session_ref: `fork-${forkSeq}-new`,
        started_at: prev.incarnations[1].started_at,
        forked_from: 1,
      }
      return {
        ...prev,
        incarnations: [...prev.incarnations, newForkIncarnation],
        task: { ...prev.task, status: 'running' as const },
        updated_at: prev.updated_at,
      }
    })

    current = (await harness.listWorkers(dialogId))[0]
    expect(current.incarnations).toHaveLength(3)
    expect(current.incarnations[1].state).toBe('exited') // 旧的 fork
    expect(current.incarnations[2].state).toBe('running') // 新的 fork

    events.length = 0

    // 5. 新 fork 化身退出
    const newForkHandle: IncarnationHandle = { worker_id: workerId, seq: forkSeq, impl: 'builtin', session_ref: `fork-${forkSeq}-new` }
    fake.emitStateChange(newForkHandle, 'exited')
    await new Promise((resolve) => setTimeout(resolve, 50))

    // 修复后应该正确更新新 fork 化身，不影响 mainline task
    current = (await harness.listWorkers(dialogId))[0]
    expect(current.incarnations[2].state).toBe('exited') // 新的 fork 被更新
    expect(current.incarnations[2].ended_reason).toBe('completed')
    expect(current.incarnations[2].forked_from).toBe(current.incarnations[0].incarnation_id) // 仍然是 fork
    expect(current.task.status).toBe('running') // mainline task 不受影响
  })
})

describe('WorkerHarness — 终审 PoC 回归：M1 主线守卫按 (impl,seq) 收口', () => {
  it('switchWorkerImpl 到新实现后（seq 撞号），旧实现的迟到 exited 回调不得误杀新主线，也不得覆盖旧化身的 superseded', async () => {
    const { harness, adaptersMap } = await makeHarness()
    const source = new FakeAdapter({ implId: 'claude-code', caps: { revive: true }, onStateChange: harness.handleStateChange })
    const target = new FakeAdapter({ implId: 'codex', caps: { revive: true }, onStateChange: harness.handleStateChange })
    adaptersMap.set('claude-code', source)
    adaptersMap.set('codex', target)

    const worker = await harness.spawnWorker(spawnParams({ impl: 'claude-code' }))
    // handoff 里 kill 旧化身触发的 exited 回调本该走这个 handle；这里手动重放，模拟它比
    // handoff 收尾还慢的时序（真实 adapter 内部是异步触发 onStateChange，此处同型直调）。
    const oldHandle: IncarnationHandle = { worker_id: worker.worker_id, seq: 1, impl: 'claude-code', session_ref: `ref-${worker.worker_id}#1` }
    events.length = 0

    await harness.switchWorkerImpl(worker.worker_id, 'codex', '手工切换到 codex')

    // handoff 后新主线是 codex#1 —— target 是全新 FakeAdapter 实例，nextSeq 从 1 开始，
    // 与被 kill 的旧化身 claude-code#1 在 seq 上撞号，这正是终审 PoC 复现的前提。
    const afterHandoff = (await harness.listWorkers((`test::${'friend-1'}` as ManagerKey)))[0]
    const newMainline = afterHandoff.incarnations[afterHandoff.incarnations.length - 1]
    expect(newMainline.impl).toBe('codex')
    expect(newMainline.seq).toBe(1)
    expect(afterHandoff.task.status).toBe('running')

    // 顺带修复：handoff 产出的新化身也发了 lifecycle_changed(spawned) 事件（与 revive 路径的 resumed 对称）。
    expect(events.filter((e) => e.kind === 'lifecycle_changed' && changeOf(e) === 'spawned')).toHaveLength(1)

    // 旧 adapter（claude-code）的迟到 exited 回调打到 handoff 之前的 handle 上，seq 与新
    // 主线 codex#1 相同——只比 seq 不比 impl 的守卫会把它误判成"当前主线化身的回调"。
    source.emitStateChange(oldHandle, 'exited')
    await new Promise((resolve) => setTimeout(resolve, 20))

    const after = (await harness.listWorkers((`test::${'friend-1'}` as ManagerKey)))[0]
    // 新主线（codex#1）未被这条属于旧实现的迟到回调误杀。
    expect(after.task.status).toBe('running')
    const stillMainline = after.incarnations[after.incarnations.length - 1]
    expect(stillMainline.impl).toBe('codex')
    expect(stillMainline.state).toBe('running')

    // 旧化身（claude-code#1）的终态记录不被这条迟到回调覆盖——仍是 handoff 时记录的
    // superseded，不是被误判成 completed。
    const oldEntry = after.incarnations.find((i) => i.impl === 'claude-code' && i.seq === 1)!
    expect(oldEntry.ended_reason).toBe('superseded')
  })
})

describe('WorkerHarness — 终审 PoC 回归：M2 kill 与 in-flight flush 竞态', () => {
  it('send 卡在投递期间 kill：残留队列条目被 drain 并记 dead-letter，task 保持 cancelled，不触发 resume 复活', async () => {
    const { harness, adaptersMap, workersDir } = await makeHarness()
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const fake = new FakeAdapter({
      caps: { revive: true },
      onStateChange: harness.handleStateChange,
      sendInputBehavior: async (_h, text) => {
        if (text === '第一条(卡住)') await firstGate
      },
    })
    adaptersMap.set('builtin', fake)

    const worker = await harness.spawnWorker(spawnParams())
    events.length = 0

    // 第一条投递卡在 adapter.sendInput（模拟 tmux 命令挂起），占住 inbox 自己的 flush 锁。
    const firstSend = harness.sendToWorker(worker.worker_id, '第一条(卡住)')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(fake.sendInputCalls).toHaveLength(1) // 确认已经卡在 sendInput 里面

    // 第二条这时候只能排进 inbox 队列，还没被 deliver 摸到（flush 的 mutex 被第一条占着）。
    const secondSend = harness.sendToWorker(worker.worker_id, '第二条(残留队列)')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(fake.sendInputCalls).toHaveLength(1) // 第二条还没被投递

    // kill 走 harness 自己的 per-worker 锁，不被卡住的 sendInput 阻塞，立即完成。
    await harness.killWorker(worker.worker_id, 'M2 PoC')

    const afterKill = (await harness.listWorkers((`test::${'friend-1'}` as ManagerKey)))[0]
    expect(afterKill.task.status).toBe('closed')

    // 放行第一条，让它的 sendInput 正常返回，flush 的 while 循环继续处理队列里的第二条。
    releaseFirst()
    await firstSend
    await secondSend

    const after = (await harness.listWorkers((`test::${'friend-1'}` as ManagerKey)))[0]
    // 核心断言：task 没有被第二条残留消息的透明接续复活成 running。
    expect(after.task.status).toBe('closed')
    expect(fake.resumeCalls).toHaveLength(0)

    // 残留条目没有静默消失：有 dead-letter 记录（死信已降审计，读 events.jsonl 而非唤醒面）。
    const auditM2a = await readAuditLog(workersDir, after.worker_id)
    const deadLetterEvents = auditM2a.filter((e) => e.kind === 'state_changed' && (e.detail as Record<string, unknown> | undefined)?.kind === 'dead_letter')
    expect(deadLetterEvents.length).toBeGreaterThan(0)
  })

  it('send 卡住期间被 kill，之后 adapter.sendInput 才抛 WorkerExitedError 走透明接续：in-flight 条目不经过 drain，cancelled task 仍不被 continueTerminalWorker 复活', async () => {
    const { harness, adaptersMap, workersDir } = await makeHarness()
    let releaseGate!: (err: Error) => void
    const gate = new Promise<void>((_resolve, reject) => {
      releaseGate = (err) => reject(err)
    })
    const fake = new FakeAdapter({
      caps: { revive: true },
      onStateChange: harness.handleStateChange,
      sendInputBehavior: async () => {
        await gate
      },
    })
    adaptersMap.set('builtin', fake)

    const worker = await harness.spawnWorker(spawnParams())
    events.length = 0

    const send = harness.sendToWorker(worker.worker_id, '卡住的一条')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(fake.sendInputCalls).toHaveLength(1) // 确认已经卡在 sendInput 里面，是 in-flight 条目

    await harness.killWorker(worker.worker_id, 'M2 PoC 2')
    const afterKill = (await harness.listWorkers((`test::${'friend-1'}` as ManagerKey)))[0]
    expect(afterKill.task.status).toBe('closed')

    // 放行卡住的 sendInput，让它抛出 WorkerExitedError（模拟 adapter 发现化身已经真的没了）
    // —— deliver() 的 catch 分支会把它转入 continueTerminalWorker。这条条目在 kill 发生时
    // 正处于 in-flight（已从 inbox 队列取出），drain() 明确不清空 in-flight 条目，所以这条
    // 用例验证的是 continueTerminalWorker 自己的 cancelled 检查，而不是 killWorker 的 drain。
    releaseGate(new WorkerExitedError(worker.worker_id, 1))
    await send

    const after = (await harness.listWorkers((`test::${'friend-1'}` as ManagerKey)))[0]
    expect(after.task.status).toBe('closed') // 核心断言：没有被复活成 running
    expect(fake.resumeCalls).toHaveLength(0)

    // 死信已降审计：读 events.jsonl 而非唤醒面
    const auditM2b = await readAuditLog(workersDir, after.worker_id)
    const deadLetterEvents = auditM2b.filter((e) => e.kind === 'state_changed' && (e.detail as Record<string, unknown> | undefined)?.kind === 'dead_letter')
    expect(deadLetterEvents.length).toBeGreaterThan(0)
  })
})

describe('WorkerHarness — 终审 PoC 回归：M3 continueTerminalWorker 守卫按 (impl,seq) 收口 + raw 透传', () => {
  async function sendAcrossConcurrentSwitch(targetOpts: FakeAdapterOpts, text: string) {
    const { harness, adaptersMap } = await makeHarness()
    let releaseGate!: (err: Error) => void
    const gate = new Promise<void>((_resolve, reject) => { releaseGate = reject })
    const source = new FakeAdapter({
      implId: 'claude-code',
      caps: { revive: true },
      onStateChange: harness.handleStateChange,
      sendInputBehavior: async () => { await gate },
    })
    const target = new FakeAdapter({
      implId: 'codex',
      caps: { revive: true },
      onStateChange: harness.handleStateChange,
      ...targetOpts,
    })
    adaptersMap.set('claude-code', source)
    adaptersMap.set('codex', target)
    const worker = await harness.spawnWorker(spawnParams({ impl: 'claude-code' }))
    const send = harness.sendToWorker(worker.worker_id, text)
    await waitUntil(async () => source.sendInputCalls.length === 1)
    await harness.switchWorkerImpl(worker.worker_id, 'codex', '并发切换')
    releaseGate(new WorkerExitedError(worker.worker_id, 1))
    return { harness, target, send }
  }

  it('deliver 卡在 sendInput 期间发生跨实现 switchWorkerImpl（seq 撞号）：不误把存活新主线当终态接续，补送到新主线且保留 raw', async () => {
    const { harness, adaptersMap } = await makeHarness()
    let releaseGate!: (err: Error) => void
    const gate = new Promise<void>((_resolve, reject) => {
      releaseGate = (err) => reject(err)
    })
    const source = new FakeAdapter({
      implId: 'claude-code',
      caps: { revive: true },
      onStateChange: harness.handleStateChange,
      sendInputBehavior: async () => {
        await gate
      },
    })
    // target 的 resume 复刻真实 adapter（claude-code/codex）对"未终态就 resume"的拒绝
    // 语义（"has not exited yet"）——修复前的 bug 正是把这个存活化身误当终态源去 resume。
    let target!: FakeAdapter
    target = new FakeAdapter({
      implId: 'codex',
      caps: { revive: true },
      onStateChange: harness.handleStateChange,
      resumeBehavior: async (prev) => {
        const st = await target.state({ worker_id: prev.worker_id, seq: prev.seq, impl: 'codex', session_ref: prev.session_ref })
        if (st !== 'exited') {
          throw new Error(`FakeAdapter(codex).resume: incarnation ${prev.worker_id}#${prev.seq} has not exited yet (state=${st})`)
        }
        return { worker_id: prev.worker_id, seq: prev.seq + 1, impl: 'codex', session_ref: `resumed-${prev.worker_id}` }
      },
    })
    adaptersMap.set('claude-code', source)
    adaptersMap.set('codex', target)

    const worker = await harness.spawnWorker(spawnParams({ impl: 'claude-code' }))
    events.length = 0

    // 第一条投递卡在 claude-code 的 sendInput 里（模拟"读到还未终态、真正在投递中"）——
    // adapter.sendInput 不占用 harness 的 per-worker 锁（见文件头锁纪律注释），此刻锁空闲。
    const send = harness.sendToWorker(worker.worker_id, '带 raw 的敲键', { raw: true })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(source.sendInputCalls).toHaveLength(1)

    // 等投递期间发生跨实现切换：codex#1 顶替 claude-code#1——两个 FakeAdapter 各自 nextSeq
    // 从 1 计数，与旧主线（claude-code#1）seq 撞号，这正是本条 PoC 的复现前提（M1 回归
    // 测试已确认这种撞号是跨实现切换的常态）。
    await harness.switchWorkerImpl(worker.worker_id, 'codex', '并发切换')
    const afterSwitch = (await harness.listWorkers((`test::${'friend-1'}` as ManagerKey)))[0]
    const newMainline = afterSwitch.incarnations[afterSwitch.incarnations.length - 1]
    expect(newMainline.impl).toBe('codex')
    expect(newMainline.seq).toBe(1) // 撞号
    expect(newMainline.state).toBe('running') // 存活

    // 放行卡住的 sendInput，抛出 WorkerExitedError——deliver 的 catch 分支据此转入
    // continueTerminalWorker(sourceImpl='claude-code', sourceSeq=1)，此时它已经不再是主线。
    releaseGate(new WorkerExitedError(worker.worker_id, 1))

    // 核心断言：只比 seq 不比 impl 会把撞号的存活新主线（codex#1）误当终态源，对它调用
    // adapter.resume（其状态仍 running，会抛 "has not exited yet"），该错误穿透 inbox.flush
    // 一路砸给 sendToWorker 的调用方——修复前这里应当 reject。
    await expect(send).resolves.toBeUndefined()

    // 没有把存活的 codex#1 误当终态化身去 revive。
    expect(target.resumeCalls).toHaveLength(0)

    // 消息按"普通投递"语义补送到当前（存活）新主线 codex#1，且原样保留 raw 标志。
    expect(target.sendInputCalls).toHaveLength(1)
    expect(target.sendInputCalls[0].text).toBe('带 raw 的敲键')
    expect(target.sendInputCalls[0].opts).toEqual({ raw: true })

    // 没有产生第三个化身（没有误触发一次多余的 revive/handoff）。
    const after = (await harness.listWorkers((`test::${'friend-1'}` as ManagerKey)))[0]
    expect(after.incarnations).toHaveLength(2)
  })

  it('补送到并发新主线时把CLI stall收敛为hold而不向调用方抛错', async () => {
    const { send, target } = await sendAcrossConcurrentSwitch({
      sendInputBehavior: () => {
        throw new CliInputStallError('pending_in_ui', 'running', {
          waitReason: 'input_pending',
          terminal: { kind: 'live_terminal', text: '❯ queued text', captured_at: '2026-08-19T00:00:00.000Z' },
        })
      },
    }, '并发补送 stall')

    await expect(send).resolves.toBeUndefined()
    expect(target.sendInputCalls.filter((call) => call.text === '并发补送 stall')).toHaveLength(1)
  })

  it('补送到并发新主线时消费accepted exit和延后发现的session_ref', async () => {
    const realSessionRef = '019fe15f-cbd9-76c1-9a18-e6c2e1d2b2d9'
    const { harness, send } = await sendAcrossConcurrentSwitch({
      acceptedExitReport: { endReason: 'completed' },
      updatedSessionRef: realSessionRef,
    }, '并发补送 accepted exit')

    await expect(send).resolves.toBeUndefined()
    const [settled] = await harness.listWorkers((`test::${'friend-1'}` as ManagerKey))
    const mainline = settled.incarnations[settled.incarnations.length - 1]
    expect(mainline).toMatchObject({
      impl: 'codex',
      session_ref: realSessionRef,
      state: 'exited',
      ended_reason: 'completed',
    })
    expect(settled.task.status).toBe('halted')
  })
})

describe('WorkerHarness — 二轮 review PoC 回归：continueTerminalWorker 补送分支的终态竞态收口（锁内可重入求值）', () => {
  it('deliver 卡在旧主线投递期间发生跨实现切换，且新主线在本调用拿锁前也已自然终态（台账已落 exited）：不误对已终态化身调 sendInput，径直转接续，调用方无感', async () => {
    const { harness, adaptersMap, workersDir } = await makeHarness()
    let releaseGate!: (err: Error) => void
    const gate = new Promise<void>((_resolve, reject) => {
      releaseGate = (err) => reject(err)
    })
    const source = new FakeAdapter({
      implId: 'claude-code',
      caps: { revive: true },
      onStateChange: harness.handleStateChange,
      sendInputBehavior: async () => {
        await gate
      },
    })
    const target = new FakeAdapter({
      implId: 'codex',
      caps: { revive: true },
      onStateChange: harness.handleStateChange,
      // 修复前：continueTerminalWorker 的"补送"分支无条件对当前主线调 sendInput，即使
      // 台账已经把它记为 exited——真实 adapter 对已退出化身的 sendInput 权威地抛
      // WorkerExitedError，这里如实模拟。修复后这条分支应当在读到 mainline.state==='exited'
      // 后直接跳过 sendInput、转入接续，这个桩函数根本不会被调用（用 sendInputCalls 断言）。
      sendInputBehavior: (h) => {
        throw new WorkerExitedError(h.worker_id, h.seq)
      },
    })
    adaptersMap.set('claude-code', source)
    adaptersMap.set('codex', target)

    const worker = await harness.spawnWorker(spawnParams({ impl: 'claude-code' }))
    events.length = 0

    // 第一条投递卡在 claude-code 的 sendInput 里，此刻 per-worker 锁空闲。
    const send = harness.sendToWorker(worker.worker_id, '并发终态竞态', { raw: true })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(source.sendInputCalls).toHaveLength(1)

    // 投递期间发生跨实现切换：codex#1 顶替 claude-code#1。
    await harness.switchWorkerImpl(worker.worker_id, 'codex', '并发切换')
    const afterSwitch = (await harness.listWorkers((`test::${'friend-1'}` as ManagerKey)))[0]
    const newMainline = afterSwitch.incarnations[afterSwitch.incarnations.length - 1]
    expect(newMainline.impl).toBe('codex')
    expect(newMainline.seq).toBe(1)
    expect(newMainline.state).toBe('running')

    // 关键并发窗口：在 continueTerminalWorker 真正拿到 per-worker 锁之前，新主线
    // （codex#1）自己也已经自然退出——processStateChange 抢先拿锁，把它落定为 exited。
    const newMainlineHandle: IncarnationHandle = {
      worker_id: worker.worker_id,
      seq: 1,
      impl: 'codex',
      session_ref: newMainline.session_ref,
    }
    target.emitStateChange(newMainlineHandle, 'exited')
    await waitUntil(async () => {
      const [w] = await harness.listWorkers((`test::${'friend-1'}` as ManagerKey))
      const ml = w.incarnations[w.incarnations.length - 1]
      return ml.impl === 'codex' && ml.state === 'exited'
    })

    // 放行卡住的 sendInput，抛出 WorkerExitedError——deliver 的 catch 分支据此转入
    // continueTerminalWorker(sourceImpl='claude-code', sourceSeq=1)，此时主线早已换成
    // 已终态的 codex#1。
    releaseGate(new WorkerExitedError(worker.worker_id, 1))

    // 核心断言：修复前，补送分支对已终态的新主线仍无条件调 sendInput，抛出的
    // WorkerExitedError 穿透 inbox.flush、条目 unshift 回队首，砸给 sendToWorker 的
    // 调用方——这里会 reject。修复后应当无感 resolve。
    await expect(send).resolves.toBeUndefined()

    // 已终态的新主线不该被无谓地 sendInput 一次（对失败必然发生的调用做了跳过判断）。
    expect(target.sendInputCalls).toHaveLength(0)
    // 而是被当作接续的新源头，走 revive。
    expect(target.resumeCalls).toHaveLength(1)
    expect(target.resumeCalls[0].prev).toMatchObject({
      worker_id: worker.worker_id,
      seq: 1,
      session_ref: newMainline.session_ref,
    })
    expect(target.resumeCalls[0].wakeInput).toMatch(/^并发终态竞态\n\n<workspace-git-observation>/)

    const after = (await harness.listWorkers((`test::${'friend-1'}` as ManagerKey)))[0]
    expect(after.incarnations).toHaveLength(3)
    const finalMainline = after.incarnations[after.incarnations.length - 1]
    expect(finalMainline.impl).toBe('codex')
    expect(finalMainline.state).toBe('running')

    // 消息没有滞留：没有产生 dead-letter（死信已降审计，读 events.jsonl 而非唤醒面）。
    const auditM3a = await readAuditLog(workersDir, worker.worker_id)
    const deadLetterEvents = auditM3a.filter(
      (e) => e.kind === 'state_changed' && (e.detail as Record<string, unknown> | undefined)?.kind === 'dead_letter'
    )
    expect(deadLetterEvents).toHaveLength(0)
  })

  it('新主线仍存活（台账未落终态）但 adapter.sendInput 权威地抛 WorkerExitedError：同样转入接续，不砸向调用方', async () => {
    const { harness, adaptersMap, workersDir } = await makeHarness()
    let releaseGate!: (err: Error) => void
    const gate = new Promise<void>((_resolve, reject) => {
      releaseGate = (err) => reject(err)
    })
    const source = new FakeAdapter({
      implId: 'claude-code',
      caps: { revive: true },
      onStateChange: harness.handleStateChange,
      sendInputBehavior: async () => {
        await gate
      },
    })
    const target = new FakeAdapter({
      implId: 'codex',
      caps: { revive: true },
      onStateChange: harness.handleStateChange,
      // 台账里新主线仍是 running（没有触发过任何状态回调），但 adapter 自己权威地判定
      // 化身已经不在了——修复前，补送分支对这次 sendInput 抛出的 WorkerExitedError 不做
      // 任何捕获，原样穿透。
      sendInputBehavior: (h) => {
        throw new WorkerExitedError(h.worker_id, h.seq)
      },
    })
    adaptersMap.set('claude-code', source)
    adaptersMap.set('codex', target)

    const worker = await harness.spawnWorker(spawnParams({ impl: 'claude-code' }))
    events.length = 0

    const send = harness.sendToWorker(worker.worker_id, '权威抛错场景', { raw: true })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(source.sendInputCalls).toHaveLength(1)

    await harness.switchWorkerImpl(worker.worker_id, 'codex', '并发切换')
    const afterSwitch = (await harness.listWorkers((`test::${'friend-1'}` as ManagerKey)))[0]
    const newMainline = afterSwitch.incarnations[afterSwitch.incarnations.length - 1]
    expect(newMainline.impl).toBe('codex')
    expect(newMainline.seq).toBe(1)
    expect(newMainline.state).toBe('running') // 台账未落终态，与上一条用例的区别所在

    releaseGate(new WorkerExitedError(worker.worker_id, 1))

    // 核心断言：修复前会 reject（补送分支的 sendInput 抛错未被捕获）。
    await expect(send).resolves.toBeUndefined()

    // 确实尝试过一次对新主线的正常投递，才发现它已经不在了。
    expect(target.sendInputCalls).toHaveLength(1)
    // 随后转入接续，以这个新主线为源头 revive。
    expect(target.resumeCalls).toHaveLength(1)
    expect(target.resumeCalls[0].prev).toMatchObject({
      worker_id: worker.worker_id,
      seq: 1,
      session_ref: newMainline.session_ref,
    })
    expect(target.resumeCalls[0].wakeInput).toMatch(/^权威抛错场景\n\n<workspace-git-observation>/)

    const after = (await harness.listWorkers((`test::${'friend-1'}` as ManagerKey)))[0]
    expect(after.incarnations).toHaveLength(3)
    // codex#1 被 revive 之前的补写收尾成终态（reviveIncarnation 既有逻辑：台账态未追上
    // adapter 真实状态时先回填）。这里的 'completed' 是**兜底缺省**：上面 releaseGate 抛的
    // WorkerExitedError 不带 ended_reason，回填拿不到真值。带得出真值的场景另有专门用例。
    const codexFirst = after.incarnations.find((i) => i.impl === 'codex' && i.state === 'exited')!
    expect(codexFirst.ended_reason).toBe('completed')
    const finalMainline = after.incarnations[after.incarnations.length - 1]
    expect(finalMainline.impl).toBe('codex')
    expect(finalMainline.state).toBe('running')

    // 死信已降审计：读 events.jsonl 而非唤醒面
    const auditM3b = await readAuditLog(workersDir, worker.worker_id)
    const deadLetterEvents = auditM3b.filter(
      (e) => e.kind === 'state_changed' && (e.detail as Record<string, unknown> | undefined)?.kind === 'dead_letter'
    )
    expect(deadLetterEvents).toHaveLength(0)
  })
})

describe('WorkerHarness.switchWorkerImpl — 终审 PoC 回归：M3 cancelled 是唯一硬拒绝，不得复活', () => {
  it('对已 cancelled 的 worker 调 switchWorkerImpl → 抛 TaskCancelledError，不 provision/不 spawn，task 仍是 cancelled', async () => {
    const { harness, adaptersMap } = await makeHarness()
    const source = new FakeAdapter({ implId: 'claude-code', caps: { revive: false } })
    const target = new FakeAdapter({ implId: 'codex', caps: { revive: false } })
    adaptersMap.set('claude-code', source)
    adaptersMap.set('codex', target)

    const worker = await harness.spawnWorker(spawnParams({ impl: 'claude-code' }))
    await harness.killWorker(worker.worker_id, '用户明确终止')

    const beforeSwitch = (await harness.listWorkers((`test::${'friend-1'}` as ManagerKey)))[0]
    expect(beforeSwitch.task.status).toBe('closed')
    events.length = 0

    // 主线化身已 exited（killed）→ handoffIncarnation 会跳过 kill 段，直接 provision+spawn
    // 新化身，reopenTaskForContinuation 命中终态走 reviveTask——task 会被无声复活成
    // running。这与 sendToWorker/continueTerminalWorker 已有的 cancelled 短路（§5.5"唯一
    // 硬拒绝"）不一致：用户明确要求终止的任务不应该被跨实现切换复活。
    await expect(harness.switchWorkerImpl(worker.worker_id, 'codex', '试图复活')).rejects.toThrow(TaskCancelledError)

    // 没有触碰目标实现：不 provision、不 spawn。
    expect(target.provisionCalls).toHaveLength(0)
    expect(target.spawnCalls).toHaveLength(0)

    // 台账原样：task 仍 cancelled，没有多出新化身。
    const after = (await harness.listWorkers((`test::${'friend-1'}` as ManagerKey)))[0]
    expect(after.task.status).toBe('closed')
    expect(after.incarnations).toHaveLength(1)

    // 没有产生 handoff 相关事件——pre-flight 在写 HANDOFF.md 和 kill 旧化身之前就已经拒绝
    //（进度节点为审计事件，完成点为唤醒事件，两者都不该出现）。
    expect(events.filter((e) => e.kind === 'lifecycle_changed')).toHaveLength(0)
  })
})

// ---- 三轮 review PoC 回归：handoff 目标是该 worker 已用过的 impl（含切回原实现、同实现
// 切换）必然在真实 adapter 上撞上"already spawned"守卫（三个 adapter 的 spawn 都硬编码
// seq=1，kill 不清除这道守卫记忆），重蹈 pre-flight 本该防住的"旧的没了、新的没建成"死结。
// FakeAdapter 默认没有这道守卫（spawnCalls 可以无限次成功），必须显式配 spawnBehavior 复刻
// 真实 adapter 的行为，测试才能真实复现死结，而不是被 FakeAdapter 的宽松行为掩盖。----

/**
 * 复刻真实 adapter（cc/codex/builtin）spawn 硬编码 seq=1 + "already spawned" 守卫的
 * spawnBehavior：同一 (impl, worker_id) 第二次调用 spawn 必然抛错，且 kill 不会清除这道
 * 记忆（`spawnedOnce` 是模块外部传入、跨越 kill 持续存在的状态，对齐真实 adapter 里
 * runtimes/builtinConfigs 不因 kill 被删除条目的事实）。
 */
function guardedSpawnBehavior(implLabel: string, spawnedOnce: Set<string>, impl: WorkerImplId) {
  return (spec: SpawnSpec): IncarnationHandle => {
    const key = `${impl}:${spec.worker_id}`
    if (spawnedOnce.has(key)) {
      throw new Error(`FakeAdapter(${implLabel}).spawn: worker_id ${spec.worker_id} already spawned in this process`)
    }
    spawnedOnce.add(key)
    return { worker_id: spec.worker_id, seq: 1, impl, session_ref: `ref-${spec.worker_id}#1` }
  }
}

describe('WorkerHarness — 三轮 review PoC 回归：handoff 目标是该 worker 已用过的 impl（含切回原实现、同实现切换）', () => {
  it('switchWorkerImpl 切回曾经用过的实现（cc → codex → cc）→ 抛 ImplAlreadyUsedError；源化身状态未变，且不会创建第二个私有 package', async () => {
    const { harness, adaptersMap, workersDir } = await makeHarness()
    const spawnedOnce = new Set<string>()
    const cc = new FakeAdapter({
      implId: 'claude-code',
      caps: { revive: true },
      onStateChange: harness.handleStateChange,
      spawnBehavior: guardedSpawnBehavior('claude-code', spawnedOnce, 'claude-code'),
    })
    const codex = new FakeAdapter({
      implId: 'codex',
      caps: { revive: true },
      onStateChange: harness.handleStateChange,
      spawnBehavior: guardedSpawnBehavior('codex', spawnedOnce, 'codex'),
    })
    adaptersMap.set('claude-code', cc)
    adaptersMap.set('codex', codex)

    const worker = await harness.spawnWorker(spawnParams({ impl: 'claude-code' }))
    const workspaceRoot = worker.incarnations[0].workspace

    // 第一次切换：cc → codex，单向切换不撞上这个守卫，正常完成。
    await harness.switchWorkerImpl(worker.worker_id, 'codex', '切到 codex')
    expect(codex.spawnCalls).toHaveLength(1)
    expect(cc.spawnCalls).toHaveLength(1) // 只有最初 spawnWorker 那一次

    await expect(fs.stat(join(workspaceRoot, 'HANDOFF.md'))).rejects.toMatchObject({ code: 'ENOENT' })
    const handoffDir = join(workersDir, worker.worker_id, 'handoffs')
    const handoffBefore = await fs.readdir(handoffDir)
    events.length = 0

    // 第二次切换：切回 claude-code（曾经用过的实现）。修复前会走到 handoffIncarnation
    // step 2（kill 当前主线 codex#1、标 superseded）之后，step 3 的 cc.spawn 撞上
    // guardedSpawnBehavior 的"already spawned"守卫抛错——此时 codex#1 已经被 kill，
    // 新化身建不成，worker 卡进死结。修复后 pre-flight 在 kill 之前就已经拒绝。
    await expect(harness.switchWorkerImpl(worker.worker_id, 'claude-code', '切回 cc')).rejects.toThrow(
      ImplAlreadyUsedError
    )

    // 目标（claude-code）没有新增 provision/spawn 调用——仍然只有最初 spawnWorker 那一次。
    expect(cc.spawnCalls).toHaveLength(1)
    expect(cc.provisionCalls).toHaveLength(1)

    // 源化身（当前主线 codex#1）状态未变：没有被 kill，没有被标 superseded——这正是死结
    // 场景里会被破坏的不变量。
    expect(codex.killCalls).toHaveLength(0)
    const [after] = await harness.listWorkers((`test::${'friend-1'}` as ManagerKey))
    const mainlineAfter = after.incarnations[after.incarnations.length - 1]
    expect(mainlineAfter.impl).toBe('codex')
    expect(mainlineAfter.seq).toBe(1)
    expect(mainlineAfter.state).toBe('running')
    expect(mainlineAfter.ended_reason).toBeUndefined()
    expect(after.incarnations).toHaveLength(2) // 没有多出第三条化身

    // The rejected preflight does not create a second package.
    expect(await fs.readdir(handoffDir)).toEqual(handoffBefore)

    // 没有产生新的 handoff 事件——pre-flight 在构造 package 和 kill 源化身之前就已经拒绝。
    expect(events.filter((e) => e.kind === 'lifecycle_changed')).toHaveLength(0)
  })

  it('switchWorkerImpl 切到当前正在用的同一个 impl（未曾切换过）→ 同样被 ImplAlreadyUsedError 拒绝，源化身原样存活', async () => {
    const { harness, adaptersMap } = await makeHarness()
    const spawnedOnce = new Set<string>()
    const cc = new FakeAdapter({
      implId: 'claude-code',
      caps: { revive: true },
      onStateChange: harness.handleStateChange,
      spawnBehavior: guardedSpawnBehavior('claude-code', spawnedOnce, 'claude-code'),
    })
    adaptersMap.set('claude-code', cc)

    const worker = await harness.spawnWorker(spawnParams({ impl: 'claude-code' }))
    const workspaceRoot = worker.incarnations[0].workspace
    events.length = 0

    await expect(harness.switchWorkerImpl(worker.worker_id, 'claude-code', '切到同一个 impl')).rejects.toThrow(
      ImplAlreadyUsedError
    )

    expect(cc.killCalls).toHaveLength(0)
    expect(cc.spawnCalls).toHaveLength(1) // 仍然只有最初 spawnWorker 那一次

    const [after] = await harness.listWorkers((`test::${'friend-1'}` as ManagerKey))
    expect(after.incarnations).toHaveLength(1)
    expect(after.incarnations[0].state).toBe('running')
    expect(after.incarnations[0].ended_reason).toBeUndefined()

    await expect(fs.readFile(join(workspaceRoot, 'HANDOFF.md'), 'utf-8')).rejects.toThrow() // 文件未被创建
    expect(events.filter((e) => e.kind === 'lifecycle_changed')).toHaveLength(0)
  })

  it('sendToWorker 触发的自动 handoff（revive:false）在"原 impl 已用过"时改选一个未用过的 impl 并成功', async () => {
    const { harness, adaptersMap, workersDir } = await makeHarness()
    const spawnedOnce = new Set<string>()
    // mainline 用的实现（revive:false，触发自动 handoff）——它本身就是"已用过"的那个 impl，
    // handoffIncarnation 若沿用它会必然撞上 spawn 守卫。
    const mainlineAdapter = new FakeAdapter({
      implId: 'claude-code',
      caps: { revive: false },
      onStateChange: harness.handleStateChange,
      sendInputBehavior: (h) => {
        throw new WorkerExitedError(h.worker_id, h.seq)
      },
      spawnBehavior: guardedSpawnBehavior('claude-code', spawnedOnce, 'claude-code'),
    })
    // 未用过的目标：defaultImpl（'builtin'，见 makeHarness）本身就还没被这个 worker 用过，
    // pickUnusedImpl 应该直接选中它。
    const builtinTarget = new FakeAdapter({
      implId: 'builtin',
      onStateChange: harness.handleStateChange,
      spawnBehavior: guardedSpawnBehavior('builtin', spawnedOnce, 'builtin'),
    })
    adaptersMap.set('claude-code', mainlineAdapter)
    adaptersMap.set('builtin', builtinTarget)

    const worker = await harness.spawnWorker(spawnParams({ impl: 'claude-code' }))
    events.length = 0

    await expect(harness.sendToWorker(worker.worker_id, '接着做完')).resolves.toBeUndefined()

    // 改选到了未用过的 'builtin'，不是原 impl 'claude-code'。
    expect(builtinTarget.spawnCalls).toHaveLength(1)
    expect(mainlineAdapter.killCalls).toHaveLength(1) // 源化身（claude-code#1）被 kill 标 superseded

    const [w] = await harness.listWorkers((`test::${'friend-1'}` as ManagerKey))
    const newEntry = w.incarnations[w.incarnations.length - 1]
    expect(newEntry.impl).toBe('builtin')
    expect(newEntry.state).toBe('running')
    expect(w.task.status).toBe('running')
    const auditAuto = await readAuditLog(workersDir, worker.worker_id)
    expect(auditAuto.filter((e) => e.kind === 'lifecycle_changed' && changeOf(e) === 'handoff_started')).toHaveLength(1)
  })

  it('sendToWorker 触发的自动 handoff（revive:false）在所有已注册 impl 都用过时 → 抛 ImplAlreadyUsedError，不动源化身', async () => {
    const { harness, adaptersMap } = await makeHarness()
    const spawnedOnce = new Set<string>()
    // 只注册一个实现（'builtin'，恰好也是 makeHarness 的 defaultImpl），且它就是 mainline
    // 正在用的 impl——除它之外没有任何"未用过"的可选目标，pickUnusedImpl 只能落回
    // defaultImpl（同样已用过），handoffIncarnation 的 pre-flight 统一抛错。
    const mainlineAdapter = new FakeAdapter({
      implId: 'builtin',
      caps: { revive: false },
      onStateChange: harness.handleStateChange,
      sendInputBehavior: (h) => {
        throw new WorkerExitedError(h.worker_id, h.seq)
      },
      spawnBehavior: guardedSpawnBehavior('builtin', spawnedOnce, 'builtin'),
    })
    adaptersMap.set('builtin', mainlineAdapter)

    const worker = await harness.spawnWorker(spawnParams())
    const workspaceRoot = worker.incarnations[0].workspace
    events.length = 0

    // sendToWorker 的契约是"投递永不因状态失败"——continueTerminalWorker 的 cancelled 短路
    // 走 dead-letter 不重新抛出，但 ImplAlreadyUsedError 不是那种"消息可以留到下次重试"的
    // 场景（不是并发窗口、也不是 cancelled），是配置/能力层面的硬失败，原样向上抛给调用方。
    await expect(harness.sendToWorker(worker.worker_id, '接着做完')).rejects.toThrow(ImplAlreadyUsedError)

    // 源化身没有被 kill、没有被标 superseded——pre-flight 在 kill 之前就已经拒绝。
    expect(mainlineAdapter.killCalls).toHaveLength(0)
    const [after] = await harness.listWorkers((`test::${'friend-1'}` as ManagerKey))
    expect(after.incarnations).toHaveLength(1)
    expect(after.incarnations[0].state).toBe('running')
    expect(after.incarnations[0].ended_reason).toBeUndefined()

    await expect(fs.readFile(join(workspaceRoot, 'HANDOFF.md'), 'utf-8')).rejects.toThrow() // 文件未被创建
    expect(events.filter((e) => e.kind === 'lifecycle_changed')).toHaveLength(0)
  })
})

/**
 * P5 修复:`HarnessEvent.task_status` —— §5.3 接续路径上的两个 task 级迁移点
 * (reviveIncarnation 的 `resumed`、handoffIncarnation 第 4 步的 `spawned`)。这两处是把
 * **终态 task 拉回 running** 的唯一合法出边(§5.2 接续例外),也正是评审 PoC 里让"读晚一步"
 * 吞掉终态 `completed` 的那次落账;事件自带状态之后,终态与这次复活各发各的,不再互相覆盖。
 * 同一条路径上的纯记录节点(handoff_started / superseded,已折入 lifecycle_changed 且只落审计)不动
 * task.status,一律不带。
 */
describe('HarnessEvent.task_status —— 透明接续的迁移点', () => {
  it('revive:终态化身之上接续 → resumed 带 running(与台账落账值一致)', async () => {
    const { harness, adaptersMap } = await makeHarness()
    const fake = new FakeAdapter({ caps: { revive: true }, onStateChange: harness.handleStateChange })
    adaptersMap.set('builtin', fake)

    const worker = await harness.spawnWorker(spawnParams())
    fake.emitStateChange({ worker_id: worker.worker_id, seq: 1, impl: 'builtin', session_ref: `ref-${worker.worker_id}#1` }, 'exited')
    await waitUntil(async () => {
      const [w] = await harness.listWorkers((`test::${'friend-1'}` as ManagerKey))
      return w.task.status === 'halted' && events.some((e) => e.kind === 'state_changed' && e.task_status === 'halted')
    })
    // 终态那一跳自己也带了状态(processStateChange 主线分支)
    const exitedStateEvent = events.filter((e) => e.kind === 'state_changed').pop()!
    expect(exitedStateEvent.task_status).toBe('halted')
    events.length = 0

    await harness.sendToWorker(worker.worker_id, '还有件事要办')

    const resumed = events.filter((e) => e.kind === 'lifecycle_changed' && changeOf(e) === 'resumed')
    expect(resumed).toHaveLength(1)
    expect(resumed[0].task_status).toBe('running')
    const [w] = await harness.listWorkers((`test::${'friend-1'}` as ManagerKey))
    expect(w.task.status).toBe('running')
  })

  it('handoff:交接产出新化身 → spawned 带 running;handoff_started / superseded 不带', async () => {
    const { harness, adaptersMap, workersDir } = await makeHarness()
    const fake = new FakeAdapter({
      caps: { revive: false },
      onStateChange: harness.handleStateChange,
      sendInputBehavior: (h) => {
        throw new WorkerExitedError(h.worker_id, h.seq)
      },
    })
    adaptersMap.set('builtin', fake)
    adaptersMap.set('claude-code', new FakeAdapter({ implId: 'claude-code', onStateChange: harness.handleStateChange }))

    const worker = await harness.spawnWorker(spawnParams())
    events.length = 0

    await harness.sendToWorker(worker.worker_id, '接着把剩下的做完')

    const spawned = events.filter((e) => e.kind === 'lifecycle_changed' && changeOf(e) === 'spawned')
    expect(spawned).toHaveLength(1)
    expect(spawned[0].task_status).toBe('running')

    // handoff_started / superseded 已降审计：读 events.jsonl 而非唤醒面
    const audit = await readAuditLog(workersDir, worker.worker_id)
    expect(audit.filter((e) => e.kind === 'lifecycle_changed' && changeOf(e) === 'handoff_started')[0].task_status).toBeUndefined()
    expect(audit.filter((e) => e.kind === 'lifecycle_changed' && changeOf(e) === 'superseded')[0].task_status).toBeUndefined()
  })
})

describe('legacy incarnation guardrails', () => {
  const managerKey = 'test::legacy-session' as ManagerKey
  const permissions = {
    tool_access: { memory: false, messaging: false, task: false, mcp_skill: false, file_io: true, browser: false, shell: false, remote_exec: false, desktop: false },
    cli_access: { provider: 'none', agent: 'none', mcp: 'none', skill: 'none', schedule: 'none', channel: 'none', friend: 'none', permission: 'none', config: 'none', undo: 'none' },
    get storage() { return { workspace_path: join(dataDir, 'workspace'), access: 'readwrite' as const } },
    memory_scopes: ['legacy'],
  } as const

  function continuationAuth() {
    return {
      manager_key: managerKey,
      principal_kind: 'friend' as const,
      principal_generation: 1,
      principal_permissions: permissions,
    }
  }

  async function addLegacy(
    ledger: LedgerStore,
    workerId: string,
    overrides: { status?: LedgerWorker['task']['status']; endedReason?: 'completed' | 'failed' | 'pre_migration' | 'killed' } = {},
  ): Promise<void> {
    const at = now()
    await fs.mkdir(join(dataDir, 'workspace'), { recursive: true })
    await fs.mkdir(join(dataDir, 'workers', workerId), { recursive: true })
    await fs.writeFile(join(dataDir, 'workers', workerId, 'legacy-task.json'), JSON.stringify({ id: 'old-task' }))
    await ledger.importLegacyWorker(managerKey, {
      worker_id: workerId,
      manager_key: managerKey,
      task: { id: workerId, title: 'legacy', status: overrides.status ?? 'halted', created_at: at },
      origin: { trigger_type: 'system' },
      report_to: { channel_id: 'test', session_id: 'legacy-session' },
      incarnations: [{ seq: 1, impl: 'legacy', state: 'exited', workspace: join(dataDir, 'workspace'), started_at: at, ended_at: at, ended_reason: overrides.endedReason ?? 'completed' }],
      legacy_source: { kind: 'v2_admin_task', admin_task_id: 'old-task', trace_ids: [], imported_at: at },
      updated_at: at,
    } satisfies LedgerWorker)
  }

  it.each(['builtin', 'legacy'] as const)('retains the Agent role without a CLI credential when handing off %s to a personal external tool', async source => {
    let owner: PersonalWorkerPresences
    const issue = vi.fn(async () => ({ token: 'test-grant', expires_at: now() }))
    const { harness, ledger, adaptersMap } = await makeHarness({
      validateLegacyContinuationAuth: async () => true,
      getPersonalWorkerPresences: () => owner, issueAgentCliCredential: issue,
    })
    owner = new PersonalWorkerPresences(ledger, async () => {})
    vi.spyOn(owner, 'run').mockImplementation(async (_attempt, verify, action) => { await verify(); return action() })
    const external = new FakeAdapter({ implId: 'claude-code', onStateChange: harness.handleStateChange })
    adaptersMap.set('claude-code', external)
    if (source === 'builtin') {
      const builtin = new FakeAdapter({ implId: 'builtin', onStateChange: harness.handleStateChange })
      adaptersMap.set('builtin', builtin)
      const worker = await harness.spawnWorker(spawnParams({ impl: 'builtin',
        target_session: { channel_id: 'test', session_id: 'friend-1', type: 'private' } }))
      expect(builtin.spawnCalls[0].execution_env).toEqual({ CRABOT_TOKEN: 'test-grant', CRABOT_ACTOR: 'agent' })
      issue.mockClear()
      await harness.switchWorkerImpl(worker.worker_id, 'claude-code', 'continue')
    } else {
      await addLegacy(ledger, 'w-legacy-external')
      await harness.sendToWorker('w-legacy-external', 'continue', { legacyContinuationAuth: continuationAuth() })
    }
    expect(external.spawnCalls).toHaveLength(1)
    expect(external.spawnCalls[0].execution_env).toEqual({ CRABOT_ACTOR: 'agent' })
    expect(issue).not.toHaveBeenCalled()
  })

  it('getWorkerTerminal returns legacy unavailable without adapter lookup', async () => {
    const { harness, ledger, adaptersMap } = await makeHarness()
    await addLegacy(ledger, 'w-legacy-output')
    expect(await harness.getWorkerTerminal('w-legacy-output')).toEqual({ kind: 'unavailable', unavailable_reason: 'legacy_without_terminal_snapshot' })
    expect(adaptersMap.size).toBe(0)
  })

  it('sendToWorker dead-letters a legacy item without auth before adapter lookup', async () => {
    const settled: string[] = []
    const { harness, ledger, adaptersMap, workersDir } = await makeHarness()
    await addLegacy(ledger, 'w-legacy-send')
    await expect(harness.sendToWorker('w-legacy-send', 'continue', {
      onSettled: (result) => { settled.push(result) },
    })).resolves.toBeUndefined()
    expect(settled).toEqual(['dead_letter'])
    // 死信已降审计：读 events.jsonl 而非唤醒面
    expect(await readAuditLog(workersDir, 'w-legacy-send')).toContainEqual(expect.objectContaining({
      kind: 'state_changed',
      detail: expect.objectContaining({ reason: 'legacy_continuation_authorization_invalid' }),
    }))
    expect(adaptersMap.size).toBe(0)
  })

  it('malformed auth is dead-lettered before target preflight or context writes', async () => {
    const { harness, ledger, adaptersMap, workersDir } = await makeHarness({
      validateLegacyContinuationAuth: async () => true,
    })
    await addLegacy(ledger, 'w-legacy-malformed-auth')
    const target = new FakeAdapter({ implId: 'builtin' })
    adaptersMap.set('builtin', target)

    await harness.sendToWorker('w-legacy-malformed-auth', 'continue', {
      legacyContinuationAuth: {
        ...continuationAuth(),
        principal_permissions: {},
      } as never,
    })

    expect(target.preflightProvisionCalls).toHaveLength(0)
    expect(target.provisionCalls).toHaveLength(0)
    expect(target.spawnCalls).toHaveLength(0)
    await expect(fs.stat(join(workersDir, 'w-legacy-malformed-auth', 'context.json')))
      .rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('legacy continuation validates auth before side effects, then spawns a fresh v3 incarnation without legacy adapter access', async () => {
    const { harness, ledger, adaptersMap, workersDir } = await makeHarness({
      validateLegacyContinuationAuth: async () => true,
    })
    await addLegacy(ledger, 'w-legacy-success')
    await fs.mkdir(join(workersDir, 'w-legacy-success'), { recursive: true })
    await fs.writeFile(join(workersDir, 'w-legacy-success', 'legacy-task.json'), JSON.stringify({ id: 'old-task' }))
    const target = new FakeAdapter({ implId: 'builtin', onStateChange: harness.handleStateChange })
    adaptersMap.set('builtin', target)
    const adapterGet = vi.spyOn(adaptersMap, 'get')

    await harness.sendToWorker('w-legacy-success', 'continue', {
      legacyContinuationAuth: continuationAuth(),
    })

    const worker = (await ledger.findWorker('w-legacy-success'))!.worker
    expect(worker.task.status).toBe('running')
    expect(worker.incarnations).toHaveLength(2)
    expect(worker.incarnations[1]).toMatchObject({ impl: 'builtin', state: 'running' })
    expect(target.preflightProvisionCalls).toHaveLength(1)
    expect(target.provisionCalls).toHaveLength(1)
    expect(target.spawnCalls).toHaveLength(1)
    expect(target.killCalls).toHaveLength(0)
    expect(target.resumeCalls).toHaveLength(0)
    expect(adapterGet.mock.calls.some(([impl]) => String(impl) === 'legacy')).toBe(false)
    expect(JSON.parse(await fs.readFile(join(workersDir, 'w-legacy-success', 'context.json'), 'utf8'))).toEqual({
      principal_permissions: permissions,
    })
    const handoff = await readHandoffPackage(workersDir, 'w-legacy-success', target.spawnCalls[0].prompt)
    expect(handoff.sources).toContain('persisted_activity')
    expect(JSON.stringify(handoff)).toContain('old-task')
    expect(JSON.stringify(handoff)).not.toContain('resume_checkpoint')
    await expect(fs.stat(join(dataDir, 'workspace', 'HANDOFF.md'))).rejects.toMatchObject({ code: 'ENOENT' })
    const auditLegacy = await readAuditLog(workersDir, 'w-legacy-success')
    expect(auditLegacy.some((event) => event.kind === 'lifecycle_changed' && changeOf(event) === 'handoff_started')).toBe(true)
  })

  it('歧义 v3 历史先归档，再只用归档台账和持久 activity 生成 handoff', async () => {
    const { harness, ledger, adaptersMap, workersDir } = await makeHarness({
      validateLegacyContinuationAuth: async () => true,
    })
    const workerId = 'w-ambiguous-v3-legacy'
    const workspace = join(dataDir, 'workspace')
    const at = now()
    const originalIncarnations = [
      { impl: 'builtin', seq: 1, state: 'exited', workspace, started_at: at, ended_at: at, ended_reason: 'completed', session_ref: 'builtin-1' },
      { impl: 'claude-code', seq: 1, state: 'exited', workspace, started_at: at, ended_at: at, ended_reason: 'completed', session_ref: 'claude-1' },
      { impl: 'claude-code', seq: 2, state: 'running', workspace, started_at: at, session_ref: 'claude-2', forked_from: 1 },
    ]
    await fs.mkdir(join(dataDir, 'ledgers'), { recursive: true })
    await fs.mkdir(workspace, { recursive: true })
    await fs.writeFile(join(dataDir, 'ledgers', managerKeyToFilename(managerKey)), JSON.stringify({
      manager_key: managerKey,
      workers: [{
        worker_id: workerId,
        manager_key: managerKey,
        task: { id: workerId, title: 'ambiguous history', status: 'running', created_at: at },
        origin: { trigger_type: 'system' },
        report_to: { channel_id: 'test', session_id: 'legacy-session' },
        incarnations: originalIncarnations,
        updated_at: at,
      }],
    }))
    const archived = (await ledger.findWorker(workerId))!.worker
    const legacy = archived.incarnations[0]
    expect(archived.legacy_source).toMatchObject({ kind: 'ambiguous_v3_ledger', original_incarnations: originalIncarnations })
    const internals = harness as unknown as { nativeActivityStore: { commitObservation(params: unknown): Promise<void> } }
    await internals.nativeActivityStore.commitObservation({
      worker_id: workerId,
      cursor: { incarnation_id: legacy.incarnation_id, impl: 'legacy', seq: 1, offset: 1 },
      activity: [{ ts: at, kind: 'message', role: 'assistant', summary: 'persisted activity survives the archived source' }],
    })
    const target = new FakeAdapter({ implId: 'builtin', onStateChange: harness.handleStateChange })
    adaptersMap.set('builtin', target)
    const adapterGet = vi.spyOn(adaptersMap, 'get')

    await harness.sendToWorker(workerId, 'continue from archive', { legacyContinuationAuth: continuationAuth() })

    expect(target.spawnCalls).toHaveLength(1)
    expect(adapterGet.mock.calls.some(([impl]) => String(impl) === 'legacy')).toBe(false)
    const handoff = await readHandoffPackage(workersDir, workerId, target.spawnCalls[0].prompt)
    expect(handoff.sources).toEqual(expect.arrayContaining(['ledger', 'persisted_activity']))
    expect(JSON.stringify(handoff)).toContain('Archived source: claude-code#2 running forked_from=1')
    expect(JSON.stringify(handoff)).toContain('persisted activity survives the archived source')
  })

  it('invalid auth settles and does not block a later valid continuation', async () => {
    let authorized = false
    const { harness, ledger, adaptersMap } = await makeHarness({
      validateLegacyContinuationAuth: async () => authorized,
    })
    await addLegacy(ledger, 'w-legacy-auth-retry')
    const target = new FakeAdapter({ implId: 'builtin' })
    adaptersMap.set('builtin', target)

    await harness.sendToWorker('w-legacy-auth-retry', 'invalid', {
      legacyContinuationAuth: continuationAuth(),
    })
    expect(target.preflightProvisionCalls).toHaveLength(0)

    authorized = true
    await harness.sendToWorker('w-legacy-auth-retry', 'valid', {
      legacyContinuationAuth: continuationAuth(),
    })
    expect(target.spawnCalls).toHaveLength(1)
    expect(target.spawnCalls[0].prompt).toContain('valid')
    expect(target.spawnCalls[0].prompt).not.toContain('invalid')
  })

  it('failed and pre-migration legacy workers are eligible for the same fresh-v3 path', async () => {
    const { harness, ledger, adaptersMap } = await makeHarness({
      validateLegacyContinuationAuth: async () => true,
    })
    const target = new FakeAdapter({ implId: 'builtin' })
    adaptersMap.set('builtin', target)
    await addLegacy(ledger, 'w-legacy-failed', { status: 'halted', endedReason: 'failed' })
    await addLegacy(ledger, 'w-legacy-pre-migration', { status: 'halted', endedReason: 'pre_migration' })

    await harness.sendToWorker('w-legacy-failed', 'continue failed', {
      legacyContinuationAuth: continuationAuth(),
    })
    await harness.sendToWorker('w-legacy-pre-migration', 'continue migration', {
      legacyContinuationAuth: continuationAuth(),
    })

    expect((await ledger.findWorker('w-legacy-failed'))?.worker.task.status).toBe('running')
    expect((await ledger.findWorker('w-legacy-pre-migration'))?.worker.task.status).toBe('running')
    expect(target.spawnCalls).toHaveLength(2)
  })

  it('cancelled legacy workers are rejected before target preflight', async () => {
    const { harness, ledger, adaptersMap } = await makeHarness({
      validateLegacyContinuationAuth: async () => true,
    })
    await addLegacy(ledger, 'w-legacy-closed', { status: 'closed', endedReason: 'killed' })
    const target = new FakeAdapter({ implId: 'builtin' })
    adaptersMap.set('builtin', target)

    await expect(harness.sendToWorker('w-legacy-closed', 'continue', {
      legacyContinuationAuth: continuationAuth(),
    })).rejects.toBeInstanceOf(TaskCancelledError)
    expect(target.preflightProvisionCalls).toHaveLength(0)
    expect(target.provisionCalls).toHaveLength(0)
    expect(target.spawnCalls).toHaveLength(0)
  })

  it('preflight failure leaves context, private handoff storage and ledger untouched', async () => {
    const { harness, ledger, adaptersMap, workersDir } = await makeHarness({
      validateLegacyContinuationAuth: async () => true,
    })
    await addLegacy(ledger, 'w-legacy-preflight')
    const target = new FakeAdapter({
      implId: 'builtin',
      preflightProvisionBehavior: () => { throw new Error('preflight denied') },
    })
    adaptersMap.set('builtin', target)

    await expect(harness.sendToWorker('w-legacy-preflight', 'continue', {
      legacyContinuationAuth: continuationAuth(),
    })).rejects.toThrow('preflight denied')

    expect(target.provisionCalls).toHaveLength(0)
    expect(target.spawnCalls).toHaveLength(0)
    await expect(fs.stat(join(workersDir, 'w-legacy-preflight', 'context.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.stat(join(workersDir, 'w-legacy-preflight', 'handoffs'))).rejects.toMatchObject({ code: 'ENOENT' })
    const worker = (await ledger.findWorker('w-legacy-preflight'))!.worker
    expect(worker.task.status).toBe('halted')
    expect(worker.incarnations).toHaveLength(1)
  })

  it('startup reconciliation leaves terminal legacy workers unchanged without adapter lookup', async () => {
    const { harness, ledger, adaptersMap } = await makeHarness()
    await addLegacy(ledger, 'w-legacy-reconcile', { status: 'closed' })
    await expect(harness.reconcileOnStartup()).resolves.toMatchObject({ unchanged: ['w-legacy-reconcile'] })
    expect(adaptersMap.size).toBe(0)
  })
})
