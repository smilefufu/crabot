import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import ts from 'typescript'
import { createHash } from 'node:crypto'
import { PrivateExecutionJournal } from './private-execution-journal.js'

const directories: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

describe.skipIf(process.platform === 'win32')('fixed domain-GC instance filenames', () => {
  it('accepts the exact SHA-256 instance filename including a leading digit', () => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-journal-instance-')))
    directories.push(directory);fs.chmodSync(directory, 0o700)
    const file = '0'.repeat(64) + '.json'
    PrivateExecutionJournal.initialize(directory, file, { version: 1 })
    const journal = new PrivateExecutionJournal(directory, file, 8192)
    journal.write({ version: 2 });journal.remove()
    expect(fs.readdirSync(directory)).toEqual([])
  })

  it.each(['0.json', '0'.repeat(63) + '.json', '0'.repeat(65) + '.json', '../' + '0'.repeat(64) + '.json', 'a/b.json'])(
    'rejects an arbitrary or non-exact hash filename: %s', file => {
      expect(() => PrivateExecutionJournal.initialize('/unused', file, {})).toThrow('Execution journal filename must be fixed')
    })
})

describe.skipIf(process.platform === 'win32')('private execution journal special files', () => {
  it.each(['load', 'write', 'republish'])('rejects a FIFO without blocking during %s', operation => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-journal-fifo-')))
    directories.push(directory);fs.chmodSync(directory, 0o700)
    const module = path.join(directory, 'journal.cjs'), file = path.join(directory, 'core-test.json')
    const source = fs.readFileSync(new URL('./private-execution-journal.ts', import.meta.url), 'utf8')
    fs.writeFileSync(module, ts.transpileModule(source, { compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true,
    } }).outputText, { mode: 0o600 })
    const child = `
      const fs = require('node:fs'), { execFileSync } = require('node:child_process');
      const { PrivateExecutionJournal } = require(process.argv[1]);
      const directory = process.argv[2], file = process.argv[3], operation = process.argv[4];
      let journal;
      if (operation !== 'load') {
        PrivateExecutionJournal.initialize(directory, 'core-test.json', { version: 1 });
        journal = new PrivateExecutionJournal(directory, 'core-test.json', 8192);
        fs.unlinkSync(file);
      }
      execFileSync('/usr/bin/mkfifo', ['-m', '600', file]);
      try {
        if (operation === 'republish') journal.republish();
        else if (journal) journal.write({ version: 2 });
        else new PrivateExecutionJournal(directory, 'core-test.json', 8192);
        process.exitCode = 2;
      } catch (error) {
        if (error.message !== 'Execution journal record is not private or exceeds its byte limit') throw error;
        process.stdout.write('special-file-rejected');
      }
    `
    const result = spawnSync(process.execPath, ['-e', child, module, directory, file, operation], {
      timeout: 2000, encoding: 'utf8', maxBuffer: 8192,
    })
    expect(result.error).toBeUndefined()
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe('special-file-rejected')
    expect(fs.lstatSync(file).isFIFO()).toBe(true)
    expect(fs.readdirSync(directory).sort()).toEqual(['core-test.json', 'journal.cjs'])
  })
})

describe.skipIf(process.platform === 'win32')('private execution journal original bytes', () => {
  function fixture() {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-journal-bytes-')))
    directories.push(directory);fs.chmodSync(directory, 0o700)
    const file = path.join(directory, 'slot-result-test.json'), bytes = Buffer.from(' { "z":2,\n "a": 1 } ')
    fs.writeFileSync(file, bytes, { mode: 0o600 })
    return { directory, file, bytes, journal: new PrivateExecutionJournal(directory, 'slot-result-test.json', 128) }
  }

  it('replaces the inode while preserving original bytes, digest, owner and mode, then retains ordinary write semantics', () => {
    const f = fixture(), original = fs.statSync(f.file), digest = createHash('sha256').update(f.bytes).digest('hex')
    f.journal.republish()
    expect(fs.readFileSync(f.file)).toEqual(f.bytes)
    expect(createHash('sha256').update(fs.readFileSync(f.file)).digest('hex')).toBe(digest)
    const after = fs.statSync(f.file)
    expect(after.ino).not.toBe(original.ino);expect(after.uid).toBe(original.uid);expect(after.mode & 0o777).toBe(0o600)
    expect(after.nlink).toBe(1);expect(fs.readdirSync(f.directory)).toEqual(['slot-result-test.json'])
    f.journal.write({ next: true });expect(fs.readFileSync(f.file, 'utf8')).toBe('{"next":true}\n')
  })

  it.each(['changed', 'symlink', 'hardlink', 'public', 'oversize'] as const)('refuses %s before replacing the original record', mode => {
    const f = fixture()
    if (mode === 'changed') fs.writeFileSync(f.file, '{"z":3,"a":1}')
    if (mode === 'symlink') { fs.renameSync(f.file, f.file + '.original');fs.symlinkSync(f.file + '.original', f.file) }
    if (mode === 'hardlink') fs.linkSync(f.file, f.file + '.link')
    if (mode === 'public') fs.chmodSync(f.file, 0o644)
    if (mode === 'oversize') fs.writeFileSync(f.file, ' '.repeat(129))
    const info = fs.lstatSync(f.file), names = fs.readdirSync(f.directory)
    expect(() => f.journal.republish()).toThrow()
    expect(fs.lstatSync(f.file).ino).toBe(info.ino);expect(fs.readdirSync(f.directory)).toEqual(names)
  })

  it.each(['partial-write', 'file-fsync', 'rename', 'directory-fsync'] as const)('reports %s without confirming publication and permits exact recovery', mode => {
    const f = fixture(), inode = fs.statSync(f.file).ino
    if (mode === 'partial-write') {
      const write = fs.writeFileSync
      vi.spyOn(fs, 'writeFileSync').mockImplementationOnce((file) => { write(file, '{');throw new Error('partial-write') })
    }
    if (mode === 'file-fsync') vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => { throw new Error(mode) })
    if (mode === 'rename') vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error(mode) })
    if (mode === 'directory-fsync') {
      const sync = fs.fsyncSync
      vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => { if (fs.fstatSync(fd).isDirectory()) throw new Error(mode);sync(fd) })
    }
    expect(() => f.journal.republish()).toThrow(mode)
    expect(fs.readFileSync(f.file)).toEqual(f.bytes)
    if (mode !== 'directory-fsync') expect(fs.statSync(f.file).ino).toBe(inode)
    expect(fs.readdirSync(f.directory)).toEqual(['slot-result-test.json'])
    vi.restoreAllMocks()
    new PrivateExecutionJournal(f.directory, 'slot-result-test.json', 128).republish()
    expect(fs.readFileSync(f.file)).toEqual(f.bytes)
  })
})
