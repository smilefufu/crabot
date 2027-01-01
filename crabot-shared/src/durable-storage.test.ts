import assert from 'node:assert/strict'
import fs, { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, it, mock } from 'node:test'
import {
  DurableStorageCorruptionError,
  StorageWarningCollector,
  durableRemoveFile,
  durableRemovePath,
  durableRename,
  isStorageCorruptionWarning,
  readJsonDurable,
  readJsonDurableSync,
  renameSyncWithRetry,
  renameWithRetry,
  sanitizeRelativeStoragePath,
  syncDirectory,
  syncDirectorySync,
  writeFileDurable,
  writeFileDurableSync,
  writeJsonDurable,
  writeJsonDurableSync,
  type DurableReadCorruptionEvent,
} from './durable-storage.js'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'crabot-durable-test-'): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  mock.restoreAll()
  await Promise.all(tempDirs.splice(0).map(dir => fsp.rm(dir, { recursive: true, force: true })))
})

describe('durable-storage writes and retries', () => {
  it('enforces open(wx) -> write -> sync -> close -> rename -> dir sync ordering asynchronously', async () => {
    const dir = await makeTempDir()
    const target = path.join(dir, 'nested', 'state.json')
    const events: string[] = []
    let capturedTmp = ''

    const origOpen = fsp.open
    mock.method(fsp, 'open', async (filePath: fs.PathLike, flags?: string | number, mode?: fs.Mode) => {
      const p = String(filePath)
      if (p.endsWith('.tmp')) {
        capturedTmp = p
        assert.equal(flags, 'wx')
        assert.equal(mode, 0o600)
        events.push('open(wx)')
        const handle = await origOpen(filePath, flags, mode)
        const origWrite = handle.writeFile.bind(handle)
        const origSync = handle.sync.bind(handle)
        const origClose = handle.close.bind(handle)
        handle.writeFile = async (...args: Parameters<typeof handle.writeFile>) => {
          events.push('write')
          return origWrite(...args)
        }
        handle.sync = async () => {
          events.push('sync')
          return origSync()
        }
        handle.close = async () => {
          events.push('close')
          return origClose()
        }
        return handle
      }
      if (p === path.dirname(target)) {
        events.push('open(dir)')
        const handle = await origOpen(filePath, flags, mode)
        const origSync = handle.sync.bind(handle)
        handle.sync = async () => {
          events.push('sync(dir)')
          return origSync()
        }
        return handle
      }
      return origOpen(filePath, flags, mode)
    })

    const origRename = fsp.rename
    mock.method(fsp, 'rename', async (from: fs.PathLike, to: fs.PathLike) => {
      events.push('rename')
      assert.equal(String(from), capturedTmp)
      assert.equal(String(to), target)
      return origRename(from, to)
    })

    await writeJsonDurable(target, { ok: true }, { trailingNewline: true })

    assert.equal(await fsp.readFile(target, 'utf8'), '{\n  "ok": true\n}\n')
    const baseOrder = events.slice(0, 5)
    assert.deepEqual(baseOrder, ['open(wx)', 'write', 'sync', 'close', 'rename'])
    if (process.platform !== 'win32') {
      assert.ok(events.includes('sync(dir)'))
    }
    const leftovers = (await fsp.readdir(path.dirname(target))).filter(name => name.endsWith('.tmp'))
    assert.deepEqual(leftovers, [])
  })

  it('enforces open(wx) -> write -> sync -> close -> rename synchronously', async () => {
    const dir = await makeTempDir()
    const target = path.join(dir, 'checkpoint.json')
    const events: string[] = []
    let capturedTmp = ''

    const origOpenSync = fs.openSync
    const origWriteFileSync = fs.writeFileSync
    const origFsyncSync = fs.fsyncSync
    const origCloseSync = fs.closeSync
    const origRenameSync = fs.renameSync
    let tmpFd = -1
    let dirFd = -1

    mock.method(fs, 'openSync', (filePath: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
      const p = String(filePath)
      const fd = origOpenSync(filePath, flags, mode)
      if (p.endsWith('.tmp')) {
        capturedTmp = p
        assert.equal(flags, 'wx')
        tmpFd = fd
        events.push('open(wx)')
      } else if (p === dir) {
        dirFd = fd
        events.push('open(dir)')
      }
      return fd
    })
    mock.method(fs, 'writeFileSync', (fdOrPath: number | fs.PathLike, data: string | NodeJS.ArrayBufferView, opts?: fs.WriteFileOptions) => {
      if (fdOrPath === tmpFd) events.push('write')
      return origWriteFileSync(fdOrPath, data, opts)
    })
    mock.method(fs, 'fsyncSync', (fd: number) => {
      if (fd === tmpFd) events.push('sync')
      if (fd === dirFd) events.push('sync(dir)')
      return origFsyncSync(fd)
    })
    mock.method(fs, 'closeSync', (fd: number) => {
      if (fd === tmpFd) events.push('close')
      return origCloseSync(fd)
    })
    mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
      if (String(from) === capturedTmp) events.push('rename')
      return origRenameSync(from, to)
    })

    writeJsonDurableSync(target, { step: 2 }, { spaces: 0 })

    assert.equal(fs.readFileSync(target, 'utf8'), '{"step":2}')
    assert.deepEqual(events.slice(0, 5), ['open(wx)', 'write', 'sync', 'close', 'rename'])
    if (process.platform !== 'win32') {
      assert.ok(events.includes('sync(dir)'))
    }
  })

  it('cleans up temporary file when sync or rename fails (async & sync)', async () => {
    const dir = await makeTempDir()
    const target = path.join(dir, 'fail.json')

    mock.method(fsp, 'rename', async () => {
      throw Object.assign(new Error('rename boom'), { code: 'EIO' })
    })
    await assert.rejects(() => writeFileDurable(target, 'hello'), /rename boom/)
    assert.deepEqual(await fsp.readdir(dir), [])

    mock.restoreAll()
    mock.method(fs, 'renameSync', () => {
      throw Object.assign(new Error('sync rename boom'), { code: 'EIO' })
    })
    assert.throws(() => writeFileDurableSync(target, 'hello'), /sync rename boom/)
    assert.deepEqual(await fsp.readdir(dir), [])
  })

  it('retries EPERM/EBUSY/EACCES on win32 rename and fails immediately on POSIX or exhausted retries', async () => {
    const sleeps: number[] = []
    let calls = 0
    await renameWithRetry('a', 'b', {
      platform: 'win32',
      maxRetries: 4,
      sleepImpl: async (ms) => { sleeps.push(ms) },
      renameImpl: async () => {
        calls++
        if (calls === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
        if (calls === 2) throw Object.assign(new Error('perm'), { code: 'EPERM' })
        if (calls === 3) throw Object.assign(new Error('acc'), { code: 'EACCES' })
      },
    })
    assert.equal(calls, 4)
    assert.equal(sleeps.length, 3)

    await assert.rejects(
      () => renameWithRetry('a', 'b', {
        platform: 'linux',
        sleepImpl: async () => undefined,
        renameImpl: async () => { throw Object.assign(new Error('perm'), { code: 'EPERM' }) },
      }),
      /perm/,
    )

    let syncCalls = 0
    const syncSleeps: number[] = []
    renameSyncWithRetry('a', 'b', {
      platform: 'win32',
      maxRetries: 2,
      sleepImpl: (ms) => { syncSleeps.push(ms) },
      renameImpl: () => {
        syncCalls++
        if (syncCalls <= 2) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      },
    })
    assert.equal(syncCalls, 3)
    assert.equal(syncSleeps.length, 2)

    assert.throws(
      () => renameSyncWithRetry('a', 'b', {
        platform: 'win32',
        maxRetries: 1,
        sleepImpl: () => undefined,
        renameImpl: () => { throw Object.assign(new Error('always busy'), { code: 'EBUSY' }) },
      }),
      /always busy/,
    )
  })

  it('ignores exotic EINVAL on POSIX directory sync and no-ops on win32', async () => {
    await syncDirectory('/nonexistent-win-dir', 'win32')
    syncDirectorySync('/nonexistent-win-dir', 'win32')
    const dir = await makeTempDir()
    await syncDirectory(dir, 'linux')
    syncDirectorySync(dir, 'linux')

    await durableRename(path.join(dir, 'missing-ignored').replace('missing-ignored', (() => {
      fs.writeFileSync(path.join(dir, 'src.txt'), 'x')
      return 'src.txt'
    })()), path.join(dir, 'dst.txt'))
    assert.equal(fs.readFileSync(path.join(dir, 'dst.txt'), 'utf8'), 'x')
    await durableRemoveFile(path.join(dir, 'dst.txt'))
    await durableRemovePath(path.join(dir, 'nested'), { recursive: true, force: true })
    assert.equal(fs.existsSync(path.join(dir, 'dst.txt')), false)
  })
})

describe('durable-storage reads and corruption classification', () => {
  it('returns undefined for ENOENT and parses valid JSON (async & sync)', async () => {
    const dir = await makeTempDir()
    const missing = path.join(dir, 'missing.json')
    assert.equal(await readJsonDurable(missing, { onCorrupt: 'throw' }), undefined)
    assert.equal(readJsonDurableSync(missing, { onCorrupt: 'quarantine' }), undefined)

    const valid = path.join(dir, 'valid.json')
    await writeJsonDurable(valid, { version: 1, items: ['a'] })
    assert.deepEqual(await readJsonDurable(valid, { onCorrupt: 'throw' }), { version: 1, items: ['a'] })
    assert.deepEqual(readJsonDurableSync(valid, { onCorrupt: 'throw' }), { version: 1, items: ['a'] })
  })

  it('classifies zero-filled, invalid JSON, and schema invalid files and preserves original on throw', async () => {
    const dir = await makeTempDir()
    const zeroFile = path.join(dir, 'zero.json')
    const badJsonFile = path.join(dir, 'bad.json')
    const badSchemaFile = path.join(dir, 'schema.json')
    await fsp.writeFile(zeroFile, Buffer.alloc(64, 0))
    await fsp.writeFile(badJsonFile, '{"unterminated', 'utf8')
    await fsp.writeFile(badSchemaFile, JSON.stringify({ version: 999 }), 'utf8')

    const events: DurableReadCorruptionEvent[] = []
    await assert.rejects(
      () => readJsonDurable(zeroFile, { onCorrupt: 'throw', onWarning: e => events.push(e) }),
      (err: unknown) => err instanceof DurableStorageCorruptionError && err.kind === 'corrupt_zero_filled',
    )
    assert.equal((await fsp.readFile(zeroFile)).length, 64)

    assert.throws(
      () => readJsonDurableSync(badJsonFile, { onCorrupt: 'throw', onWarning: e => events.push(e) }),
      (err: unknown) => err instanceof DurableStorageCorruptionError && err.kind === 'corrupt_json',
    )
    assert.equal(fs.readFileSync(badJsonFile, 'utf8'), '{"unterminated')

    await assert.rejects(
      () => readJsonDurable(badSchemaFile, {
        onCorrupt: 'throw',
        validate: (v) => Boolean(v && typeof v === 'object' && (v as { version?: number }).version === 1),
        onWarning: e => events.push(e),
      }),
      (err: unknown) => err instanceof DurableStorageCorruptionError && err.kind === 'corrupt_schema',
    )

    assert.deepEqual(events.map(e => [e.kind, e.action]), [
      ['corrupt_zero_filled', 'failed_closed'],
      ['corrupt_json', 'failed_closed'],
      ['corrupt_schema', 'failed_closed'],
    ])
  })

  it('quarantines corrupt files without overwriting existing backups (async & sync)', async () => {
    const dir = await makeTempDir()
    const target = path.join(dir, 'registry.json')
    const fixedNow = new Date('2027-01-01T06:30:00.000Z')
    const expectedBase = `${target}.corrupt.20270101T063000Z`

    // Pre-create backup at exact timestamp to prove non-overwrite collision handling
    await fsp.writeFile(expectedBase, 'earlier-backup', 'utf8')
    await fsp.writeFile(target, Buffer.alloc(128, 0))

    const warnings: DurableReadCorruptionEvent[] = []
    const first = await readJsonDurable(target, {
      onCorrupt: 'quarantine',
      quarantineNow: () => fixedNow,
      onWarning: e => warnings.push(e),
    })
    assert.equal(first, undefined)
    assert.equal(fs.existsSync(target), false)
    assert.equal(fs.readFileSync(expectedBase, 'utf8'), 'earlier-backup')
    assert.equal(warnings.length, 1)
    assert.equal(warnings[0].kind, 'corrupt_zero_filled')
    assert.equal(warnings[0].action, 'quarantined')
    assert.ok(warnings[0].quarantinePath?.startsWith(`${expectedBase}.`))
    assert.equal(fs.readFileSync(warnings[0].quarantinePath!, 'utf8').length, 128)

    // Sync quarantine with embedded NUL byte
    const syncTarget = path.join(dir, 'checkpoint.json')
    await fsp.writeFile(syncTarget, Buffer.from('{"a":1}\0', 'utf8'))
    const syncWarnings: DurableReadCorruptionEvent[] = []
    const second = readJsonDurableSync(syncTarget, {
      onCorrupt: 'quarantine',
      quarantineNow: () => fixedNow,
      onWarning: e => syncWarnings.push(e),
    })
    assert.equal(second, undefined)
    assert.equal(fs.existsSync(syncTarget), false)
    assert.equal(syncWarnings[0].kind, 'corrupt_zero_filled')
    assert.equal(syncWarnings[0].action, 'quarantined')
    assert.equal(syncWarnings[0].quarantinePath, `${syncTarget}.corrupt.20270101T063000Z`)
  })
})

describe('StorageWarningCollector and path sanitization', () => {
  it('sanitizes relative paths, deduplicates by path, bounds to maxEntries, and omits empty health field', () => {
    const dataDir = path.join(os.tmpdir(), 'crabot-data-root')
    assert.equal(
      sanitizeRelativeStoragePath(path.join(dataDir, 'agent', 'bg-entities', 'registry.json'), dataDir),
      'agent/bg-entities/registry.json',
    )
    assert.equal(
      sanitizeRelativeStoragePath(path.join(os.tmpdir(), 'elsewhere', 'secret-name.json'), dataDir),
      '<external>/secret-name.json',
    )

    const collector = new StorageWarningCollector({ moduleId: 'crabot-agent', dataDir, maxEntries: 3 })
    assert.deepEqual(collector.toHealthField(), {})

    for (let i = 1; i <= 4; i++) {
      collector.record({
        filePath: path.join(dataDir, 'agent', `f${i}.json`),
        kind: 'corrupt_zero_filled',
        action: 'quarantined',
        quarantinePath: path.join(dataDir, 'agent', `f${i}.json.corrupt.20270101T000000Z`),
        message: 'corrupt',
        recordedAt: `2027-01-01T00:00:0${i}.000Z`,
      })
    }
    // Dedup existing path f2
    collector.record({
      filePath: path.join(dataDir, 'agent', 'f2.json'),
      kind: 'corrupt_json',
      action: 'failed_closed',
      message: 'corrupt again',
      recordedAt: '2027-01-01T00:00:09.000Z',
    })

    const listed = collector.list()
    assert.deepEqual(listed.map(item => item.path), ['agent/f3.json', 'agent/f4.json', 'agent/f2.json'])
    assert.equal(listed[2].kind, 'corrupt_json')
    assert.equal(listed[2].action, 'failed_closed')
    assert.equal(listed[2].quarantine_path, undefined)
    assert.ok(listed.every(isStorageCorruptionWarning))
    assert.deepEqual(collector.toHealthField(), { storage_warnings: listed })
  })
})
