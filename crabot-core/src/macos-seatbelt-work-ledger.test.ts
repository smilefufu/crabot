import childProcess, { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { WorkspaceCatalog } from 'crabot-shared/dist/workspace-catalog.js'
import { DurableExecutionResourceLedger } from './durable-execution-resource-ledger.js'
import { createMacSeatbeltShellBackend } from './macos-seatbelt-channel.js'
import { MacSeatbeltWorkLedger, macOriginalNative } from './macos-seatbelt-work-ledger.js'

vi.mock('node:child_process', async original => ({ ...await original<typeof import('node:child_process')>(), spawn: vi.fn() }))
const darwin = it.skipIf(process.platform !== 'darwin' || !process.getuid?.())
const folders: string[] = []
const held: MacSeatbeltWorkLedger[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const owner of held.splice(0)) owner.close()
  for (const dir of folders.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})
function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync('/private/tmp/crabot-mac-work-epoch-')); folders.push(root)
  const dataDir = path.join(root, 'data'), installRoot = path.join(root, 'installed'), directory = path.join(dataDir, 'private')
  for (const dir of [installRoot, dataDir, directory]) fs.mkdirSync(dir, { mode: 0o700 })
  fs.writeFileSync(path.join(directory, 'writer'), '', { mode: 0o600 })
  DurableExecutionResourceLedger.initialize(directory)
  const instance = createHash('sha256').update(String(process.getuid!()) + '\0' + dataDir).digest('hex')
  const limit = { memory_bytes: 2048, pids: 8 }
  let current = true
  const open = (runtimeId: string, fresh = false) => {
    const owner = new MacSeatbeltWorkLedger({ installRoot, dataDir, runtimeId, assertCurrent() { if (!current) throw Error('superseded') } },
      directory, limit, new Map([[instance, limit]]), 65536, fresh)
    held.push(owner)
    return owner
  }
  const runtime = randomUUID(), initial = open(runtime, true)
  const prepare = (executionId: string = randomUUID()) => {
    const result = initial.reserve(executionId, { memory_bytes: 1024, pids: 2 })
    if (result.status !== 'reserved') throw Error('missing original capacity')
    initial.commit(result.commitment)
    const bound = initial.createReceipt(result.commitment.commitment_id)
    fs.closeSync(bound.receipt.fd)
    return bound.original
  }
  const charges = () => new DurableExecutionResourceLedger(directory, limit, new Map([[instance, limit]]), 65536).snapshot().commitments
  return { directory, installRoot, initial, open, prepare, charges, revoke() { current = false } }
}

function interruptHeader(f: ReturnType<typeof fixture>, interrupt: (file: string, fd: number, header: string) => void) {
  const reservation = f.initial.reserve(randomUUID(), { memory_bytes: 1024, pids: 2 })
  if (reservation.status !== 'reserved') throw Error('missing capacity')
  const { commitment_id } = f.initial.commit(reservation.commitment)
  const rows = JSON.parse(fs.readFileSync(path.join(f.directory, 'native-work-bindings.json'), 'utf8'))
  const file = path.join(f.directory, rows.at(-1).domain_id + '.receipt')
  let headerFd: number | undefined, closed = false
  const close = fs.closeSync
  const closing = vi.spyOn(fs, 'closeSync').mockImplementation(fd => {
    close(fd)
    // Another worker can reuse the descriptor immediately after close.
    if (fd === headerFd) closed = true
  })
  const write = fs.writeFileSync
  const interrupted = vi.spyOn(fs, 'writeFileSync').mockImplementation((target, bytes, ...args) => {
    if (typeof target === 'number' && typeof bytes === 'string' && /^[a-f0-9]{64}\n$/.test(bytes)) {
      headerFd = target
      interrupt(file, target, bytes)
      throw Error('receipt ENOSPC')
    }
    write(target, bytes, ...args)
  })
  try { expect(() => f.initial.createReceipt(commitment_id)).toThrow('receipt ENOSPC') }
  finally { interrupted.mockRestore(); closing.mockRestore() }
  expect(closed).toBe(true)
  return { file, commitment_id }
}

darwin('returns only the original interrupted header charge and immediately reuses the same capacity', () => {
  const f = fixture(), sibling = f.prepare()
  for (const length of [0, 19, 65]) {
    const { file, commitment_id } = interruptHeader(f, (_, fd, header) => fs.writeSync(fd, header.slice(0, length)))
    expect(fs.existsSync(file)).toBe(false)
    expect(f.initial.channelEnded(commitment_id)).toBe(false)
    expect(f.initial.recover()).toEqual({ returned: 0, held: 0 })
    expect(f.charges().map(row => row.commitment_id)).toEqual([sibling.commitment_id])
  }
  const next = f.prepare()
  f.initial.close()
  expect(f.open(randomUUID()).recover()).toEqual({ returned: 0, held: 2 })
  expect(f.charges().map(row => row.commitment_id)).toEqual([sibling.commitment_id, next.commitment_id])
})

darwin('retains a changed header, replacement, lost writer or failed settlement across restarts', () => {
  for (const failure of ['content', 'mode', 'replacement', 'writer', 'native-work-bindings.json', 'resource-commitments.json']) {
    const f = fixture(), rename = fs.renameSync
    const { file, commitment_id } = interruptHeader(f, (name, fd) => {
      if (failure === 'content') fs.writeSync(fd, 'wrong')
      if (failure === 'mode') fs.chmodSync(name, 0o640)
      if (failure === 'replacement') {
        fs.renameSync(name, name + '.original')
        fs.writeFileSync(name, '', { mode: 0o600 })
      }
      if (failure === 'writer') f.initial.close()
      if (failure.endsWith('.json')) vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (to === path.join(f.directory, failure)) throw Error('settlement ENOSPC')
        rename(from, to)
      })
    })
    vi.restoreAllMocks()
    f.initial.close()
    const original = fs.lstatSync(file, { bigint: true })
    for (let i = 0; i < 2; i++) {
      const successor = f.open(randomUUID())
      expect(successor.recover(), failure).toEqual({ returned: 0, held: 1 })
      expect(f.charges().map(row => row.commitment_id)).toEqual([commitment_id])
      expect(fs.lstatSync(file, { bigint: true }).ino).toBe(original.ino)
      successor.close()
    }
  }
})

darwin('refunds the original work before launcher entry, never on a synchronous spawn failure', async () => {
  const f = fixture(), sibling = f.prepare(), data = path.dirname(f.directory)
  const catalog = new WorkspaceCatalog({ dataRoot: data, storageRoot: path.join(path.dirname(data), 'work'),
    files: require('../../scripts/lib/process-identity.cjs') })
  await catalog.initialize()
  const worker_id = 'w-' + randomUUID(), dir = path.join((await catalog.get('default')).root, 'tasks', worker_id)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const st = fs.lstatSync(dir, { bigint: true })
  const task_workspace = { layout: 'default_task' as const, worker_id, device: String(st.dev), inode: String(st.ino) }
  const coreRoot = path.resolve(__dirname, '../..'), python = path.join(coreRoot, 'package.json')
  const programs = { coreRoot, python, assertCurrent: vi.fn() }
  const backend = createMacSeatbeltShellBackend({ selected: { assertCurrent() {} }, programs,
    budget: { work: { memory_bytes: 1024, pids: 2, nano_cpus: 100 },
      shell: { cpu_seconds: 1, file_bytes: 1024, file_descriptors: 16, timeout_ms: 1000 } } },
    f.initial, f.directory, () => f.initial.recover())
  vi.mocked(spawn).mockImplementation(() => { throw Error('launcher refused') })
  const offered = vi.spyOn(f.initial, 'recordSourceOffer')
  const open = (signal = new AbortController().signal) => {
    const attempt_id = randomUUID()
    return backend.open({ operation: 'prepare', attempt_id, stdin_bytes: 1, source_sha256: 'c'.repeat(64), task_workspace },
      'builtin-shell-' + attempt_id, () => {}, () => {}, signal)
  }
  programs.assertCurrent.mockImplementationOnce(() => {
    fs.renameSync(dir, dir + '.original'); fs.mkdirSync(dir, { mode: 0o700 })
  })
  await expect(open()).rejects.toThrow('MAC_SEATBELT_ORIGINAL_UNVERIFIED')
  fs.rmdirSync(dir); fs.renameSync(dir + '.original', dir)
  expect(f.charges().map(row => row.commitment_id)).toEqual([sibling.commitment_id])
  const realpath = fs.realpathSync
  vi.spyOn(fs, 'realpathSync').mockImplementation(file => file === process.execPath ? python : realpath(file))
  const stop = new AbortController()
  programs.assertCurrent.mockImplementationOnce(() => {}).mockImplementationOnce(() => stop.abort())
  await expect(open(stop.signal)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
  expect(f.charges().map(row => row.commitment_id)).toEqual([sibling.commitment_id])
  expect(fs.readdirSync(f.directory).filter(n => n.endsWith('.receipt'))).toEqual([sibling.domain_id + '.receipt'])
  expect(spawn).not.toHaveBeenCalled()
  await expect(open()).rejects.toThrow('launcher refused')
  expect(spawn).toHaveBeenCalledOnce()
  expect(offered).not.toHaveBeenCalled()
  expect(f.initial.recover()).toEqual({ returned: 0, held: 1 })
  f.initial.close()
  expect(f.open(randomUUID()).recover()).toEqual({ returned: 0, held: 2 })
  expect(f.charges()).toHaveLength(2)
})

darwin('independently resolves the bound Worker from the original catalog on every use', async () => {
  const f = fixture(), data = path.dirname(f.directory), root = path.dirname(data)
  const storage = path.join(root, 'my-work'), worker_id = 'w-' + randomUUID()
  const modern = path.join(storage, 'default', 'tasks', worker_id), legacy = path.join(storage, worker_id)
  const files = require('../../scripts/lib/process-identity.cjs')
  const catalog = new WorkspaceCatalog({ dataRoot: data, storageRoot: storage, files })
  const binding = (directory: string, layout: 'default_task' | 'legacy_task') => {
    const st = fs.lstatSync(directory, { bigint: true })
    return { layout, worker_id, device: String(st.dev), inode: String(st.ino) }
  }
  await expect(f.initial.requireWorkspace(binding(data, 'default_task'))).rejects.toThrow()
  expect(fs.existsSync(path.join(data, 'workspace-control'))).toBe(false)
  await catalog.initialize()
  fs.mkdirSync(modern, { recursive: true, mode: 0o700 }); fs.mkdirSync(legacy, { mode: 0o700 })
  const original = binding(modern, 'default_task'), old = binding(legacy, 'legacy_task')
  expect(await f.initial.requireWorkspace(original)).toBe(modern)
  expect(await f.initial.requireWorkspace(old)).toBe(legacy)
  await expect(f.initial.requireWorkspace({ ...old, layout: 'default_task' })).rejects.toThrow()
  await expect(f.initial.requireWorkspace(binding(f.directory, 'default_task'))).rejects.toThrow()
  fs.renameSync(modern, modern + '.before'); fs.mkdirSync(modern, { mode: 0o700 })
  await expect(f.initial.requireWorkspace(original)).rejects.toThrow()
  fs.rmdirSync(modern); fs.symlinkSync(modern + '.before', modern)
  await expect(f.initial.requireWorkspace(original)).rejects.toThrow()
  fs.unlinkSync(modern); fs.renameSync(modern + '.before', modern)
  fs.chmodSync(modern, 0o770)
  await expect(f.initial.requireWorkspace(original)).rejects.toThrow()
  fs.chmodSync(modern, 0o700)
  expect(await f.initial.requireWorkspace(original)).toBe(modern)
  f.revoke()
  await expect(f.initial.requireWorkspace(original)).rejects.toThrow()
})

darwin('holds funds in the same boot, on a changed work reference, missing proof, or replacement installation', () => {
  const f = fixture(), original = f.prepare()
  expect(() => f.open(randomUUID())).toThrow()
  expect(f.initial.settleEarlierBoot(original)).toBe(false)
  expect(f.initial.settleEarlierBoot({ ...original, host_boot_id: randomUUID() })).toBe(false)
  expect(f.initial.settleEarlierBoot({ ...original, domain_id: randomUUID() })).toBe(false)
  const name = path.join(f.directory, original.domain_id + '.receipt')
  const prior = fs.readFileSync(name)
  fs.renameSync(name, name + '.held'); fs.writeFileSync(name, prior, { mode: 0o600 })
  expect(f.initial.settleEarlierBoot(original)).toBe(false)
  fs.renameSync(f.installRoot, f.installRoot + '.held')
  fs.mkdirSync(f.installRoot, { mode: 0o700 })
  expect(f.initial.settleEarlierBoot(original)).toBe(false)
  expect(f.charges()).toHaveLength(1)
})

darwin('holds new work before any debit or publication while host memory pressure is high or unknown', () => {
  const f = fixture(), sysctl = childProcess.execFileSync
  let level = '2\n'
  const reading = vi.spyOn(childProcess, 'execFileSync').mockImplementation((...args: Parameters<typeof sysctl>) => {
    if (args[0] === '/usr/sbin/sysctl' && JSON.stringify(args[1]) === '["-n","kern.memorystatus_vm_pressure_level"]') {
      if (level === 'failed') throw Error('unreadable')
      return level
    }
    return (sysctl as (...values: any[]) => any)(...args)
  })
  const id = randomUUID(), offer = () => f.initial.reserve(id, { memory_bytes: 1024, pids: 2 })
  const ledger = path.join(f.directory, 'resource-commitments.json'), bindings = path.join(f.directory, 'native-work-bindings.json')
  const before = [ledger, bindings].map(file => fs.lstatSync(file, { bigint: true }).ino)
  try {
    for (level of ['2\n', '4\n']) expect(offer()).toEqual({ status: 'capacity_wait', scope: 'platform' })
    for (level of ['0\n', '8\n', '1 2\n', 'failed']) expect(offer).toThrow()
    expect(f.charges()).toEqual([])
    expect([ledger, bindings].map(file => fs.lstatSync(file, { bigint: true }).ino)).toEqual(before)
    level = '1\n'
    expect(offer().status).toBe('reserved')
    level = '2\n'
    expect(f.initial.reserve(randomUUID(), { memory_bytes: 1024, pids: 2 }).status).toBe('capacity_wait')
    expect(f.charges()).toHaveLength(1)
  } finally { reading.mockRestore() }
})

darwin('checks the same real installation, account, APFS files and commitment across two Core generations before refunding once', () => {
  const f = fixture()
  // Only the earlier boot UUID is controlled. The new Core reads the current boot and all file and machine identities from Darwin.
  const previousBoot = randomUUID(), sysctl = childProcess.execFileSync
  const prior = vi.spyOn(childProcess, 'execFileSync').mockImplementation((...args: Parameters<typeof sysctl>) => {
    if (args[0] === '/usr/sbin/sysctl' && JSON.stringify(args[1]) === '["-n","kern.bootsessionuuid"]') return previousBoot + '\n'
    return (sysctl as (...values: any[]) => any)(...args)
  })
  const siblingExecution = 'builtin-shell-' + randomUUID()
  const original = f.prepare(), sibling = f.prepare(siblingExecution)
  prior.mockRestore(); f.initial.close()
  const successor = f.open(randomUUID())
  expect(successor.settleEarlierBoot({ ...original, commitment_id: sibling.commitment_id })).toBe(false)
  expect(f.charges()).toHaveLength(2)
  const name = path.join(f.directory, original.domain_id + '.receipt'), old = name + '.held'
  fs.renameSync(name, old); fs.copyFileSync(old, name)
  expect(successor.settleEarlierBoot(original)).toBe(false)
  fs.unlinkSync(name); fs.renameSync(old, name)
  fs.renameSync(f.installRoot, f.installRoot + '.held'); fs.mkdirSync(f.installRoot, { mode: 0o700 })
  expect(successor.settleEarlierBoot(original)).toBe(false)
  fs.rmdirSync(f.installRoot); fs.renameSync(f.installRoot + '.held', f.installRoot)
  expect(successor.settleEarlierBoot(original)).toBe(true)
  expect(successor.settleEarlierBoot(original)).toBe(false)
  expect(f.charges().map(c => c.commitment_id)).toEqual([sibling.commitment_id])
  expect(fs.existsSync(name)).toBe(false)
  successor.close()
  const next = f.open(randomUUID())
  const lastFile = path.join(f.directory, sibling.domain_id + '.receipt')
  const unlink = fs.unlinkSync
  const interrupted = vi.spyOn(fs, 'unlinkSync').mockImplementation(file => {
    if (file === lastFile) throw Error('cleanup interrupted')
    return unlink(file)
  })
  try {
    expect(next.recover()).toEqual({ returned: 1, held: 0 })
    expect(fs.existsSync(lastFile)).toBe(true)
  } finally { interrupted.mockRestore() }
  expect(next.confirmWorkStopped({ domain_id: sibling.domain_id, execution_id: siblingExecution })).toBe(true)
  expect(next.recover()).toEqual({ returned: 0, held: 0 })
  expect(f.charges()).toHaveLength(0)
  expect(fs.readdirSync(f.directory).filter(x => x.endsWith('.receipt'))).toHaveLength(0)
  f.revoke()
  expect(next.settleEarlierBoot(sibling)).toBe(false)
})

darwin('preserves a charge when its private binding disappears and never creates a replacement during recovery', () => {
  const f = fixture(), original = f.prepare()
  f.initial.close()
  fs.renameSync(path.join(f.directory, 'native-work-bindings.json'), path.join(f.directory, 'original.json'))
  expect(() => f.open(randomUUID())).toThrow()
  expect(() => f.open(randomUUID(), true)).toThrow()
  expect(fs.existsSync(path.join(f.directory, 'native-work-bindings.json'))).toBe(false)
  expect(f.charges().map(c => c.commitment_id)).toEqual([original.commitment_id])
})

darwin('retains an unconfirmed original and denies new capacity when the resource journal is restored to an earlier empty snapshot', () => {
  const f = fixture(), ledger = path.join(f.directory, 'resource-commitments.json')
  const empty = fs.readFileSync(ledger), original = f.prepare(), charged = fs.readFileSync(ledger)
  f.initial.close()
  fs.writeFileSync(ledger, empty)
  const recovered = f.open(randomUUID())
  expect(recovered.recover()).toEqual({ returned: 0, held: 1 })
  expect(() => recovered.reserve(randomUUID(), { memory_bytes: 1024, pids: 2 })).toThrow()
  expect(fs.existsSync(path.join(f.directory, original.domain_id + '.receipt'))).toBe(true)
  recovered.close()
  fs.writeFileSync(ledger, charged)
  expect(f.open(randomUUID()).recover()).toEqual({ returned: 0, held: 1 })
})

darwin('recovers before the original reservation returns, after its commit, or before its first receipt can be created', () => {
  for (const stop of ['before_charge', 'before_return', 'reserved', 'committed', 'receipt_open'] as const) {
    const f = fixture(), ledger = path.join(f.directory, 'resource-commitments.json')
    const rename = fs.renameSync
    const publication = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (stop === 'before_charge' && to === ledger) throw Error('charge not published')
      rename(from, to)
      if (stop === 'before_return' && to === ledger) throw Error('charge published; caller never returned')
    })
    try {
      const reserve = () => f.initial.reserve(randomUUID(), { memory_bytes: 1024, pids: 2 })
      if (stop === 'before_charge' || stop === 'before_return') {
        expect(reserve).toThrow()
        expect(reserve).toThrow()
      }
      else {
        const result = reserve()
        if (result.status !== 'reserved') throw Error('reservation missing')
        if (stop !== 'reserved') f.initial.commit(result.commitment)
        if (stop === 'receipt_open') {
          const open = fs.openSync
          const denied = vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
            if (typeof file === 'string' && path.dirname(file) === f.directory && file.endsWith('.receipt')) throw Error('receipt not created')
            return open(file, flags, mode)
          })
          try { expect(() => f.initial.createReceipt(result.commitment.commitment_id)).toThrow() }
          finally { denied.mockRestore() }
        }
      }
    } finally { publication.mockRestore(); f.initial.close() }
    const charged = stop === 'before_charge' ? 0 : 1
    expect(f.charges()).toHaveLength(charged)
    fs.renameSync(f.installRoot, f.installRoot + '.held'); fs.mkdirSync(f.installRoot, { mode: 0o700 })
    const replacement = f.open(randomUUID())
    expect(replacement.recover()).toEqual({ returned: 0, held: 1 })
    expect(() => replacement.reserve(randomUUID(), { memory_bytes: 1024, pids: 2 })).toThrow()
    expect(f.charges()).toHaveLength(charged)
    replacement.close()
    fs.rmdirSync(f.installRoot); fs.renameSync(f.installRoot + '.held', f.installRoot)
    const current = f.open(randomUUID())
    expect(current.recover(), stop).toEqual({ returned: charged, held: 0 })
    expect(current.recover(), stop).toEqual({ returned: 0, held: 0 })
    expect(f.charges()).toHaveLength(0)
    expect(fs.readdirSync(f.directory).filter(file => file.endsWith('.receipt'))).toEqual([])
  }
})

darwin('never returns an unbound charge or starts further work when the original private list is rolled back', () => {
  const f = fixture(), name = path.join(f.directory, 'native-work-bindings.json')
  const empty = fs.readFileSync(name), original = f.prepare()
  f.initial.close()
  fs.writeFileSync(name, empty)
  const next = f.open(randomUUID())
  expect(next.recover()).toEqual({ returned: 0, held: 1 })
  expect(() => next.reserve(randomUUID(), { memory_bytes: 1024, pids: 2 })).toThrow()
  expect(f.charges().map(row => row.commitment_id)).toEqual([original.commitment_id])
})

darwin('stops admission after an uncertain private binding write until a successor confirms the original files', () => {
  const f = fixture(), name = path.join(f.directory, 'native-work-bindings.json'), rename = fs.renameSync
  const write = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    rename(from, to)
    if (to === name) throw Error('private publication result unknown')
  })
  const attempt = () => f.initial.reserve(randomUUID(), { memory_bytes: 1024, pids: 2 })
  try { expect(attempt).toThrow() } finally { write.mockRestore() }
  expect(attempt).toThrow()
  expect(f.charges()).toHaveLength(0)
  f.initial.close()
  const successor = f.open(randomUUID())
  expect(successor.recover()).toEqual({ returned: 0, held: 0 })
  expect(successor.reserve(randomUUID(), { memory_bytes: 1024, pids: 2 }).status).toBe('reserved')
})

darwin('confirms the requested Bash domain without using a returned sibling as its proof', () => {
  const f = fixture(), here = 'builtin-shell-' + randomUUID(), earlier = 'builtin-shell-' + randomUUID()
  const waiting = f.prepare(here), previousBoot = randomUUID(), sysctl = childProcess.execFileSync
  const clock = vi.spyOn(childProcess, 'execFileSync').mockImplementation((...args: Parameters<typeof sysctl>) => {
    if (args[0] === '/usr/sbin/sysctl' && JSON.stringify(args[1]) === '["-n","kern.bootsessionuuid"]') return previousBoot + '\n'
    return (sysctl as (...values: any[]) => any)(...args)
  })
  const eligible = f.prepare(earlier)
  clock.mockRestore()
  f.initial.close()
  const next = f.open(randomUUID())
  const confirm = (domain_id: string, execution_id: string) => next.confirmWorkStopped({ domain_id, execution_id })
  expect(confirm(waiting.domain_id, earlier)).toBe(false)
  expect(confirm(eligible.domain_id, here)).toBe(false)
  expect(confirm(waiting.domain_id, here)).toBe(false)
  expect(f.charges()).toHaveLength(2)
  expect(confirm(eligible.domain_id, earlier)).toBe(true)
  expect(confirm(waiting.domain_id, here)).toBe(false)
  expect(confirm(eligible.domain_id, earlier)).toBe(false)
  expect(f.charges().map(row => row.commitment_id)).toEqual([waiting.commitment_id])
})

darwin('rechecks a closed channel with late evidence without settling another current channel', async () => {
  const f = fixture(), tasks = ['first', 'second'].map(name => ({ name, slot: f.prepare(name) }))
  const program = "const child = require('node:child_process').spawn('/bin/cat', [], {stdio:['pipe','ignore','ignore']}); process.stdout.write(String(child.pid)); process.stdin.pipe(child.stdin)"
  const native = macOriginalNative()
  const owners = tasks.map(() => childProcess.spawn(process.execPath, ['-e', program], { stdio: ['pipe', 'pipe', 'ignore'], env: {} }))
  const done = owners.map(owner => once(owner, 'close'))
  try {
    const prepared = await Promise.all(owners.map(async owner => {
      const [pid] = await once(owner.stdout, 'data')
      const identity = (id: number) => {
        const p = native.inspectProcess(id)!
        return { pid: id, parent: p.parent, uid: Number(p.owner), started: p.started }
      }
      return { stage: 'prepared', owner: identity(owner.pid!), root: identity(Number(pid)) }
    }))
    const [first, second] = tasks
    expect(f.initial.recover()).toEqual({ returned: 0, held: 0 })
    expect(f.initial.channelEnded(randomUUID())).toBe(false)
    for (const owner of owners) owner.stdin.end()
    await Promise.all(done)
    expect(f.initial.confirmWorkStopped({ domain_id: first.slot.domain_id, execution_id: first.name })).toBe(false)
    expect(f.initial.channelEnded(first.slot.commitment_id)).toBe(true)
    expect(f.initial.channelEnded(first.slot.commitment_id)).toBe(false)
    expect(f.initial.recover()).toEqual({ returned: 0, held: 1 })
    for (const [i, task] of tasks.entries()) {
      fs.appendFileSync(path.join(f.directory, task.slot.domain_id + '.receipt'), JSON.stringify(prepared[i]) + '\n')
    }
    expect(f.initial.recover()).toEqual({ returned: 1, held: 0 })
    expect(f.initial.recover()).toEqual({ returned: 0, held: 0 })
    expect(f.charges().map(row => row.commitment_id)).toEqual([second.slot.commitment_id])
    expect(f.initial.confirmWorkStopped({ domain_id: second.slot.domain_id, execution_id: second.name })).toBe(true)
    expect(f.initial.channelEnded(second.slot.commitment_id)).toBe(false)
    expect(f.charges()).toHaveLength(0)
  } finally {
    for (const owner of owners) owner.stdin.end()
    await Promise.all(done)
  }
})
