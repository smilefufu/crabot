import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import ts from 'typescript'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LinuxUserSandboxSettingAuthority } from './user-sandbox-setting-authority.js'
import { ExecutionPlatformRecordFile } from './execution-platform-record-file.js'

const directories: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function fixture() {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-user-setting-crash-')))
  directories.push(directory)
  fs.chmodSync(directory, 0o700)
  const binding = { installation_id: randomUUID(), machine_id: 'a'.repeat(32), owner_uid: 1000, data_dir: '/home/person/.crabot/data' }
  const host = { assertOwner: vi.fn(() => {}), requireCurrent: vi.fn(async () => {}), authenticateOwner: vi.fn(async () => {}) }
  const reopen = () => new LinuxUserSandboxSettingAuthority(directory, binding, 'enabled', host)
  const request = (desired_policy: 'enabled' | 'disabled', expected_revision: number) => ({
    installation_id: binding.installation_id, owner: '1000', challenge_id: randomUUID(), admin_runtime_id: 'admin-runtime', human_session: 'human-login',
    desired_policy, expected_revision, expires_at: Date.now() + 60000,
  })
  const file = path.join(directory, 'user-sandbox-setting.json'), temporary = file + '.tmp'
  const seed = async () => {
    const authority = reopen(), change = request('disabled', 0), signal = new AbortController().signal
    await authority.save(change, await authority.confirmDisable(change, signal), signal)
    return fs.readFileSync(file)
  }
  return { directory, binding, host, reopen, request, file, temporary, seed }
}

// The child runs the current production sources, not a possibly stale dist build.
function productionModule(file: string): string {
  return ts.transpileModule(fs.readFileSync(new URL(file, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText
}

describe.skipIf(process.platform === 'win32')('user settings interrupted private record recovery', () => {
  it.each(['opened temporary', 'published first link'])('recovers after a real writer SIGKILL at %s', async phase => {
    const f = fixture(), change = f.request('disabled', 0)
    const code = `
      const fs = require('node:fs');
      let record;
      const load = source => { const m = { exports: {} }; new Function('require', 'module', 'exports', source)(
        name => name === './execution-platform-record-file.js' ? record : require(name), m, m.exports); return m.exports; };
      record = load(${JSON.stringify(productionModule('./execution-platform-record-file.ts'))});
      const { LinuxUserSandboxSettingAuthority } = load(${JSON.stringify(productionModule('./user-sandbox-setting-authority.ts'))});
      const authority = new LinuxUserSandboxSettingAuthority(${JSON.stringify(f.directory)}, ${JSON.stringify(f.binding)}, 'enabled', {
        assertOwner() {}, async requireCurrent() {}, async authenticateOwner() {},
      });
      const stop = () => { fs.writeSync(1, 'crash-ready\\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); };
      const open = fs.openSync, link = fs.linkSync;
      fs.openSync = function (name, ...args) { const fd = open.call(fs, name, ...args);
        if (${JSON.stringify(phase)} === 'opened temporary' && name === ${JSON.stringify(f.temporary)}) stop(); return fd; };
      fs.linkSync = function (...args) { const result = link.apply(fs, args);
        if (${JSON.stringify(phase)} === 'published first link') stop(); return result; };
      (async () => { const signal = new AbortController().signal, change = ${JSON.stringify(change)};
        const proof = await authority.confirmDisable(change, signal); await authority.save(change, proof, signal);
      })().catch(error => { console.error(error.message); process.exitCode = 1; });
    `
    const child = spawn(process.execPath, ['--eval', code], {
      cwd: path.dirname(fileURLToPath(new URL('../package.json', import.meta.url))),
      env: { PATH: path.dirname(process.execPath), HOME: f.directory, TMPDIR: f.directory, LANG: 'C' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const exited = once(child, 'exit')
    let stderr = ''
    child.stderr.on('data', data => { stderr = (stderr + data).slice(-2048) })
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('writer did not reach crash point: ' + stderr)), 8000)
        child.stdout.once('data', data => { clearTimeout(timer); data.toString() === 'crash-ready\n' ? resolve() : reject(new Error('Unexpected child marker')) })
        child.once('exit', () => { clearTimeout(timer); reject(new Error('writer exited before crash point: ' + stderr)) })
        child.once('error', error => { clearTimeout(timer); reject(error) })
      })
      child.kill('SIGKILL')
      expect(await exited).toEqual([null, 'SIGKILL'])
      const recovered = f.reopen(), published = phase === 'published first link'
      await expect(recovered.read()).resolves.toMatchObject({ desired_policy: published ? 'disabled' : 'enabled',
        running_policy: 'enabled', settings_revision: published ? 1 : 0 })
      expect(fs.existsSync(f.temporary)).toBe(false)
      const next = f.request(published ? 'enabled' : 'disabled', published ? 1 : 0), signal = new AbortController().signal
      const proof = published ? undefined : await recovered.confirmDisable(next, signal)
      await expect(recovered.save(next, proof, signal)).resolves.toMatchObject({ desired_policy: next.desired_policy,
        settings_revision: published ? 2 : 1, running_policy: 'enabled' })
      expect(f.host.authenticateOwner).toHaveBeenCalledTimes(published ? 0 : 1)
    } finally {
      if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited }
    }
  }, 15000)

  it('keeps the committed choice when discarding a partial unpublished replacement', async () => {
    const f = fixture(), committed = await f.seed()
    fs.writeFileSync(f.temporary, '{"desired_policy":"enabled"', { mode: 0o600 })
    await expect(f.reopen().read()).resolves.toMatchObject({ desired_policy: 'disabled', settings_revision: 1, running_policy: 'enabled' })
    expect(fs.readFileSync(f.file)).toEqual(committed)
    expect(fs.existsSync(f.temporary)).toBe(false)
    expect(f.host.authenticateOwner).toHaveBeenCalledOnce()
  })

  it.each(['symlink', 'foreign hardlink', 'extra hardlink', 'permission', 'oversize', 'directory', 'fifo'])(
    'does not remove an unverified temporary %s', async problem => {
      const f = fixture()
      if (problem === 'extra hardlink') {
        await f.seed();fs.linkSync(f.file, f.temporary);fs.linkSync(f.file, path.join(f.directory, 'third'))
      } else if (problem === 'symlink' || problem === 'foreign hardlink') {
        const foreign = path.join(f.directory, 'foreign')
        fs.writeFileSync(foreign, 'unrelated private bytes', { mode: 0o600 })
        if (problem === 'symlink') fs.symlinkSync(foreign, f.temporary)
        else fs.linkSync(foreign, f.temporary)
      } else if (problem === 'directory') fs.mkdirSync(f.temporary)
      else if (problem === 'fifo') { execFileSync('/usr/bin/mkfifo', [f.temporary]);fs.chmodSync(f.temporary, 0o600) }
      else fs.writeFileSync(f.temporary, problem === 'oversize' ? 'x'.repeat(8193) : 'private partial', { mode: 0o600 })
      if (problem === 'permission') fs.chmodSync(f.temporary, 0o644)
      const original = fs.lstatSync(f.temporary, { bigint: true })
      expect(() => f.reopen()).toThrow()
      const current = fs.lstatSync(f.temporary, { bigint: true })
      expect([current.dev, current.ino, current.size, current.nlink]).toEqual([original.dev, original.ino, original.size, original.nlink])
      if (fs.existsSync(path.join(f.directory, 'foreign'))) expect(fs.readFileSync(path.join(f.directory, 'foreign'), 'utf8')).toBe('unrelated private bytes')
    },
  )

  it('retains both files when the canonical record is invalid', () => {
    const f = fixture()
    fs.writeFileSync(f.file, 'invalid committed bytes', { mode: 0o600 })
    fs.writeFileSync(f.temporary, 'partial next write', { mode: 0o600 })
    expect(() => f.reopen()).toThrow()
    expect(fs.readFileSync(f.file, 'utf8')).toBe('invalid committed bytes')
    expect(fs.readFileSync(f.temporary, 'utf8')).toBe('partial next write')
  })

  it('does not unlink either name when native ownership is revoked during confirmation', async () => {
    const f = fixture(), committed = await f.seed()
    fs.linkSync(f.file, f.temporary)
    const sync = fs.fsyncSync
    vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
      sync(fd)
      f.host.assertOwner.mockImplementation(() => { throw new Error('native write lease revoked') })
    })
    expect(() => f.reopen()).toThrow('native write lease revoked')
    expect(fs.statSync(f.temporary).nlink).toBe(2)
    expect(fs.readFileSync(f.file)).toEqual(committed)
  })

  it('retains a replaced temporary object and the original published record', async () => {
    const f = fixture(), committed = await f.seed(), kept = f.temporary + '.kept'
    fs.linkSync(f.file, f.temporary)
    const sync = fs.fsyncSync
    vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(fd => {
      sync(fd);fs.renameSync(f.temporary, kept)
      fs.writeFileSync(f.temporary, 'replacement bytes', { mode: 0o600 })
    })
    expect(() => f.reopen()).toThrow()
    expect(fs.readFileSync(f.file)).toEqual(committed)
    expect(fs.readFileSync(kept)).toEqual(committed)
    expect(fs.readFileSync(f.temporary, 'utf8')).toBe('replacement bytes')
  })

  it('does not recover a linked record under another installation binding', async () => {
    const f = fixture(), committed = await f.seed()
    fs.linkSync(f.file, f.temporary)
    f.binding.installation_id = randomUUID()
    expect(() => f.reopen()).toThrow()
    expect(fs.statSync(f.temporary).nlink).toBe(2)
    expect(fs.readFileSync(f.file)).toEqual(committed)
  })

  it('refuses readback while directory durability is unknown and recovers the exact committed revision afterwards', async () => {
    const f = fixture(), committed = await f.seed()
    fs.linkSync(f.file, f.temporary)
    const sync = fs.fsyncSync
    vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
      if (fs.fstatSync(fd).isDirectory()) throw new Error('directory sync failed')
      sync(fd)
    })
    expect(() => f.reopen()).toThrow('directory sync failed')
    expect(() => f.reopen()).toThrow('directory sync failed')
    expect(fs.readFileSync(f.file)).toEqual(committed)
    vi.restoreAllMocks()
    await expect(f.reopen().read()).resolves.toMatchObject({ desired_policy: 'disabled', settings_revision: 1, running_policy: 'enabled' })
  })

  it('keeps scratch recovery disabled for other existing private record callers', async () => {
    const f = fixture(), committed = await f.seed()
    fs.writeFileSync(f.temporary, 'unpublished scratch', { mode: 0o600 })
    const file = new ExecutionPlatformRecordFile(f.file, 8192, () => {}, value => value, () => { throw new Error('unverified') })
    expect(file.read()).toEqual(JSON.parse(committed.toString()))
    expect(fs.readFileSync(f.temporary, 'utf8')).toBe('unpublished scratch')
  })
})
