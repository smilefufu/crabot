import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { UserExternalWorkerPresenceOwner, initializeUserExternalWorkerPresence } from './user-external-worker-presence.js'

const directories: string[] = []
afterEach(() => { vi.restoreAllMocks();for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true }) })
const binding = { installation_id: '11111111-1111-4111-8111-111111111111', owner: '502' }
const identity = (impl: 'codex' | 'claude-code' = 'codex') => ({ worker_id: 'worker-' + randomUUID(), incarnation_id: randomUUID(), impl })
async function fixture(initialize = true) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-external-presence-')))
  directories.push(directory);fs.chmodSync(directory, 0o700)
  const host = { assertOwner: vi.fn(), assertInitialInventoryEmpty: vi.fn(async () => {}), confirmStopped: vi.fn(async () => true) }
  const open = () => new UserExternalWorkerPresenceOwner(directory, binding, host)
  return { directory, host, open, file: path.join(directory, 'user-external-workers.json'),
    owner: initialize ? await initializeUserExternalWorkerPresence(directory, binding, host) : undefined }
}

describe.skipIf(process.platform === 'win32')('user external Worker presence under a qualified private writer', () => {
  it('counts three mixed entities, including prepared and idle-live dispatches, across reconstruction', async () => {
    const f = await fixture(), owner = f.owner!
    const first = owner.reserve(identity()), second = owner.reserve(identity('claude-code'))
    owner.markDispatching(first, () => {});owner.markDispatching(second, () => {})
    owner.reserve(identity())
    expect(() => owner.reserve(identity())).toThrowError(expect.objectContaining({ code: 'CAPACITY_WAIT' }))
    const reopened = f.open();expect(reopened.list()).toHaveLength(3)
    expect(() => reopened.reserve(identity())).toThrowError(expect.objectContaining({ code: 'CAPACITY_WAIT' }))
    expect(f.host.confirmStopped).not.toHaveBeenCalled()
    expect(f.host.assertInitialInventoryEmpty).toHaveBeenCalledOnce()
  })

  it('does not infer an empty inventory from a missing record', async () => {
    const f = await fixture(false)
    expect(f.open).toThrowError(expect.objectContaining({ code: 'NOT_READY' }))
    expect(fs.existsSync(f.file)).toBe(false);expect(f.host.assertInitialInventoryEmpty).not.toHaveBeenCalled()
  })

  it('requires a trusted empty original inventory for initial registration', async () => {
    const f = await fixture(false);f.host.assertInitialInventoryEmpty.mockRejectedValue(Error('old independent executor still unknown'))
    await expect(initializeUserExternalWorkerPresence(f.directory, binding, f.host)).rejects.toMatchObject({ code: 'NOT_READY' })
    expect(fs.existsSync(f.file)).toBe(false)
  })

  it('cannot initialize over an existing record', async () => {
    const f = await fixture();f.owner!.reserve(identity())
    await expect(initializeUserExternalWorkerPresence(f.directory, binding, f.host)).rejects.toMatchObject({ code: 'NOT_READY' })
    expect(f.open().list()).toHaveLength(1);expect(f.host.assertInitialInventoryEmpty).toHaveBeenCalledOnce()
  })

  it('a delayed first-inventory check cannot erase concurrent admissions or recycle an unverified exit', async () => {
    const f = await fixture(false)
    let finishInventory!: () => void
    f.host.assertInitialInventoryEmpty.mockImplementationOnce(() => new Promise(resolve => { finishInventory = resolve }))
    const late = initializeUserExternalWorkerPresence(f.directory, binding, f.host)
    const owner = await initializeUserExternalWorkerPresence(f.directory, binding, f.host)

    const requests = Array.from({ length: 8 }, (_, i) => Promise.resolve().then(() => owner.reserve(identity(i % 2 ? 'codex' : 'claude-code'))))
    const results = await Promise.allSettled(requests)
    const admitted = results.flatMap(result => result.status === 'fulfilled' ? [result.value] : [])
    expect(admitted).toHaveLength(3)
    expect(results.filter(result => result.status === 'rejected').map(result => result.reason.code)).toEqual(Array(5).fill('CAPACITY_WAIT'))
    for (const original of admitted) owner.markDispatching(original, () => {})

    finishInventory()
    await expect(late).rejects.toMatchObject({ code: 'NOT_READY' })
    const current = f.open()
    expect(current.list().map(item => item.presence_id)).toEqual(admitted.map(item => item.presence_id))
    f.host.confirmStopped.mockResolvedValueOnce(false)
    await expect(current.settleExited(admitted[0].presence_id, new AbortController().signal)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    expect(() => current.reserve(identity())).toThrowError(expect.objectContaining({ code: 'CAPACITY_WAIT' }))
  })

  it('rejects duplicate business incarnation before dispatch and preserves the first reservation', async () => {
    const f = await fixture(), input = identity(), first = f.owner!.reserve(input)
    input.impl = 'claude-code'
    expect(() => f.owner!.reserve(input)).toThrowError(expect.objectContaining({ code: 'FORBIDDEN' }))
    expect(f.owner!.list()).toEqual([first])
  })

  it('only returns an unsubmitted prepared reservation without an exit proof', async () => {
    const f = await fixture(), first = f.owner!.reserve(identity())
    f.owner!.cancelPrepared(first.presence_id);expect(f.open().list()).toEqual([])
    expect(f.host.confirmStopped).not.toHaveBeenCalled()
    expect(() => f.owner!.cancelPrepared(first.presence_id)).toThrowError(expect.objectContaining({ code: 'FORBIDDEN' }))
  })

  it('persists dispatching before allowing a launch and never treats another mark as a retry', async () => {
    const f = await fixture(), first = f.owner!.reserve(identity())
    f.owner!.markDispatching(first, () => {})
    expect(f.open().list()[0].phase).toBe('dispatching')
    expect(() => f.owner!.cancelPrepared(first.presence_id)).toThrowError(expect.objectContaining({ code: 'FORBIDDEN' }))
    expect(() => f.owner!.markDispatching(first, () => {})).toThrowError(expect.objectContaining({ code: 'FORBIDDEN' }))
  })

  it('cannot withdraw another incarnation or a dispatch recovered by the next writer', async () => {
    const f = await fixture(), owner = f.owner!, slot = owner.reserve(identity())
    const reject = vi.fn(() => { throw Error('authority expired') })
    const wrong = { ...slot, incarnation_id: randomUUID() }
    expect(() => owner.markDispatching(wrong, reject)).toThrowError(expect.objectContaining({ code: 'FORBIDDEN' }))
    expect(owner.list()).toEqual([slot])
    expect(owner.markDispatching(slot, () => {})).toBe(true)
    const reopened = f.open()
    expect(() => reopened.markDispatching(slot, reject)).toThrowError(expect.objectContaining({ code: 'FORBIDDEN' }))
    expect(reject).not.toHaveBeenCalled()
    expect(reopened.list()).toEqual([{ ...slot, phase: 'dispatching' }])
  })

  it('retains the mark if the same bytes moved to a different file during the final check', async () => {
    const f = await fixture(), owner = f.owner!, slot = owner.reserve(identity())
    const replace = () => {
      fs.copyFileSync(f.file, f.file + '.other')
      fs.renameSync(f.file + '.other', f.file)
      throw Error('authority expired')
    }
    expect(() => owner.markDispatching(slot, replace)).toThrowError(expect.objectContaining({ code: 'OUTCOME_UNKNOWN' }))
    expect(() => owner.reserve(identity())).toThrowError(expect.objectContaining({ code: 'NOT_READY' }))
    expect(f.open().list()).toEqual([{ ...slot, phase: 'dispatching' }])
    expect(f.host.confirmStopped).not.toHaveBeenCalled()
  })

  it.each(['false', 'exception', 'cancel-before', 'cancel-during'] as const)('retains an unresolved original presence: %s', async kind => {
    const f = await fixture(), first = f.owner!.reserve(identity()), controller = new AbortController()
    f.owner!.markDispatching(first, () => {})
    if (kind === 'false') f.host.confirmStopped.mockResolvedValue(false)
    if (kind === 'exception') f.host.confirmStopped.mockRejectedValue(Error('private raw provider /secret/path'))
    if (kind === 'cancel-before') controller.abort()
    if (kind === 'cancel-during') f.host.confirmStopped.mockImplementation(async () => { controller.abort();return true })
    await expect(f.owner!.settleExited(first.presence_id, controller.signal)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    expect(f.open().list()).toHaveLength(1)
    if (kind === 'cancel-before') expect(f.host.confirmStopped).not.toHaveBeenCalled()
  })

  it('holds the mutation boundary until the trusted original exit-and-resource check settles', async () => {
    const f = await fixture(), first = f.owner!.reserve(identity());f.owner!.markDispatching(first, () => {})
    let finish!: (verified: boolean) => void, entered!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    f.host.confirmStopped.mockImplementation(() => { entered();return new Promise(resolve => { finish = resolve }) })
    const settled = f.owner!.settleExited(first.presence_id, new AbortController().signal);await started
    expect(() => f.owner!.reserve(identity())).toThrowError(expect.objectContaining({ code: 'NOT_READY' }))
    expect(() => f.owner!.cancelPrepared(first.presence_id)).toThrowError(expect.objectContaining({ code: 'NOT_READY' }))
    await expect(f.owner!.settleExited(first.presence_id, new AbortController().signal)).rejects.toMatchObject({ code: 'NOT_READY' })
    finish(true);await settled
    expect(f.owner!.list()).toEqual([])
  })

  it('reuses a settled slot without allowing the old ID to affect its replacement', async () => {
    const f = await fixture(), first = f.owner!.reserve(identity());f.owner!.markDispatching(first, () => {})
    await f.owner!.settleExited(first.presence_id, new AbortController().signal)
    const replacement = f.owner!.reserve(identity('claude-code'))
    await expect(f.owner!.settleExited(first.presence_id, new AbortController().signal)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(f.owner!.list()).toEqual([replacement]);expect(f.host.confirmStopped).toHaveBeenCalledOnce()
  })

  it('checks the original writer again after exit proof without deleting its reservation', async () => {
    const f = await fixture(), first = f.owner!.reserve(identity());f.owner!.markDispatching(first, () => {})
    f.host.confirmStopped.mockImplementation(async () => { f.host.assertOwner.mockImplementation(() => { throw Error('writer generation changed') });return true })
    await expect(f.owner!.settleExited(first.presence_id, new AbortController().signal)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    f.host.assertOwner.mockReset();expect(f.open().list()).toHaveLength(1)
  })

  it('does not reuse current in-memory state after a reserve write fails before publication', async () => {
    const f = await fixture();f.owner!.reserve(identity())
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw Error('disk write failed') })
    expect(() => f.owner!.reserve(identity())).toThrowError(expect.objectContaining({ code: 'OUTCOME_UNKNOWN' }))
    expect(() => f.owner!.reserve(identity())).toThrowError(expect.objectContaining({ code: 'NOT_READY' }))
    expect(f.open().list()).toHaveLength(1)
  })

  it('preserves a published but unconfirmed reservation for the next original writer', async () => {
    const f = await fixture();f.owner!.reserve(identity());f.owner!.reserve(identity('claude-code'))
    const rename = fs.renameSync
    vi.spyOn(fs, 'renameSync').mockImplementationOnce((source, destination) => { rename(source, destination);throw Error('published before confirmation') })
    expect(() => f.owner!.reserve(identity())).toThrowError(expect.objectContaining({ code: 'OUTCOME_UNKNOWN' }))
    const next = f.open();expect(next.list()).toHaveLength(3)
    expect(() => next.reserve(identity())).toThrowError(expect.objectContaining({ code: 'CAPACITY_WAIT' }))
    expect(fs.readdirSync(f.directory)).toEqual(['user-external-workers.json'])
  })

  it.each(['binding', 'unknown-phase', 'duplicate', 'over-capacity'] as const)('rejects malformed stored %s instead of rebuilding zero', async kind => {
    const f = await fixture(), first = f.owner!.reserve(identity()), record = JSON.parse(fs.readFileSync(f.file, 'utf8'))
    if (kind === 'binding') record.binding.installation_id = randomUUID()
    if (kind === 'unknown-phase') record.presences[0].phase = 'closed'
    if (kind === 'duplicate') record.presences.push(first)
    if (kind === 'over-capacity') record.presences = Array.from({ length: 4 }, () => ({ ...identity(), presence_id: randomUUID(), phase: 'prepared' }))
    fs.writeFileSync(f.file, JSON.stringify(record))
    expect(f.open).toThrowError(expect.objectContaining({ code: 'NOT_READY' }))
  })

  it.each(['invalid-json', 'symlink', 'removed-after-open'] as const)('redacts a failed private record instead of returning its path: %s', async kind => {
    const f = await fixture();f.owner!.reserve(identity())
    if (kind === 'invalid-json') fs.writeFileSync(f.file, '{ "private":')
    else if (kind === 'symlink') { fs.renameSync(f.file, f.file + '.original');fs.symlinkSync(f.file + '.original', f.file) }
    else fs.unlinkSync(f.file)
    const action = kind === 'removed-after-open' ? () => f.owner!.reserve(identity()) : f.open
    expect(action).toThrowError(expect.objectContaining({ code: 'NOT_READY' }))
    try { action() } catch (error) { expect((error as Error).message).not.toContain(f.directory) }
  })

  it('does not let caller snapshots change the durable original identity', async () => {
    const f = await fixture(), input = identity(), original = f.owner!.reserve(input)
    input.worker_id = 'another-worker'
    const list = f.owner!.list();list[0].phase = 'dispatching';list[0].worker_id = 'changed-view'
    expect(f.open().list()).toEqual([original])
    expect(Object.isFrozen(original)).toBe(true)
  })
})
