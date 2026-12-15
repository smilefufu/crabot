import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import AdminModule from './index.js'
import type { SystemScheduleIntake } from './system-schedule-intake.js'
import type { Schedule } from './types.js'

function plan(id = 'scheduled'): Schedule {
  return {
    id, name: 'original', enabled: true, execution_count: 0, creator_friend_id: 'master',
    trigger: { type: 'once', execute_at: new Date(Date.now() - 500).toISOString() },
    task_template: { title: 'at {{datetime}}', input: { date: '{{date}}' }, priority: 'normal', tags: [] },
    target_session: { channel_id: 'admin-web', session_id: 'admin-chat', type: 'private' },
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  }
}

describe.skipIf(!process.getuid)('real Admin automatic schedule admission on a managed system', () => {
  let root: string
  let admin: any
  let rpc: ReturnType<typeof vi.fn>
  let control: ReturnType<typeof vi.fn>
  function launch() {
    vi.stubEnv('CRABOT_SYSTEM_EXECUTION_TURNS', '1')
    admin = new AdminModule({
      moduleId: 'admin-web', moduleType: 'admin', version: '0.1.0', protocolVersion: '0.1.0', port: 19802, subscriptions: [],
    }, { data_dir: root, web_port: 13802, password_env: 'TEST_ADMIN', jwt_secret_env: 'TEST_JWT', token_ttl: 3600 })
    admin.permissionTemplateManager.initSystemTemplates()
    admin.dataLoaded = true
    admin.cutoverActivated = true
    admin.agentPort = 19002
    admin.publishAdminEvent = vi.fn()
    control = vi.fn(async (_method, p) => p.action === 'finish'
      ? { state: 'finished', turn_id: p.turn_id }
      : { state: 'ready', turn_id: p.turn_id, valid_for_ms: 5000 })
    rpc = vi.fn(async () => ({ accepted: true }))
    admin.rpcClient.callModuleManagerSensitive = control
    admin.rpcClient.call = rpc
  }
  beforeEach(() => {
    root = mkdtempSync(join(realpathSync(tmpdir()), 'system-admin-intake-'))
    launch()
  })
  afterEach(async () => {
    admin.scheduleEngine.stop()
    await admin.stopSystemSchedules?.()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })
  async function due(s: Schedule) {
    admin.schedules.set(s.id, s)
    admin.startSchedules()
    await vi.waitFor(() => expect(admin.schedules.get(s.id).execution_count).toBe(1))
  }
  async function restart(previous: Schedule) {
    admin.scheduleEngine.stop()
    await admin.stopSystemSchedules()
    launch()
    admin.schedules.set(previous.id, previous)
    admin.startSchedules()
  }

  it.each(['accept', 'repair', 'replace'])('keeps overlapping interval ticks in order and bound to the live plan (%s)', async action => {
    admin.ensureAgentPort = async () => 0
    admin.startSchedules()
    const s: Schedule = { ...plan(), trigger: { type: 'interval', seconds: 1 } }
    if (action === 'repair') {
      const session = { id: 'room', channel_id: 'chat', type: 'group' as const, platform_session_id: 'original' }
      s.target_session = { channel_id: session.channel_id, session_id: session.id, type: session.type }
      admin.resolveChannelSession = async () => session
      admin.listChannelSessions = async () => [session]
      admin.resolvePrincipalPermissions = async () => ({ resolved: { cli_access: { schedule: 'write' } } })
    }
    admin.schedules.set(s.id, s)
    const due = [2, 1].map(offset => new Date(Date.now() - offset * 1000).toISOString())
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    const verify = admin.authorizeSystemSchedule.bind(admin)
    const checks = vi.spyOn(admin, 'authorizeSystemSchedule').mockImplementationOnce(async (...args) => {
      await pending
      return verify(...args)
    })
    const first = admin.admitSystemSchedule(s, due[0])
    await vi.waitFor(() => expect(checks).toHaveBeenCalledOnce())
    admin.scheduleEngine.stop()
    const next = admin.schedules.get(s.id)
    if (action === 'repair') expect(next.target_session.platform_session_id).toBe('original')
    const second = admin.admitSystemSchedule(next, due[1])
    const other = plan('independent')
    admin.schedules.set(other.id, other)
    await admin.admitSystemSchedule(other, (other.trigger as { execute_at: string }).execute_at)
    expect(admin.schedules.get(other.id).execution_count).toBe(1)
    if (action === 'replace') {
      await admin.handleUpdateSchedule({ schedule_id: s.id, enabled: false })
      await admin.handleUpdateSchedule({ schedule_id: s.id, enabled: true })
      admin.scheduleEngine.stop()
    }
    release()
    await Promise.all([first, second])
    const expected = action === 'replace' ? [] : due
    expect(admin.schedules.get(s.id).execution_count).toBe(expected.length)
    const waiting = () => admin.systemScheduleStore.waiting(Date.now())
      .filter((item: { schedule: Schedule }) => item.schedule.id === s.id)
    expect(waiting().map((item: { scheduled_for: string }) => item.scheduled_for)).toEqual(expected)
    expect(rpc).not.toHaveBeenCalled()
    await admin.stopSystemSchedules()
    launch()
    admin.ensureAgentPort = async () => 0
    await admin.loadData()
    admin.startSchedules()
    admin.scheduleEngine.stop()
    expect(admin.schedules.get(s.id).execution_count).toBe(expected.length)
    expect(waiting()).toHaveLength(expected.length)
    expect(rpc.mock.calls.map(([, method]) => method)).not.toContain('trigger_schedule')
    expect(control).not.toHaveBeenCalled()
  })

  it('bounds pending admission before a slow check and returns the position after refusal', async () => {
    admin.systemScheduleLimit = 1
    admin.ensureAgentPort = async () => 0
    admin.startSchedules()
    const s: Schedule = { ...plan(), trigger: { type: 'interval', seconds: 1 } }
    admin.schedules.set(s.id, s)
    const verify = vi.spyOn(admin, 'authorizeSystemSchedule').mockResolvedValueOnce(false)
    const [first, second, next] = [3, 2, 1].map(n => new Date(Date.now() - n * 1000).toISOString())
    await Promise.all([admin.admitSystemSchedule(s, first), admin.admitSystemSchedule(s, second)])
    expect(verify).toHaveBeenCalledOnce()
    expect(admin.systemScheduleStore.waiting(Date.now())).toEqual([])
    expect(admin.schedules.get(s.id).execution_count).toBe(0)
    await admin.admitSystemSchedule(s, next)
    expect(admin.systemScheduleStore.waiting(Date.now())).toMatchObject([{ scheduled_for: next }])
    expect(admin.schedules.get(s.id).execution_count).toBe(1)
    expect(control).not.toHaveBeenCalled()
  })

  it('requests a turn without any business fields and sends the frozen once instruction exactly once', async () => {
    const s = plan()
    await due(s)
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(1))
    const [method, request] = control.mock.calls[0]
    expect(method).toBe('system_execution_turn')
    expect(Object.keys(request).sort()).toEqual(['action', 'turn_id'])
    expect(request.action).toBe('request')
    const applied = admin.schedules.get(s.id)
    expect(applied).toMatchObject({ enabled: false, execution_count: 1 })
    const [port, operation, payload] = rpc.mock.calls[0]
    expect([port, operation]).toEqual([19002, 'trigger_schedule'])
    expect(payload).toMatchObject({ schedule_id: s.id, creator_friend_id: 'master', target_session: s.target_session,
      title: 'at ' + applied.last_triggered_at, input: { date: applied.last_triggered_at.slice(0, 10) } })
    expect(payload.trigger_id).not.toBe(request.turn_id)
    expect(admin.publishAdminEvent).toHaveBeenCalledWith('admin.schedule_triggered', {
      schedule_id: s.id, trigger_id: payload.trigger_id, trigger_type: 'once',
    })
    expect(control.mock.calls.at(-1)?.[1]).toEqual({ action: 'finish', turn_id: request.turn_id })
    await restart(s)
    await admin.systemScheduleDispatch.wake()
    expect(admin.schedules.get(s.id).execution_count).toBe(1)
    expect(rpc).not.toHaveBeenCalled()
    expect(control).not.toHaveBeenCalled()
  })

  it('recovers the only intake position after a confirmed plan is renamed without replaying it', async () => {
    admin.systemScheduleLimit = 1
    const original = plan()
    await due(original)
    await admin.systemScheduleDispatch.wake()
    expect(rpc).toHaveBeenCalledTimes(1)
    await admin.handleUpdateSchedule({ schedule_id: original.id, name: '更名' })
    const later = Date.now() + 2 * 86400000
    const when = new Date(later).toISOString()
    const next: Schedule = { ...plan('next'), trigger: { type: 'once', execute_at: when } }
    const admit = () => admin.systemScheduleStore.admit(next, when, later)
    expect(admit).toThrow(/已满/)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(later)
    try { await admin.saveData() } finally { clock.mockRestore() }
    expect(admit().phase).toBe('waiting')
    expect(admin.schedules.get(original.id)).toMatchObject({ name: '更名', execution_count: 1, enabled: false })
    expect(rpc).toHaveBeenCalledTimes(1)
  })

  it('explains an earlier server clock and dispatches the waiting original first on the next arrival', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    admin.startSchedules()
    const store: SystemScheduleIntake = admin.systemScheduleStore
    const begin = store.begin.bind(store)
    vi.spyOn(store, 'begin').mockImplementationOnce((id, current, _now, selected) =>
      begin(id, current, selected!.admitted_at - 76, selected))
    await due(plan('private-first'))
    await vi.waitFor(() => expect(control).toHaveBeenCalledTimes(2))
    expect(control.mock.calls.map(([, p]) => p.action)).toEqual(['request', 'finish'])
    const [original] = store.waiting(Date.now())
    expect(rpc).not.toHaveBeenCalled()
    const log = warn.mock.calls.flat().join(' ')
    expect(log).toMatch(/服务器时间早于.*受理时间.*核对.*重启.*admin-web/)
    expect(log).not.toContain(original.trigger_id)
    expect(log).not.toContain(original.schedule.id)
    expect(log).not.toContain(original.instruction.title)
    await due(plan('private-next'))
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(2))
    expect(rpc.mock.calls.map(([, , p]) => p.schedule_id)).toEqual(['private-first', 'private-next'])
    expect(rpc.mock.calls[0][2].trigger_id).toBe(original.trigger_id)
    expect(store.waiting(Date.now())).toEqual([])
    expect(new Set(control.mock.calls.map(([, p]) => p.turn_id)).size).toBe(3)
  })

  it('leaves a lost business response pending review without a retry, event or double count', async () => {
    const s = plan()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    rpc.mockRejectedValueOnce(new Error('receipt lost'))
    await due(s)
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(1))
    const log = warn.mock.calls.flat().join(' ')
    expect(log).toMatch(/send.*未确认 Agent 是否接收.*核对.*不会自动重发/)
    expect(log).not.toContain('receipt lost')
    expect(log).not.toContain('服务器时间')
    expect(admin.publishAdminEvent).not.toHaveBeenCalled()
    await restart(s)
    await admin.systemScheduleDispatch.wake()
    expect(admin.systemScheduleStore.restore(admin.schedules, Date.now()).attempted).toHaveLength(1)
    expect(rpc).not.toHaveBeenCalled()
    expect(control).not.toHaveBeenCalled()
  })

  it('resumes an unattempted original occurrence on restart when no agent was available', async () => {
    const s = plan()
    admin.ensureAgentPort = async () => 0
    await due(s)
    const [original] = admin.systemScheduleStore.waiting(Date.now())
    expect(rpc).not.toHaveBeenCalled()
    await restart(s)
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(1))
    expect(rpc.mock.calls[0][2].trigger_id).toBe(original.trigger_id)
  })

  it.each(['disable', 'delete'])('withdraws on %s even after once auto-disable', async kind => {
    const s = plan()
    control.mockImplementationOnce(async (_method, p) => ({ state: 'waiting', turn_id: p.turn_id, retry_after_ms: 30000 }))
    await due(s)
    await vi.waitFor(() => expect(control).toHaveBeenCalledTimes(1))
    if (kind === 'disable') await admin.handleUpdateSchedule({ schedule_id: s.id, enabled: false })
    else await admin.handleDeleteSchedule({ schedule_id: s.id })
    expect(rpc).not.toHaveBeenCalled()
    expect(admin.systemScheduleStore.waiting(Date.now())).toEqual([])
    await restart(s)
    await admin.systemScheduleDispatch.wake()
    expect(rpc).not.toHaveBeenCalled()
    expect(control).not.toHaveBeenCalled()
  })

  it('refuses an untrusted private creator before accepting, and verifies group write without a private identity', async () => {
    const s = plan()
    admin.startSchedules()
    const other = { ...s, creator_friend_id: 'unknown' }
    admin.schedules.set(s.id, other)
    await admin.admitSystemSchedule(other, (s.trigger as { execute_at: string }).execute_at)
    expect(control).not.toHaveBeenCalled()
    expect(admin.schedules.get(s.id)).toMatchObject({ enabled: false, execution_count: 0 })
    const g = { ...plan('group'), creator_friend_id: undefined, target_session: {
      channel_id: 'group-channel', session_id: 'thread', type: 'group' as const,
    }}
    admin.resolveChannelSession = async () => ({ id: 'thread', channel_id: 'group-channel', type: 'group' })
    admin.resolvePrincipalPermissions = vi.fn(async () => ({ resolved: { cli_access: { schedule: 'write' } } }))
    admin.schedules.set(g.id, g)
    await admin.admitSystemSchedule(g, (g.trigger as { execute_at: string }).execute_at)
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(1))
    expect(rpc.mock.calls[0][2]).not.toHaveProperty('creator_friend_id')
    expect(admin.resolvePrincipalPermissions).toHaveBeenCalledTimes(3)
    for (const [context] of admin.resolvePrincipalPermissions.mock.calls) {
      expect(context).toEqual({ channel_id: 'group-channel', session_id: 'thread', session_type: 'group' })
    }
  })

  it('rechecks authorization and cancels a revoked occurrence after waiting', async () => {
    const s = plan()
    let allowed = true
    admin.resolvePrincipalPermissions = async () => ({ resolved: { cli_access: { schedule: allowed ? 'write' : 'none' } } })
    control.mockImplementationOnce(async (_method, p) => {
      allowed = false
      return { state: 'ready', turn_id: p.turn_id, valid_for_ms: 5000 }
    })
    await due(s)
    await vi.waitFor(() => expect(control).toHaveBeenCalledTimes(2))
    expect(rpc).not.toHaveBeenCalled()
    expect(admin.systemScheduleStore.waiting(Date.now())).toEqual([])
  })

  it('never follows the legacy branch if the private store is unavailable', async () => {
    const s = plan()
    admin.startSchedules()
    await admin.stopSystemSchedules()
    chmodSync(join(root, 'system-intake'), 0o750)
    admin.schedules.set(s.id, s)
    admin.startSchedules()
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(rpc).not.toHaveBeenCalled()
    expect(control).not.toHaveBeenCalled()
    expect(admin.schedules.get(s.id).execution_count).toBe(0)
  })

  it('does not replace an unreadable schedule file during normal saves or dispatch partial plans', async () => {
    const file = join(root, 'schedules.json')
    writeFileSync(file, '[{"id":"cut-short"')
    await admin.loadData()
    admin.startSchedules()
    await admin.saveData()
    expect(readFileSync(file, 'utf8')).toBe('[{"id":"cut-short"')
    expect(admin.systemScheduleDispatch).toBeUndefined()
    await expect(admin.handleDeleteSchedule({ schedule_id: 'cut-short' })).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
    expect(control).not.toHaveBeenCalled()
  })

  it('keeps personal automatic schedules on their existing route without opening an intake file', async () => {
    vi.stubEnv('CRABOT_SYSTEM_EXECUTION_TURNS', undefined)
    const personal: any = new AdminModule(admin.config, admin.adminConfig)
    const s = plan()
    personal.handleScheduleTrigger = vi.fn(async () => {})
    personal.schedules.set(s.id, s)
    try {
      personal.startSchedules()
      await vi.waitFor(() => expect(personal.handleScheduleTrigger).toHaveBeenCalledWith(s))
      expect(existsSync(join(root, 'system-intake'))).toBe(false)
    } finally { personal.scheduleEngine.stop() }
  })

  it('never adopts an unrelated group returned for an unbound local session during startup or automatic intake', async () => {
    const s = { ...plan(), target_session: { channel_id: 'channel', session_id: 'original', type: 'group' as const } }
    admin.resolveChannelSession = async () => ({ id: 'other', type: 'group', channel_id: 'channel', platform_session_id: 'unrelated' })
    admin.resolvePrincipalPermissions = async () => ({ resolved: { cli_access: { schedule: 'write' } } })
    admin.schedules.set(s.id, s)
    await admin.runScheduleMigration()
    expect(admin.schedules.get(s.id).target_session).toEqual(s.target_session)
    admin.startSchedules()
    await admin.admitSystemSchedule(s, (s.trigger as { execute_at: string }).execute_at)
    expect(admin.schedules.get(s.id).target_session).toEqual(s.target_session)
    expect(admin.systemScheduleStore.waiting(Date.now())).toEqual([])
    expect(control).not.toHaveBeenCalled()
  })

  it('retains the original occurrence through a transient lookup failure and a different platform identity', async () => {
    const g = { ...plan(), target_session: {
      channel_id: 'channel', session_id: 'group', type: 'group' as const, platform_session_id: 'original',
    }}
    let identity = 'original'
    admin.listChannelSessions = async () => []
    admin.resolveChannelSession = async () => {
      if (!identity) throw new Error('channel is unavailable')
      return { id: 'group', channel_id: 'channel', type: 'group', platform_session_id: identity }
    }
    admin.resolvePrincipalPermissions = async () => ({ resolved: { cli_access: { schedule: 'write' } } })
    control.mockImplementationOnce(async (_method, p) => {
      identity = ''
      return { state: 'ready', turn_id: p.turn_id, valid_for_ms: 5000 }
    })
    await due(g)
    await admin.systemScheduleDispatch.wake()
    const [original] = admin.systemScheduleStore.waiting(Date.now())
    identity = 'different'
    await admin.systemScheduleDispatch.wake()
    expect(rpc).not.toHaveBeenCalled()
    expect(control).toHaveBeenCalledTimes(2)
    identity = 'original'
    await admin.systemScheduleDispatch.wake()
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc.mock.calls[0][2]).toMatchObject({ target_session: g.target_session, trigger_id: original.trigger_id })
  })

  it('keeps a late completion from a stopped service from settling someone else’s new dispatch', async () => {
    let respond!: () => void
    rpc.mockImplementationOnce(() => new Promise(resolve => { respond = () => resolve({ accepted: true }) }))
    const s = plan()
    await due(s)
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(1))
    const old = admin.systemScheduleDispatch.wake()
    await restart(s)
    respond()
    await old
    expect(admin.systemScheduleStore.restore(admin.schedules, Date.now()).attempted).toHaveLength(1)
    expect(rpc).not.toHaveBeenCalled()
    expect(admin.publishAdminEvent).not.toHaveBeenCalled()
  })
})
