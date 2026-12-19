import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withChildExecutionEnv } from '../../../src/core/runtime-env.js'
import { LedgerStore, isWorkerRetirable, managerKeyToFilename } from '../../../src/workers/harness/ledger-store.js'
import type { LedgerWorker, ManagerKey } from '../../../src/workers/harness/ledger-types.js'
import { PersonalWorkerPresences, currentWorkerLaunch } from '../../../src/workers/harness/personal-worker-presence.js'
import { ClaudeCodeAdapter } from '../../../src/workers/claude-code/adapter.js'
import { CodexWorkerAdapter } from '../../../src/workers/codex/adapter.js'
import { TmuxDriver } from '../../../src/workers/tmux/driver.js'
import { removeTmuxControlEndpoint, type TmuxControlEndpoint } from '../../../src/workers/tmux/control-monitor.js'

const tmuxAvailable = spawnSync('tmux', ['-V']).status === 0
let directory: string
let ledger: LedgerStore
let owner: PersonalWorkerPresences
const children = new Set<ChildProcess>()
const current = async () => {}
const original = (worker_id: string, impl: 'codex' | 'claude-code' = 'codex') =>
  ({ worker_id, impl, incarnation_id: randomUUID() })
const manager = (id: string): ManagerKey => 'test::' + id as ManagerKey

async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = once(child, 'exit')
  child.kill()
  await exited
}

async function launch(id: string, impl?: 'codex' | 'claude-code') {
  return owner.run(original(id, impl), current, async () => {
    const open = currentWorkerLaunch()!
    await open.dispatch()
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { env: {}, stdio: ['pipe', 'ignore', 'ignore'] })
    children.add(child)
    await open.bindProcess(child)
    return child
  })
}

const read = async (id: string): Promise<LedgerWorker> => (await ledger.findWorker(id))!.worker

beforeEach(async () => {
  directory = await fs.mkdtemp(join(tmpdir(), 'three-worker-slots-'))
  ledger = new LedgerStore(directory)
  owner = new PersonalWorkerPresences(ledger, current)
  for (const id of ['a', 'b', 'c', 'd']) {
    const now = new Date().toISOString()
    await ledger.upsertWorker(manager(id), id, () => ({
      worker_id: id, manager_key: manager(id), task: { id, title: id, status: 'running', created_at: now },
      origin: { trigger_type: 'message' }, report_to: { channel_id: 'test', session_id: id }, incarnations: [], updated_at: now,
    }))
  }
})
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all([...children].map(stop))
  children.clear()
  await fs.rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 35 })
})

it('admits only one winner across sessions, counts idle children after restart and reuses one proven exit', async () => {
  const first = await launch('a')
  await launch('b', 'claude-code')
  const results = await Promise.allSettled([launch('c'), launch('d', 'claude-code')])
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
  expect(results.find(r => r.status === 'rejected')).toMatchObject({ reason: { code: 'CAPACITY_WAIT' } })
  expect(children.size).toBe(3)
  const occupied = await read('a')
  expect(occupied.external_presences).toMatchObject([{ impl: 'codex', phase: 'dispatching',
    carrier: { kind: 'process', process: { pid: first.pid, parent: process.pid } } }])
  expect(isWorkerRetirable({ ...occupied, task: { ...occupied.task, status: 'closed' } }, Infinity)).toBe(false)
  ledger = new LedgerStore(directory)
  owner = new PersonalWorkerPresences(ledger, current)
  const handle = { worker_id: 'a', incarnation_id: occupied.external_presences![0].incarnation_id, impl: 'codex' as const, seq: 1, session_ref: 'test' }
  expect(await owner.verifiesOriginal(handle)).toBe(true)
  expect(await owner.verifiesOriginal({ ...handle, worker_id: 'b' })).toBe(false)
  expect(await owner.verifiesOriginal({ ...handle, impl: 'claude-code' })).toBe(false)
  await expect(launch('a')).rejects.toMatchObject({ code: 'CAPACITY_WAIT' })
  await stop(first)
  await launch('b')
  expect((await read('a')).external_presences).toBeUndefined()
  expect((await read('b')).external_presences).toHaveLength(2)
  await expect(launch('a')).rejects.toMatchObject({ code: 'CAPACITY_WAIT' })
})

it('counts older live terminals with no recorded OS identity without touching them or finished history', async () => {
  await ledger.upsertWorker(manager('a'), 'a', prev => ({ ...prev!, incarnations: [
    { seq: 1, impl: 'codex', session_ref: 'archived', started_at: prev!.updated_at, workspace: directory, state: 'exited' },
    { seq: 2, impl: 'claude-code', session_ref: 'unverified', started_at: prev!.updated_at, workspace: directory, state: 'running' },
  ] }))
  const stale = await read('a')
  await launch('b')
  await launch('c')
  await expect(launch('d')).rejects.toMatchObject({ code: 'CAPACITY_WAIT' })
  expect(await read('a')).toEqual(stale)
  expect(children.size).toBe(2)
})

it('keeps attempts without an original carrier and never treats an empty process list as proof', async () => {
  for (const id of ['a', 'b', 'c']) {
    await expect(owner.run(original(id), current, async () => {
      await currentWorkerLaunch()!.dispatch()
      throw Error('interrupted')
    })).rejects.toThrow('interrupted')
    expect((await read(id)).external_presences).toEqual([{ impl: 'codex', incarnation_id: expect.any(String), phase: 'dispatching' }])
  }
  owner = new PersonalWorkerPresences(new LedgerStore(directory), current)
  await expect(launch('d')).rejects.toMatchObject({ code: 'CAPACITY_WAIT' })
  expect(children.size).toBe(0)
})

it('does not start if preparing or confirming the dispatch failed, and does not free an uncertain write', async () => {
  const invoked = vi.fn()
  const real = fs.rename
  const writes = vi.spyOn(fs, 'rename')
  writes.mockRejectedValueOnce(Error('write failed'))
  await expect(owner.run(original('a'), current, invoked)).rejects.toThrow('write failed')
  expect(invoked).not.toHaveBeenCalled()
  writes.mockImplementationOnce(real).mockImplementationOnce(async (from, to) => {
    await real(from, to)
    throw Error('publication uncertain')
  })
  await expect(owner.run(original('b'), current, async () => {
    await currentWorkerLaunch()!.dispatch()
    invoked()
  })).rejects.toThrow('publication uncertain')
  expect(invoked).not.toHaveBeenCalled()
  expect((await read('b')).external_presences?.[0].phase).toBe('dispatching')
})

it('rejects revoked work before dispatch, and does not allow a replaced generation to launch or settle', async () => {
  let active = true
  owner = new PersonalWorkerPresences(ledger, async () => { if (!active) throw Error('replaced') })
  const authorize = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValue(Error('revoked'))
  await expect(owner.run(original('a'), authorize, async () => currentWorkerLaunch()!.dispatch())).rejects.toThrow('revoked')
  expect((await read('a')).external_presences).toBeUndefined()
  await expect(owner.run(original('b'), current, async () => {
    active = false
    await currentWorkerLaunch()!.dispatch()
  })).rejects.toThrow('replaced')
  expect((await read('b')).external_presences).toHaveLength(1)
  await expect(launch('c')).rejects.toThrow('replaced')
  expect(children.size).toBe(0)
})

it('rechecks the same current connection after publishing a dispatch and before invoking the tool', async () => {
  const check = vi.fn().mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw Error('connection changed') })
  const invoked = vi.fn()
  await expect(owner.run(original('a'), current, async () => {
    const opening = currentWorkerLaunch()!
    opening.bindConnection(check)
    await opening.dispatch()
    invoked()
  })).rejects.toThrow('connection changed')
  expect(check).toHaveBeenCalledTimes(2)
  expect(invoked).not.toHaveBeenCalled()
  expect((await read('a')).external_presences).toBeUndefined()
})

it('rejects stale ordinary updates and corrupted presence records without deleting the originals', async () => {
  const stale = await read('a')
  await launch('a')
  await expect(ledger.upsertWorker(manager('a'), 'a', () => stale)).rejects.toThrow(/presence/i)
  const file = join(directory, managerKeyToFilename(manager('a')))
  const value = JSON.parse(await fs.readFile(file, 'utf8'))
  value.workers[0].external_presences[0].carrier.process.command = 'not allowed'
  await fs.writeFile(file, JSON.stringify(value))
  owner = new PersonalWorkerPresences(new LedgerStore(directory), current)
  await expect(launch('b')).rejects.toThrow(/presence/i)
  expect(children.size).toBe(1)
})

it.skipIf(process.platform === 'win32' || !tmuxAvailable).each(['codex', 'claude-code', 'task', 'desktop', 'revoked', 'replaced', 'interrupted', 'namesake', 'timeout'] as const)(
  'sends personal credentials only to the original pane, never through tmux or a file: %s', async scenario => {
    const socket = join(directory, 'worker.sock'), name = 'crabot-w-a-1'
    const driver = new TmuxDriver({ privateScope: { socketPath: socket, libraryPath: '' } })
    owner = new PersonalWorkerPresences(ledger, current, driver)
    const impl = scenario === 'claude-code' ? 'claude-code' : 'codex'
    const id = original('a', impl)
    const key = impl === 'codex' ? 'CRABOT_WORKER_ADMIN_PROVIDER_KEY' : 'ANTHROPIC_AUTH_TOKEN'
    const env: Record<string, string> = {}
    if (scenario !== 'task' && scenario !== 'desktop') env[key] = randomUUID()
    if (scenario !== 'desktop') env.CRABOT_TOKEN = randomUUID()
    if (scenario !== 'task') env.CRABOT_COMPUTER_USE_TOKEN = randomUUID()
    const markers = Object.values(env)
    const other = { CRABOT_TOKEN: randomUUID(), OPENAI_API_KEY: randomUUID() }
    markers.push(...Object.values(other))
    const log = join(directory, 'control.log'), receipt = join(directory, 'receipt.json')
    const binary = join(directory, 'tool with spaces')
    await fs.writeFile(binary, '#!' + process.execPath + '\n' + [
      "const keys = [process.argv[2], 'CRABOT_TOKEN', 'CRABOT_COMPUTER_USE_TOKEN']",
      "const sum = require('node:crypto').createHash('sha256').update(keys.map(k=>process.env[k]).join('-')).digest('hex')",
      "require('node:fs').writeFileSync('receipt.json', JSON.stringify({pid:process.pid, sum}))",
      "process.stdin.resume()",
    ].join('\n'), { mode: 0o700 })
    const originalRun = (driver as any).run.bind(driver)
    let commandSeen = false, leaked = false, endpoint: TmuxControlEndpoint | undefined, address: string | undefined
    let observerExit: Promise<unknown[]> | undefined
    const scan = (text: string) => { leaked ||= markers.some(marker => text.includes(marker)) }
    vi.spyOn(driver as any, 'run').mockImplementation(async (...args: unknown[]) => {
      const command = args[0] as string[]
      scan(JSON.stringify(command))
      if (command[0] === 'new-session') {
        commandSeen = true
        const script = command.find(value => value.endsWith('/env.sh'))
        if (script) scan(await fs.readFile(script, 'utf8'))
        address = command.find(value => value.endsWith('/start.sock'))
        if (scenario === 'interrupted') throw Error('interrupted')
        if (scenario === 'codex' && address) {
          const observer = spawn(process.execPath, ['-e', [
            "const socket = require('node:net').connect(process.argv[1])",
            "socket.on('connect', () => process.send('connected'))",
            "socket.on('data', () => { process.exitCode = 9 })",
            "socket.on('close', () => process.disconnect())",
          ].join(';'), address], { env: {}, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
          children.add(observer)
          observerExit = once(observer, 'exit')
          await once(observer, 'message')
        }
      }
      return originalRun(...args)
    })
    let authorized = 0
    const authorize = async () => {
      if (++authorized !== 3) return
      if (scenario === 'revoked') throw Error('revoked')
      if (scenario === 'timeout') await new Promise(resolve => setTimeout(resolve, 5200))
      if (scenario === 'namesake') {
        await originalRun(['rename-session', '-t', name, name + '-old'])
        await originalRun(['new-session', '-d', '-s', name, '/bin/cat'])
      }
      if (scenario === 'replaced') {
        await fs.rename(binary, binary + '-old')
        await fs.copyFile(binary + '-old', binary)
      }
    }
    try {
      const opened = withChildExecutionEnv(other, () => owner.run(id, authorize, async () => {
        currentWorkerLaunch()!.bindConnection(() => {})
        endpoint = await driver.newSession({ name, cwd: directory, argv: [binary, key], env, control_log_path: log })
      }))
      if (scenario === impl || scenario === 'task' || scenario === 'desktop') {
        await opened
        await vi.waitFor(async () => expect(JSON.parse(await fs.readFile(receipt, 'utf8'))).toEqual({
          pid: (await driver.readProcessCarrier(name)).pane_pid,
          sum: createHash('sha256').update([env[key], env.CRABOT_TOKEN, env.CRABOT_COMPUTER_USE_TOKEN].join('-')).digest('hex'),
        }), { timeout: 5000 })
        for (const args of [['show-environment', '-g'], ['show-environment', '-t', name], ['list-buffers']]) {
          scan((await originalRun(args)).stdout)
        }
        scan((await driver.capturePane(name)).text)
        scan(await fs.readFile(log, 'utf8'))
        expect(authorized).toBe(3)
        if (scenario === 'codex') expect(await observerExit).toEqual([0, null])
      } else {
        await expect(opened).rejects.toThrow()
        if (scenario === 'namesake') expect(await driver.isAlive(name)).toBe(true)
        await expect(fs.stat(receipt)).rejects.toMatchObject({ code: 'ENOENT' })
      }
      expect(commandSeen).toBe(true)
      expect(leaked).toBe(false)
      expect(address).toBeTruthy()
      await expect(fs.lstat(address!)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(require('../../../../scripts/lib/local-auth-transport.cjs').connectLocalAuth(address)).rejects.toThrow()
      scan(JSON.stringify(await read('a')))
      expect(leaked).toBe(false)
    } finally {
      await driver.killSession(name)
      if (scenario === 'namesake') await driver.killSession(name + '-old')
      if (endpoint) await removeTmuxControlEndpoint(endpoint)
    }
  }, 12000,
)

it.skipIf(process.platform === 'win32' || !tmuxAvailable)('uses only the registered original terminal after restart, even if tmux recycles both ids', async () => {
  const privateScope = { socketPath: join(directory, 'work.sock'), libraryPath: '' }
  const setup = new TmuxDriver({ privateScope })
  const id = original('a'), name = 'crabot-w-a-1'
  const driver = new TmuxDriver({ privateScope, original: session => owner.verifiedTerminal(session) })
  const spec = { name, cwd: directory, argv: ['/bin/cat'] }
  const endpoints: TmuxControlEndpoint[] = []
  owner = new PersonalWorkerPresences(ledger, current, driver)
  try {
    await owner.run(id, current, async () => { endpoints.push(await driver.newSession(spec)) })
    const target = await driver.readProcessCarrier(name)
    owner = new PersonalWorkerPresences(ledger, current, driver)
    expect(await driver.isAlive(name)).toBe(true)
    const handle = { ...id, seq: 1, session_ref: 'original' }
    expect(await owner.verifiesOriginal(handle)).toBe(true)
    expect(await owner.verifiesOriginal({ ...handle, incarnation_id: randomUUID() })).toBe(false)
    expect(await owner.verifiesOriginal({ ...handle, seq: 2 })).toBe(false)
    await driver.sendText(name, 'original question')
    await driver.sendKeys(name, ['1', ';', 'Enter'])
    await vi.waitFor(async () => expect((await driver.capturePane(name)).text).toContain('original question'))
    await vi.waitFor(async () => expect((await driver.capturePane(name)).text).toContain('1;'))
    await driver.killSession(name)
    await vi.waitFor(async () => expect(await driver.isAlive(name)).toBe(false))
    endpoints.push(await setup.newSession(spec))
    const replacement = await setup.readProcessCarrier(name)
    expect(replacement.pane_pid).not.toBe(target.pane_pid)
    expect(replacement.pane_id).toBe(target.pane_id)
    expect(replacement.session_id).toBe(target.session_id)
    await expect(driver.isAlive(name)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    await expect(owner.verifiesOriginal(handle)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    // The second driver models a replacement between OS verification and the tmux command.
    for (const actor of [driver, new TmuxDriver({ privateScope, original: async () => target })]) {
      await expect(actor.pasteText(name, 'not for this user')).rejects.toThrow()
      await expect(actor.sendKeys(name, ['Escape'])).rejects.toThrow()
      await expect(actor.capturePane(name)).rejects.toThrow()
      await expect(actor.killSession(name)).rejects.toThrow()
    }
    expect((await setup.capturePane(name)).text.trim()).toBe('')
    expect(await setup.readProcessCarrier(name)).toEqual(replacement)
    await owner.observeExit('a', id.incarnation_id)
    expect((await read('a')).external_presences).toHaveLength(1)
    await setup.killSession(name)
    await owner.observeExit('a', id.incarnation_id)
    expect((await read('a')).external_presences).toBeUndefined()
  } finally {
    await setup.killSession(name)
    for (const endpoint of endpoints) await removeTmuxControlEndpoint(endpoint)
  }
}, 14000)

it.skipIf(process.platform === 'win32' || !tmuxAvailable)('records the exact tmux creation, never a later namesake, and requires kernel exit', async () => {
  const driver = new TmuxDriver({ privateScope: { socketPath: join(directory, 'worker.sock'), libraryPath: '' } })
  const id = original('a')
  const spec = { name: 'crabot-w-a-1', cwd: directory, argv: ['/bin/cat'] }
  const cleanups: TmuxControlEndpoint[] = []
  owner = new PersonalWorkerPresences(ledger, current, driver)
  try {
    await owner.run(id, current, async () => { cleanups.push(await driver.newSession(spec)) })
    const first = await driver.readProcessCarrier(spec.name)
    const records = (await read('a')).external_presences
    expect(records).toMatchObject([{ phase: 'dispatching', incarnation_id: id.incarnation_id, carrier: {
      kind: 'tmux', session_name: spec.name, session_id: first.session_id, pane_id: first.pane_id,
      server: { pid: first.server_pid }, pane: { pid: first.pane_pid, parent: first.server_pid },
    } }])
    await owner.observeExit('a', id.incarnation_id)
    expect((await read('a')).external_presences).toEqual(records)
    await driver.killSession(spec.name)
    cleanups.push(await driver.newSession(spec))
    const replacement = await driver.readProcessCarrier(spec.name)
    expect(replacement.pane_pid).not.toBe(first.pane_pid)
    await owner.observeExit('a', id.incarnation_id)
    expect((await read('a')).external_presences).toEqual(records)
    expect(await driver.readProcessCarrier(spec.name)).toEqual(replacement)
    await driver.killSession(spec.name)
    await owner.observeExit('a', id.incarnation_id)
    expect((await read('a')).external_presences).toBeUndefined()
  } finally {
    await driver.killSession(spec.name)
    for (const endpoint of cleanups) await removeTmuxControlEndpoint(endpoint)
  }
})

it.each(['codex', 'claude-code'] as const)('binds and releases a real %s side question child, preserving the parent', async impl => {
  const id = original('a', impl)
  const parent = { worker_id: id.worker_id, seq: 1, session_ref: randomUUID() }
  const workspace = join(directory, 'project'), codexHome = join(directory, 'codex')
  for (const path of [workspace, codexHome, join(directory, id.worker_id)]) await fs.mkdir(path)
  const metadata = join(directory, id.worker_id, 'meta-1.json')
  const content = JSON.stringify({ seq: 1, state: 'running', workspace_root: workspace, session_id: parent.session_ref,
    ...(impl === 'codex' ? { session_discovery: 'placeholder', codex_home: codexHome } : {}) })
  await fs.writeFile(metadata, content)
  const tmux = new TmuxDriver()
  vi.spyOn(tmux, 'isAlive').mockResolvedValue(false)
  const fixtures = join(__dirname, '../fixtures')
  const adapter = impl === 'codex'
    ? new CodexWorkerAdapter({ dataDir: directory, tmux, codexHomeSource: codexHome,
      codexBin: "env FAKE_COMPLETION_DELAY_MS=300 node '" + join(fixtures, 'fake-codex-app-server.mjs') + "'" })
    : new ClaudeCodeAdapter({ dataDir: directory, tmux, claudeConfigPath: join(directory, 'fake-claude.json'),
      claudeBin: "env FAKE_FORK_DELAY_AFTER_INIT_MS=300 node '" + join(fixtures, 'fake-claude-fork.mjs') + "'" })
  try {
    if (impl === 'codex') await adapter.detect()
    const handle = await owner.run(id, current, () => adapter.fork(parent, 'only this question', {
      incarnation_id: id.incarnation_id, query_id: randomUUID(), establishment_deadline_at: new Date(Date.now() + 5000).toISOString(),
    }))
    expect(handle.session_ref).not.toBe(parent.session_ref)
    const claim = (await read('a')).external_presences?.[0]
    expect(claim).toMatchObject({ phase: 'dispatching', incarnation_id: id.incarnation_id, impl,
      carrier: { kind: 'process', process: { parent: process.pid } } })
    expect(await fs.readFile(metadata, 'utf8')).toBe(content)
    await adapter.kill(handle)
    await owner.observeExit('a', id.incarnation_id)
    expect((await read('a')).external_presences).toBeUndefined()
  } finally { await adapter.dispose() }
})
