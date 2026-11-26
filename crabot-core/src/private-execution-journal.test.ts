import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import ts from 'typescript'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

describe.skipIf(process.platform === 'win32')('private execution journal special files', () => {
  it.each(['load', 'write'])('rejects a FIFO without blocking during %s', operation => {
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
      if (operation === 'write') {
        PrivateExecutionJournal.initialize(directory, 'core-test.json', { version: 1 });
        journal = new PrivateExecutionJournal(directory, 'core-test.json', 8192);
        fs.unlinkSync(file);
      }
      execFileSync('/usr/bin/mkfifo', ['-m', '600', file]);
      try {
        if (journal) journal.write({ version: 2 });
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
