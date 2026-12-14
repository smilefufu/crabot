import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  WorkerHarness,
  WorkerThreadMismatchError,
  type HarnessDeps,
  type SpawnWorkerParams,
} from '../../../src/workers/harness/harness'
import {
  WorkerThreadCursorStore,
  type FetchThreadHistoryFn,
  type FetchThreadHistoryParams,
  type ThreadHistoryMessage,
} from '../../../src/workers/harness/thread-context.js'
import { LedgerStore } from '../../../src/workers/harness/ledger-store'
import { WorkspaceManager } from '../../../src/workers/harness/workspace-manager'
import { WorkerContextStore } from '../../../src/workers/harness/context-store'
import type { ManagerKey } from '../../../src/workers/harness/ledger-types'
import { WorkerExitedError } from '../../../src/workers/errors'
import { BUILTIN_WORKER_PERMISSIONS } from '../../../src/workers/builtin/runtime'
import type {
  AdapterCapabilities,
  CapabilityBundle,
  DetectResult,
  IncarnationHandle,
  IncarnationRef,
  ResumeOptions,
  SpawnSpec,
  WorkerAdapter,
  WorkerContractState,
  WorkerImplId,
  Workspace,
} from '../../../src/workers/types'
import type { ResolvedPermissions } from '../../../src/types'

function handleKey(h: IncarnationHandle): string {
  return `${h.worker_id}#${h.seq}`
}

class FakeThreadAdapter implements WorkerAdapter {
  readonly implId: WorkerImplId
  readonly spawnCalls: SpawnSpec[] = []
  readonly resumeCalls: Array<{ prev: IncarnationRef; wakeInput: string; opts?: ResumeOptions }> = []
  readonly sendInputCalls: Array<{ h: IncarnationHandle; text: string; opts?: { raw?: boolean } }> = []
  private readonly states = new Map<string, WorkerContractState>()
  private nextSeq = 1

  constructor(private readonly opts: {
    readonly implId?: WorkerImplId
    readonly caps?: Partial<AdapterCapabilities>
    readonly onStateChange?: (h: IncarnationHandle, state: WorkerContractState, report?: { readonly endReason: 'completed' | 'failed' | 'killed' | 'superseded' | 'crashed' | 'pre_migration' }) => void
    readonly sendInputBehavior?: (h: IncarnationHandle, text: string) => Promise<void> | void
  } = {}) {
    this.implId = opts.implId ?? 'builtin'
  }

  async detect(): Promise<DetectResult> {
    return { installed: true, activated: true }
  }

  async provision(_ws: Workspace, _caps: CapabilityBundle): Promise<void> {}

  async spawn(spec: SpawnSpec): Promise<IncarnationHandle> {
    this.spawnCalls.push(spec)
    const seq = this.nextSeq++
    const handle: IncarnationHandle = {
      worker_id: spec.worker_id,
      seq,
      impl: this.implId,
      session_ref: `sess-${this.implId}-${seq}`,
    }
    this.states.set(handleKey(handle), 'running')
    return handle
  }

  async resume(prev: IncarnationRef, wakeInput: string, opts?: ResumeOptions): Promise<IncarnationHandle> {
    this.resumeCalls.push({ prev, wakeInput, opts })
    const seq = Math.max(this.nextSeq, prev.seq + 1)
    this.nextSeq = seq + 1
    const handle: IncarnationHandle = {
      worker_id: prev.worker_id,
      seq,
      impl: this.implId,
      session_ref: prev.session_ref,
    }
    this.states.set(handleKey(handle), 'running')
    return handle
  }

  async fork(): Promise<IncarnationHandle> {
    throw new Error('not used')
  }

  async sendInput(h: IncarnationHandle, text: string, opts?: { raw?: boolean }): Promise<void> {
    this.sendInputCalls.push({ h, text, opts })
    await this.opts.sendInputBehavior?.(h, text)
  }

  async readTerminal() {
    return { kind: 'unavailable' as const, unavailable_reason: 'not_used' }
  }

  async state(h: IncarnationHandle): Promise<WorkerContractState> {
    return this.states.get(handleKey(h)) ?? 'exited'
  }

  async inspectSupervisionActivity(_h: IncarnationHandle, cursor?: { offset: number }) {
    return { kind: 'unknown' as const, next_cursor: cursor ?? { offset: 0 } }
  }

  async kill(h: IncarnationHandle): Promise<void> {
    this.states.set(handleKey(h), 'exited')
  }

  capabilities(): AdapterCapabilities {
    return { fork: false, revive: true, goalMode: false, subagent: false, structuredTrace: false, ...this.opts.caps }
  }

  emitExited(h: IncarnationHandle): void {
    this.states.set(handleKey(h), 'exited')
    this.opts.onStateChange?.(h, 'exited', { endReason: 'completed' })
  }
}

async function waitUntil(cond: () => Promise<boolean>, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await cond()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`)
}

const MANAGER_KEY = 'feishu::oc_group_1' as ManagerKey
const ALL_READWRITE_PERMS: ResolvedPermissions = {
  ...BUILTIN_WORKER_PERMISSIONS,
  tool_access: { ...BUILTIN_WORKER_PERMISSIONS.tool_access, file_io: true },
  storage: { scope: 'all', access: 'readwrite' },
}

let dataDir: string
let nowMs: number

function nowIso(): string {
  nowMs += 1000
  return new Date(nowMs).toISOString()
}

function makeMsg(id: string, ts: string, text: string, name = 'Alice'): ThreadHistoryMessage {
  return {
    platform_message_id: id,
    sender: { platform_user_id: `u_${name}`, platform_display_name: name },
    content: { type: 'text', text },
    features: { thread_id: 'omt_1' },
    platform_timestamp: ts,
  }
}

async function setupHarness(opts: {
  fetchThreadHistory?: FetchThreadHistoryFn
  builtinCaps?: Partial<AdapterCapabilities>
  codexCaps?: Partial<AdapterCapabilities>
  sendInputBehavior?: (h: IncarnationHandle, text: string) => Promise<void> | void
} = {}) {
  const ledgersDir = join(dataDir, 'ledgers')
  const workspacesRoot = join(dataDir, 'workspaces')
  const workersDir = join(dataDir, 'workers')
  const profileDir = join(dataDir, 'profile')
  await fs.mkdir(workspacesRoot, { recursive: true })
  await fs.mkdir(profileDir, { recursive: true })

  const ledger = new LedgerStore(ledgersDir)
  const workspaces = new WorkspaceManager(workspacesRoot, profileDir)
  const adapters = new Map<WorkerImplId, WorkerAdapter>()

  const deps: HarnessDeps = {
    adapters,
    defaultImpl: 'builtin',
    ledger,
    workspaces,
    workersDir,
    now: nowIso,
    onEvent: () => {},
    ...(opts.fetchThreadHistory ? { fetchThreadHistory: opts.fetchThreadHistory } : {}),
  }

  const harness = new WorkerHarness(deps)
  const builtinAdapter = new FakeThreadAdapter({
    implId: 'builtin',
    caps: opts.builtinCaps,
    onStateChange: harness.handleStateChange,
    sendInputBehavior: opts.sendInputBehavior,
  })
  const codexAdapter = new FakeThreadAdapter({
    implId: 'codex',
    caps: opts.codexCaps,
    onStateChange: harness.handleStateChange,
  })
  adapters.set('builtin', builtinAdapter)
  adapters.set('codex', codexAdapter)

  return { harness, builtinAdapter, codexAdapter, ledger, workersDir, workspacesRoot }
}

function spawnParams(overrides: Partial<SpawnWorkerParams> = {}): SpawnWorkerParams {
  return {
    managerKey: MANAGER_KEY,
    title: '调查话题讨论问题',
    prompt: '请分析讨论并给出修复方案',
    origin: { spawned_by_episode: 'ep-1', trigger_type: 'message' },
    report_to: { channel_id: 'feishu-1', session_id: 'oc_group_1' },
    principal_permissions: ALL_READWRITE_PERMS,
    ...overrides,
  }
}

beforeEach(async () => {
  dataDir = await fs.mkdtemp(join(tmpdir(), 'thread-context-test-'))
  nowMs = Date.parse('2026-12-14T10:00:00.000Z')
})

afterEach(async () => {
  await fs.rm(dataDir, { recursive: true, force: true })
})

describe('WorkerHarness Thread Context Assembly & Reuse Guard', () => {
  it('spawn 携带 thread_id 且讨论 <=12K 时内联装配 <thread_context>，落盘 report_to 与 thread-cursor.json 且不污染 context.json', async () => {
    const fetchCalls: FetchThreadHistoryParams[] = []
    const fetchThreadHistory: FetchThreadHistoryFn = async (params) => {
      fetchCalls.push(params)
      return [
        makeMsg('m_2', '2026-12-14T09:02:00.000Z', '第二条讨论', 'Bob'),
        makeMsg('m_1', '2026-12-14T09:01:00.000Z', '首条背景', 'Alice'),
      ]
    }
    const { harness, builtinAdapter, workersDir } = await setupHarness({ fetchThreadHistory })

    const worker = await harness.spawnWorker(spawnParams({
      thread_id: 'omt_1',
      report_to: { channel_id: 'feishu-1', session_id: 'oc_group_1', thread_id: 'omt_1' },
    }))

    expect(fetchCalls).toEqual([{
      channel_id: 'feishu-1',
      session_id: 'oc_group_1',
      thread_id: 'omt_1',
      limit: 200,
    }])
    expect(worker.report_to).toEqual({
      channel_id: 'feishu-1',
      session_id: 'oc_group_1',
      thread_id: 'omt_1',
    })
    const prompt = builtinAdapter.spawnCalls[0].prompt
    expect(prompt).toContain('<thread_context thread_id="omt_1">')
    expect(prompt.indexOf('首条背景')).toBeLessThan(prompt.indexOf('第二条讨论'))

    const cursorStore = new WorkerThreadCursorStore(workersDir)
    const cursor = await cursorStore.read(worker.worker_id)
    expect(cursor).toMatchObject({
      thread_id: 'omt_1',
      impl: 'builtin',
      last_message_id: 'm_2',
      last_timestamp: '2026-12-14T09:02:00.000Z',
      boundary_message_ids: ['m_2'],
    })

    const rawContext = await new WorkerContextStore(workersDir).read(worker.worker_id)
    expect(rawContext).not.toHaveProperty('thread_id')
    expect(rawContext).not.toHaveProperty('thread_cursor')
  })

  it('讨论 >12K 且无指定 workspace（默认隔离任务目录）时写 .crabot-thread-context.md 并附尾预览', async () => {
    const messages = Array.from({ length: 12 }, (_, idx) =>
      makeMsg(`m_${idx + 1}`, `2026-12-14T09:${String(idx).padStart(2, '0')}:00.000Z`, `第${idx + 1}条：` + 'x'.repeat(1200)),
    )
    const { harness, builtinAdapter } = await setupHarness({
      fetchThreadHistory: async () => messages,
    })

    const worker = await harness.spawnWorker(spawnParams({
      thread_id: 'omt_1',
      report_to: { channel_id: 'feishu-1', session_id: 'oc_group_1', thread_id: 'omt_1' },
    }))

    const taskRoot = builtinAdapter.spawnCalls[0].workspace.root
    const contextFile = join(taskRoot, '.crabot-thread-context.md')
    const fileBody = await fs.readFile(contextFile, 'utf8')
    expect(fileBody).toContain('第1条：')
    expect(fileBody).toContain('第12条：')

    const prompt = builtinAdapter.spawnCalls[0].prompt
    expect(prompt).toContain(`file="${contextFile}"`)
    expect(prompt).toContain('第12条：')
    expect(prompt).not.toContain('第1条：')
    expect(worker.workspace_id).toBe('default')
  })

  it('讨论 >12K 且显式项目 workspace：可读 workersDir 写 thread-context.md；无权限读 workersDir 时退化为有界内联截断', async () => {
    const projectDir = join(dataDir, 'project-repo')
    await fs.mkdir(projectDir, { recursive: true })
    const messages = Array.from({ length: 12 }, (_, idx) =>
      makeMsg(`m_${idx + 1}`, `2026-12-14T09:${String(idx).padStart(2, '0')}:00.000Z`, `M${idx + 1}:` + 'y'.repeat(1300)),
    )
    const { harness, builtinAdapter, workersDir } = await setupHarness({
      fetchThreadHistory: async () => messages,
    })

    // 1. 允许读 workersDir -> 写 <workersDir>/<workerId>/thread-context.md，不污染项目仓
    const wReadable = await harness.spawnWorker(spawnParams({
      workspace: projectDir,
      thread_id: 'omt_1',
      report_to: { channel_id: 'feishu-1', session_id: 'oc_group_1', thread_id: 'omt_1' },
    }))
    const expectedPath = join(workersDir, wReadable.worker_id, 'thread-context.md')
    await expect(fs.stat(expectedPath)).resolves.toBeDefined()
    expect(await fs.readdir(projectDir)).toEqual([])
    expect(builtinAdapter.spawnCalls[0].prompt).toContain(`file="${expectedPath}"`)

    // 2. 仅允许 projectDir、不允许读 workersDir -> 不写文件，退化为 <=12K 有界内联（保开头与最近）
    const projectOnlyPerms: ResolvedPermissions = {
      ...BUILTIN_WORKER_PERMISSIONS,
      tool_access: { ...BUILTIN_WORKER_PERMISSIONS.tool_access, file_io: true },
      storage: { workspace_path: projectDir, access: 'readwrite' },
    }
    const wUnreadable = await harness.spawnWorker(spawnParams({
      workspace: projectDir,
      thread_id: 'omt_1',
      report_to: { channel_id: 'feishu-1', session_id: 'oc_group_1', thread_id: 'omt_1' },
      principal_permissions: projectOnlyPerms,
    }))
    const unexpectedPath = join(workersDir, wUnreadable.worker_id, 'thread-context.md')
    await expect(fs.access(unexpectedPath)).rejects.toThrow()
    const inlinePrompt = builtinAdapter.spawnCalls[1].prompt
    expect(inlinePrompt).toContain('truncated="true"')
    expect(inlinePrompt).toContain('M1:')
    expect(inlinePrompt).toContain('M12:')
    const blockStart = inlinePrompt.indexOf('<thread_context')
    const blockEnd = inlinePrompt.indexOf('</thread_context>')
    const inner = inlinePrompt.slice(blockStart, blockEnd)
    expect(inner.length).toBeLessThanOrEqual(12_500)
  })

  it('spawn 阶段拉取话题失败时拒绝建台账与水位文件', async () => {
    const { harness, ledger, workersDir } = await setupHarness({
      fetchThreadHistory: async () => {
        throw new Error('channel timeout')
      },
    })

    await expect(harness.spawnWorker(spawnParams({
      thread_id: 'omt_1',
      report_to: { channel_id: 'feishu-1', session_id: 'oc_group_1', thread_id: 'omt_1' },
    }))).rejects.toThrow('channel timeout')

    expect(await ledger.listAllWorkers()).toHaveLength(0)
    await expect(fs.readdir(workersDir)).rejects.toThrow()
  })

  it('sendToWorker 增量 2s 回拨与同时间戳去重、无新消息提示，以及失败投递不推进水位', async () => {
    let phase: 'spawn' | 'inc1' | 'inc_empty' | 'fail_try' | 'retry_ok' = 'spawn'
    const fetchCalls: FetchThreadHistoryParams[] = []
    const fetchThreadHistory: FetchThreadHistoryFn = async (params) => {
      fetchCalls.push(params)
      if (phase === 'spawn') {
        return [
          makeMsg('m_1', '2026-12-14T10:00:00.000Z', '开头讨论'),
          makeMsg('m_2', '2026-12-14T10:01:00.000Z', '边界消息A'),
        ]
      }
      if (phase === 'inc1') {
        // 模拟 2s 回拨窗口返回旧边界 m_1/m_2 与同毫秒新消息 m_3 以及更新消息 m_4
        return [
          makeMsg('m_1', '2026-12-14T10:00:00.000Z', '开头讨论'),
          makeMsg('m_2', '2026-12-14T10:01:00.000Z', '边界消息A'),
          makeMsg('m_3', '2026-12-14T10:01:00.000Z', '同毫秒新跟帖B'),
          makeMsg('m_4', '2026-12-14T10:02:00.000Z', '最新追问C'),
        ]
      }
      if (phase === 'inc_empty') {
        return [makeMsg('m_4', '2026-12-14T10:02:00.000Z', '最新追问C')]
      }
      return [
        makeMsg('m_4', '2026-12-14T10:02:00.000Z', '最新追问C'),
        makeMsg('m_5', '2026-12-14T10:03:00.000Z', '新回复D'),
      ]
    }

    let shouldFailSend = false
    const { harness, builtinAdapter, workersDir } = await setupHarness({
      fetchThreadHistory,
      sendInputBehavior: async () => {
        if (shouldFailSend) throw new Error('transport busy')
      },
    })

    const worker = await harness.spawnWorker(spawnParams({
      thread_id: 'omt_1',
      report_to: { channel_id: 'feishu-1', session_id: 'oc_group_1', thread_id: 'omt_1' },
    }))

    // 1. 增量同步：after = 10:01:00 - 2s = 10:00:58.000Z
    phase = 'inc1'
    const res1 = await harness.sendToWorker(worker.worker_id, '结合新讨论继续', {
      managerKey: MANAGER_KEY,
      thread_id: 'omt_1',
    })
    expect(res1.status).toBe('delivered')
    expect(fetchCalls[1].after).toBe('2026-12-14T10:00:58.000Z')
    const delivered1 = builtinAdapter.sendInputCalls[0].text
    expect(delivered1).toContain('<thread_updates thread_id="omt_1" count="2">')
    expect(delivered1).toContain('同毫秒新跟帖B')
    expect(delivered1).toContain('最新追问C')
    expect(delivered1).not.toContain('开头讨论')
    expect(delivered1).not.toContain('边界消息A')

    const cursorStore = new WorkerThreadCursorStore(workersDir)
    expect((await cursorStore.read(worker.worker_id))?.last_message_id).toBe('m_4')

    // 2. 无新消息时标注提示
    phase = 'inc_empty'
    await harness.sendToWorker(worker.worker_id, '再确认一下', {
      managerKey: MANAGER_KEY,
      thread_id: 'omt_1',
    })
    expect(builtinAdapter.sendInputCalls[1].text).toContain('[thread_id=omt_1 自上次同步后无新增消息]')

    // 3. 投递失败时不推进水位，下次重试仍能拿到 m_5
    phase = 'fail_try'
    shouldFailSend = true
    const failedRes = await harness.sendToWorker(worker.worker_id, '尝试触发', {
      managerKey: MANAGER_KEY,
      thread_id: 'omt_1',
    })
    expect(failedRes.status).toBe('failed')
    expect((await cursorStore.read(worker.worker_id))?.last_message_id).toBe('m_4')

    phase = 'retry_ok'
    shouldFailSend = false
    const retryRes = await harness.sendToWorker(worker.worker_id, '重试触发', {
      managerKey: MANAGER_KEY,
      thread_id: 'omt_1',
    })
    expect(retryRes.status).toBe('delivered')
    expect(builtinAdapter.sendInputCalls.at(-1)?.text).toContain('新回复D')
    expect((await cursorStore.read(worker.worker_id))?.last_message_id).toBe('m_5')
  })

  it('同会话 revive 保持增量同步；跨化身 handoff（revive:false 终态自动切换）与本地文件丢失触发全量重装并更新水位', async () => {
    const history: ThreadHistoryMessage[] = [
      makeMsg('m_1', '2026-12-14T09:00:00.000Z', '初始话题需求'),
    ]
    const fetchCalls: FetchThreadHistoryParams[] = []
    const fetchThreadHistory: FetchThreadHistoryFn = async (params) => {
      fetchCalls.push(params)
      return [...history]
    }

    // 1. revive:true 同会话复活保持增量
    const reviveSetup = await setupHarness({ fetchThreadHistory, builtinCaps: { revive: true } })
    const wRevive = await reviveSetup.harness.spawnWorker(spawnParams({
      thread_id: 'omt_1',
      report_to: { channel_id: 'feishu-1', session_id: 'oc_group_1', thread_id: 'omt_1' },
    }))
    reviveSetup.builtinAdapter.emitExited({
      worker_id: wRevive.worker_id,
      seq: 1,
      impl: 'builtin',
      session_ref: 'sess-builtin-1',
    })
    await waitUntil(async () => (await reviveSetup.harness.findWorker(wRevive.worker_id))?.worker.task.status === 'halted')
    history.push(makeMsg('m_2', '2026-12-14T09:05:00.000Z', '复活期间新增的跟帖'))
    await reviveSetup.harness.sendToWorker(wRevive.worker_id, '复活继续', {
      managerKey: MANAGER_KEY,
      thread_id: 'omt_1',
    })
    expect(fetchCalls[1].after).toBeDefined()
    expect(reviveSetup.builtinAdapter.resumeCalls[0].wakeInput).toContain('<thread_updates thread_id="omt_1"')
    expect(reviveSetup.builtinAdapter.resumeCalls[0].wakeInput).not.toContain('初始话题需求')

    // 2. revive:false 触发自动 handoff 至 codex -> 全量 <thread_context>，且更新 cursor 为 codex 新化身
    fetchCalls.length = 0
    const handoffSetup = await setupHarness({
      fetchThreadHistory,
      builtinCaps: { revive: false },
      codexCaps: { revive: true },
    })
    const wHandoff = await handoffSetup.harness.spawnWorker(spawnParams({
      thread_id: 'omt_1',
      report_to: { channel_id: 'feishu-1', session_id: 'oc_group_1', thread_id: 'omt_1' },
    }))
    handoffSetup.builtinAdapter.emitExited({
      worker_id: wHandoff.worker_id,
      seq: 1,
      impl: 'builtin',
      session_ref: 'sess-builtin-1',
    })
    await waitUntil(async () => (await handoffSetup.harness.findWorker(wHandoff.worker_id))?.worker.task.status === 'halted')
    const handoffRes = await handoffSetup.harness.sendToWorker(wHandoff.worker_id, '交接给 codex 继续', {
      managerKey: MANAGER_KEY,
      thread_id: 'omt_1',
    })
    expect(handoffRes.status).toBe('delivered')
    expect(fetchCalls[1].after).toBeUndefined()
    expect(handoffSetup.codexAdapter.spawnCalls[0].prompt).toContain('<thread_context thread_id="omt_1">')
    expect(handoffSetup.codexAdapter.spawnCalls[0].prompt).toContain('初始话题需求')

    const cursorStore = new WorkerThreadCursorStore(handoffSetup.workersDir)
    const handoffCursor = await cursorStore.read(wHandoff.worker_id)
    expect(handoffCursor?.impl).toBe('codex')
    expect(handoffCursor?.session_ref).toBe('sess-codex-1')

    // 2b. 显式 switchWorkerImpl 切换化身 -> 下一次 sendToWorker 检测到 session_ref/incarnation_id 变化触发全量重装
    const switchSetup = await setupHarness({
      fetchThreadHistory,
      builtinCaps: { revive: true },
      codexCaps: { revive: true },
    })
    const wSwitch = await switchSetup.harness.spawnWorker(spawnParams({
      thread_id: 'omt_1',
      report_to: { channel_id: 'feishu-1', session_id: 'oc_group_1', thread_id: 'omt_1' },
    }))
    await switchSetup.harness.switchWorkerImpl(wSwitch.worker_id, 'codex', '改由 codex 接管')
    await switchSetup.harness.sendToWorker(wSwitch.worker_id, '新实现继续分析', {
      managerKey: MANAGER_KEY,
      thread_id: 'omt_1',
    })
    expect(switchSetup.codexAdapter.sendInputCalls[0].text).toContain('<thread_context thread_id="omt_1">')
    const switchCursor = await new WorkerThreadCursorStore(switchSetup.workersDir).read(wSwitch.worker_id)
    expect(switchCursor?.impl).toBe('codex')
    expect(switchCursor?.session_ref).toBe('sess-codex-1')

    // 3. 大上下文文件被外部删除后，同化身续办自动回退全量重建并恢复文件
    const largeMessages = Array.from({ length: 12 }, (_, idx) =>
      makeMsg(`ml_${idx + 1}`, `2026-12-14T11:${String(idx).padStart(2, '0')}:00.000Z`, `L${idx + 1}:` + 'z'.repeat(1200)),
    )
    const missingFileSetup = await setupHarness({
      fetchThreadHistory: async () => largeMessages,
    })
    const wFile = await missingFileSetup.harness.spawnWorker(spawnParams({
      thread_id: 'omt_1',
      report_to: { channel_id: 'feishu-1', session_id: 'oc_group_1', thread_id: 'omt_1' },
    }))
    const cursorBeforeDelete = await new WorkerThreadCursorStore(missingFileSetup.workersDir).read(wFile.worker_id)
    expect(cursorBeforeDelete?.context_file_path).toBeDefined()
    await fs.rm(cursorBeforeDelete!.context_file_path!, { force: true })

    await missingFileSetup.harness.sendToWorker(wFile.worker_id, '文件被删后续办', {
      managerKey: MANAGER_KEY,
      thread_id: 'omt_1',
    })
    const rebuiltText = missingFileSetup.builtinAdapter.sendInputCalls.at(-1)!.text
    expect(rebuiltText).toContain('<thread_context thread_id="omt_1"')
    await expect(fs.stat(cursorBeforeDelete!.context_file_path!)).resolves.toBeDefined()
  })

  it('严格校验 WORKER_THREAD_MISMATCH（0 vs T1 / T1 vs 0 / T1 vs T2）且内部通知（无 managerKey/thread_id）放行', async () => {
    const fetchThreadHistory = vi.fn<FetchThreadHistoryFn>(async () => [
      makeMsg('m_1', '2026-12-14T10:00:00.000Z', '话题内容'),
    ])
    const { harness, builtinAdapter } = await setupHarness({ fetchThreadHistory })

    const mainWorker = await harness.spawnWorker(spawnParams())
    const threadWorker = await harness.spawnWorker(spawnParams({
      thread_id: 'T1',
      report_to: { channel_id: 'feishu-1', session_id: 'oc_group_1', thread_id: 'T1' },
    }))
    const callsAfterSpawn = fetchThreadHistory.mock.calls.length
    expect(callsAfterSpawn).toBe(1)

    // 0 vs T1
    await expect(harness.sendToWorker(mainWorker.worker_id, 'hi', {
      managerKey: MANAGER_KEY,
      thread_id: 'T1',
    })).rejects.toMatchObject({ code: 'WORKER_THREAD_MISMATCH', name: 'WorkerThreadMismatchError' })

    // T1 vs 0 (省略 thread_id 视作主聊天 '0')
    await expect(harness.sendToWorker(threadWorker.worker_id, 'hi', {
      managerKey: MANAGER_KEY,
    })).rejects.toBeInstanceOf(WorkerThreadMismatchError)

    // T1 vs T2
    await expect(harness.sendToWorker(threadWorker.worker_id, 'hi', {
      managerKey: MANAGER_KEY,
      thread_id: 'T2',
    })).rejects.toMatchObject({ code: 'WORKER_THREAD_MISMATCH' })

    // 拒绝期间零额外 RPC / sendInput 副作用
    expect(fetchThreadHistory.mock.calls.length).toBe(callsAfterSpawn)
    expect(builtinAdapter.sendInputCalls).toHaveLength(0)

    // 0 vs 0 与 0 vs '0' 放行；T1 vs T1 放行
    await expect(harness.sendToWorker(mainWorker.worker_id, 'ok-main-1', { managerKey: MANAGER_KEY }))
      .resolves.toMatchObject({ status: 'delivered' })
    await expect(harness.sendToWorker(mainWorker.worker_id, 'ok-main-2', { managerKey: MANAGER_KEY, thread_id: '0' }))
      .resolves.toMatchObject({ status: 'delivered' })
    await expect(harness.sendToWorker(threadWorker.worker_id, 'ok-t1', { managerKey: MANAGER_KEY, thread_id: 'T1' }))
      .resolves.toMatchObject({ status: 'delivered' })

    // 系统内部通知（无 managerKey 且无 thread_id）绕过 thread_id 检查与历史拉取
    await expect(harness.sendToWorker(threadWorker.worker_id, '<permission-notification>updated</permission-notification>'))
      .resolves.toBeUndefined()
    expect(builtinAdapter.sendInputCalls.at(-1)?.text).toBe('<permission-notification>updated</permission-notification>')
  })
})
