import { describe, expect, it, vi } from 'vitest'
import { removeExecutionPriorBootObjects, type ExecutionPriorBootRemovalTarget } from './execution-prior-boot-removal.js'
import { readExecutionPriorBootObjectFacts } from './execution-prior-boot-objects.js'

type Input = Parameters<typeof removeExecutionPriorBootObjects>[0]
const domainId = '11111111-1111-4111-8111-111111111111', sandbox = '22222222-2222-4222-8222-222222222222'
const boot = '33333333-3333-4333-8333-333333333333', workId = 'c'.repeat(64), auxiliaryId = 'd'.repeat(64)

function fixture() {
  const scope = { instance_id: 'a'.repeat(64), uid: 62179, gid: 62179, source_boot_id: boot, core_id: 'b'.repeat(64) }
  const owner = { instance_id: scope.instance_id, runtime_id: 'original-runtime' }, planHash = 'e'.repeat(64)
  const backend = { boot_id: boot, core_id: scope.core_id, server_pid: 1729, server_start_ticks: '700' }
  const identity = { domain_id: domainId, owner, execution_id: 'git', commitment_id: 'original-C', plan_sha256: planHash }
  const role = (name: string) => ({ parent: 'original-' + name + '.slice', cgroup_path: '/crabot.slice/original-' + name + '.slice',
    memory_bytes: 1048576, pids: 24, nano_cpus: 250000000 })
  const limits = { domain: { ...role('domain'), memory_bytes: 2097152, pids: 48, nano_cpus: 500000000 }, work: role('work'), auxiliary: role('auxiliary') }
  const object = (id: string, auxiliary: boolean) => {
    const limit = limits[auxiliary ? 'auxiliary' : 'work']
    return { Id: id, Image: 'sha256:' + (auxiliary ? '2' : '1').repeat(64), Config: { User: auxiliary ? '' : '62179:62179',
      Env: ['SENSITIVE=private'], Labels: { 'crabot.domain_id': domainId, 'crabot.plan_sha256': planHash,
        'crabot.instance_id': scope.instance_id, 'crabot.runtime_id': owner.runtime_id, 'crabot.commitment_id': identity.commitment_id,
        [auxiliary ? 'opensandbox.io/egress-sidecar-for' : 'opensandbox.io/id']: sandbox } },
      State: { Running: false, Pid: 0, Paused: false, Restarting: false, Dead: false, Status: 'exited' },
      HostConfig: { Privileged: false, CgroupParent: limit.parent, Memory: limit.memory_bytes, MemorySwap: limit.memory_bytes,
        NanoCpus: limit.nano_cpus, PidsLimit: limit.pids, RestartPolicy: { Name: 'no', MaximumRetryCount: 0 } } }
  }
  const work = object(workId, false), auxiliary = object(auxiliaryId, true)
  const actual = new Map([[workId, work], [auxiliaryId, auxiliary]])
  const original: Input['original'] = { boot_inventory_sha256: 'f'.repeat(64), domains: [{ domain_id: domainId,
    plan_sha256: planHash, objects_sha256: '1'.repeat(64), creation: { version: 2, ...identity, backend, phase: 'dispatching' },
    receipt: { version: 1, ...identity, backend, state: 'created', sandbox_id: sandbox, reason_code: null },
    limits, objects: [readExecutionPriorBootObjectFacts(work, workId), readExecutionPriorBootObjectFacts(auxiliary, auxiliaryId)] }] }
  const initial: ExecutionPriorBootRemovalTarget[] = [workId, auxiliaryId].map(container_id => ({ domain_id: domainId, container_id, state: 'pending' }))
  let durable = structuredClone(initial), current = true
  const saved: ExecutionPriorBootRemovalTarget[][] = [], removed: string[] = []
  const platform = {
    containers: vi.fn(async (id: string) => [...actual.values()].filter(row => row.Config.Labels['crabot.domain_id'] === id).map(row => ({ Id: row.Id }))),
    sandboxContainers: vi.fn(async (id: string) => [...actual.values()].filter(row =>
      (row.Config.Labels['opensandbox.io/egress-sidecar-for'] ?? row.Config.Labels['opensandbox.io/id']) === id).map(row => ({ Id: row.Id }))),
    container: vi.fn(async (id: string) => actual.get(id) ?? null),
    removeStoppedContainer: vi.fn(async (id: string) => {
      expect(durable.find(row => row.container_id === id)?.state).toBe('dispatching')
      removed.push(id);actual.delete(id)
    }),
  }
  const persist = vi.fn((next: readonly ExecutionPriorBootRemovalTarget[]): true => {
    durable = JSON.parse(JSON.stringify(next));saved.push(structuredClone(durable));return true
  })
  const input: Input = { scope, original, targets: initial, platform, persist,
    assertCurrent: () => { if (!current) throw new Error('original-authority-expired') } }
  return { input, platform, actual, work, auxiliary, saved, removed, persist, initial,
    durable: () => structuredClone(durable), restore: (value: ExecutionPriorBootRemovalTarget[]) => { durable = structuredClone(value);input.targets = structuredClone(value) },
    resume: () => { input.targets = structuredClone(durable) }, expire: () => { current = false } }
}

describe('exact original removal under durable Root intent', () => {
  it('persists dispatch before each nonforce target and absence afterward, with no mutation of caller evidence', async () => {
    const f = fixture(), before = structuredClone(f.input.original)
    const result = await removeExecutionPriorBootObjects(f.input)
    expect(f.removed).toEqual([workId, auxiliaryId]);expect(result.map(row => row.state)).toEqual(['absent', 'absent'])
    expect(f.saved.map(rows => rows.map(row => row.state))).toEqual([
      ['dispatching', 'pending'], ['absent', 'pending'], ['absent', 'dispatching'], ['absent', 'absent'],
    ])
    expect(f.input.targets.map(row => row.state)).toEqual(['pending', 'pending']);expect(f.input.original).toEqual(before)
    f.resume();const saves = f.saved.length
    await expect(removeExecutionPriorBootObjects(f.input)).resolves.toEqual(result)
    expect(f.removed).toHaveLength(2);expect(f.saved).toHaveLength(saves)
  })

  it('rejects an original object missing before any saved dispatch without deleting the remaining role', async () => {
    const f = fixture();f.actual.delete(workId)
    await expect(removeExecutionPriorBootObjects(f.input)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.saved).toEqual([]);expect(f.removed).toEqual([])
    expect(f.durable().map(row => row.state)).toEqual(['pending', 'pending'])
  })

  it('does not accept a conflicting inspect 404 while the original target is pending', async () => {
    const f = fixture();f.platform.container.mockResolvedValueOnce(null)
    await expect(removeExecutionPriorBootObjects(f.input)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.saved).toEqual([]);expect(f.removed).toEqual([])
  })

  it('accepts a missing exact target only after its original saved dispatch and continues the remaining role', async () => {
    const f = fixture();f.restore(f.initial.map((row, index) => ({ ...row, state: index === 0 ? 'dispatching' : 'pending' })));f.actual.delete(workId)
    const result = await removeExecutionPriorBootObjects(f.input)
    expect(result.every(row => row.state === 'absent')).toBe(true);expect(f.removed).toEqual([auxiliaryId])
  })

  it('settles a lost remove reply by readback without dispatching the same request again', async () => {
    const f = fixture()
    f.platform.removeStoppedContainer.mockImplementationOnce(async id => {
      expect(f.durable()[0].state).toBe('dispatching');f.removed.push(id);f.actual.delete(id);throw new Error('private lost reply')
    })
    await expect(removeExecutionPriorBootObjects(f.input)).resolves.toEqual(expect.arrayContaining([expect.objectContaining({ state: 'absent' })]))
    expect(f.platform.removeStoppedContainer).toHaveBeenCalledTimes(2)
    expect(f.removed).toEqual([workId, auxiliaryId])
  })

  it('keeps the exact dispatch unknown when the target remains and performs no automatic retry', async () => {
    const f = fixture();f.platform.removeStoppedContainer.mockRejectedValueOnce(new Error('private conflict'))
    await expect(removeExecutionPriorBootObjects(f.input)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.platform.removeStoppedContainer).toHaveBeenCalledOnce();expect(f.durable()[0].state).toBe('dispatching')
    expect(f.actual.size).toBe(2)
    f.resume();await removeExecutionPriorBootObjects(f.input)
    expect(f.removed).toEqual([workId, auxiliaryId])
  })

  it.each(['unchanged', 'changed'] as const)('rechecks the %s remaining role after expiry at its durable dispatch', async state => {
    const f = fixture()
    const firstRequest = {
      ...f.input,
      assertCurrent() {
        f.input.assertCurrent()
        if (f.durable()[1].state === 'dispatching') throw new Error('original-authority-expired')
      },
    }
    await expect(removeExecutionPriorBootObjects(firstRequest)).rejects.toThrow('original-authority-expired')
    expect(f.removed).toEqual([workId])
    expect(f.durable().map(row => row.state)).toEqual(['absent', 'dispatching'])

    f.resume()
    f.platform.container.mockClear()
    if (state === 'changed') {
      f.auxiliary.HostConfig.Memory++
      await expect(removeExecutionPriorBootObjects(f.input)).rejects.toThrow('OUTCOME_UNKNOWN')
      expect(f.removed).toEqual([workId])
      expect(f.durable().map(row => row.state)).toEqual(['absent', 'dispatching'])
    } else {
      await removeExecutionPriorBootObjects(f.input)
      expect(f.removed).toEqual([workId, auxiliaryId])
      expect(f.durable().map(row => row.state)).toEqual(['absent', 'absent'])
    }
    expect(f.platform.container).toHaveBeenCalledWith(workId)
    expect(f.platform.container).toHaveBeenCalledWith(auxiliaryId)
  })

  it('continues the same intent after absence persistence fails without deleting that target again', async () => {
    const f = fixture(), save = f.persist.getMockImplementation()!
    f.persist.mockImplementationOnce(save).mockImplementationOnce(() => { throw new Error('controlled save failure') })
    await expect(removeExecutionPriorBootObjects(f.input)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.actual.has(workId)).toBe(false);expect(f.durable()[0].state).toBe('dispatching')
    f.resume();await removeExecutionPriorBootObjects(f.input)
    expect(f.removed).toEqual([workId, auxiliaryId])
  })

  it.each(['throw', 'false', 'async'] as const)('never dispatches before a valid synchronous durable checkpoint: %s', async fault => {
    const f = fixture()
    f.persist.mockImplementationOnce((() => {
      if (fault === 'throw') throw new Error('private save error')
      return fault === 'async' ? Promise.reject(new Error('private async failure')) : false
    }) as never)
    await expect(removeExecutionPriorBootObjects(f.input)).rejects.toThrow('OUTCOME_UNKNOWN')
    await Promise.resolve();expect(f.removed).toEqual([]);expect(f.durable()[0].state).toBe('pending')
  })

  it.each(['running', 'user', 'owner', 'runtime', 'plan', 'memory', 'restart'] as const)('refuses changed original inspect %s before a new removal', async issue => {
    const f = fixture()
    if (issue === 'running') f.work.State.Running = true
    if (issue === 'user') f.work.Config.User = '0:0'
    if (issue === 'owner') f.work.Config.Labels['crabot.instance_id'] = 'e'.repeat(64)
    if (issue === 'runtime') f.work.Config.Labels['crabot.runtime_id'] = 'other'
    if (issue === 'plan') f.work.Config.Labels['crabot.plan_sha256'] = 'f'.repeat(64)
    if (issue === 'memory') f.work.HostConfig.Memory++
    if (issue === 'restart') f.work.HostConfig.RestartPolicy.Name = 'always'
    await expect(removeExecutionPriorBootObjects(f.input)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.removed).toEqual([]);expect(f.saved).toEqual([])
  })

  it.each(['scope', 'boot', 'core', 'receipt', 'missing_role', 'duplicate_id', 'extra_target'] as const)('refuses unbound original evidence: %s', async issue => {
    const f = fixture(), original = f.input.original.domains[0]
    if (issue === 'scope') f.input.scope.instance_id = 'e'.repeat(64)
    if (issue === 'boot') f.input.scope.source_boot_id = domainId
    if (issue === 'core') f.input.scope.core_id = 'e'.repeat(64)
    if (issue === 'receipt') original.receipt.sandbox_id = domainId
    if (issue === 'missing_role') original.objects.pop()
    if (issue === 'duplicate_id') original.objects[1].id = workId
    if (issue === 'extra_target') f.input.targets = [...f.initial, { domain_id: domainId, container_id: 'f'.repeat(64), state: 'pending' }]
    await expect(removeExecutionPriorBootObjects(f.input)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.platform.removeStoppedContainer).not.toHaveBeenCalled();expect(f.saved).toEqual([])
  })

  it('rejects extra same-domain objects before removal while preserving unrelated sibling containers', async () => {
    const extra = fixture();extra.actual.set('e'.repeat(64), { ...structuredClone(extra.work), Id: 'e'.repeat(64) })
    await expect(removeExecutionPriorBootObjects(extra.input)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(extra.removed).toEqual([])
    const sibling = fixture(), other = structuredClone(sibling.work)
    other.Id = 'e'.repeat(64);other.Config.Labels['crabot.domain_id'] = sandbox;other.Config.Labels['opensandbox.io/id'] = domainId
    sibling.actual.set(other.Id, other)
    await removeExecutionPriorBootObjects(sibling.input)
    expect(sibling.actual.get(other.Id)).toEqual(other);expect(sibling.removed).toEqual([workId, auxiliaryId])
  })

  it.each(['inspect', 'checkpoint', 'remove'] as const)('stops subsequent effects when original authority expires after %s', async stage => {
    const f = fixture()
    if (stage === 'inspect') f.platform.container.mockImplementationOnce(async () => { f.expire();return f.work })
    if (stage === 'checkpoint') f.persist.mockImplementationOnce(() => { f.expire();return true })
    if (stage === 'remove') f.platform.removeStoppedContainer.mockImplementationOnce(async id => { f.actual.delete(id);f.expire() })
    await expect(removeExecutionPriorBootObjects(f.input)).rejects.toThrow('original-authority-expired')
    expect(f.platform.removeStoppedContainer).toHaveBeenCalledTimes(stage === 'remove' ? 1 : 0)
    if (stage === 'remove') expect(f.platform.container).toHaveBeenCalledTimes(1)
  })
})
