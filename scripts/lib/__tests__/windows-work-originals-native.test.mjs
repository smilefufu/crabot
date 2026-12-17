import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'

const require = createRequire(import.meta.url)
const source = process.env.CRABOT_JOB_TEST_CORE_ROOT || path.resolve(import.meta.dirname, '../../..')
const windows = { skip: process.platform !== 'win32' || !require(path.join(source, 'scripts/lib/process-identity.cjs')).openWindowsWorkJournal }
test('Windows original quota journal has one private writer and never creates a missing published file', windows, t => {
  const n = require(path.join(source, 'scripts', 'lib', 'process-identity.cjs'))
  assert.equal(typeof n.openWindowsWorkJournal, 'function')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-work-account-'))
  let pin, handle, database
  t.after(() => {
    try { database?.close() } finally {
      try { if (handle) n.closeWindowsWorkJournal(handle) } finally {
        try { if (pin) n.releaseDirectoryPin(pin) } finally { fs.rmSync(root, { recursive: true, force: true }) }
      }
    }
  })
  const dir = path.join(root, 'work-quotas')
  n.createPrivateDirectory(dir)
  pin = n.pinDirectory(dir)
  assert.throws(() => n.openWindowsWorkJournal(pin, '0:' + '0'.repeat(32)))
  assert.equal(fs.existsSync(path.join(dir, 'work.sqlite')), false)
  const own = handle = n.openWindowsWorkJournal(pin, 'create')
  const facts = n.inspectWindowsWorkJournal(own)
  assert.match(facts.file_id, /^\d+:[a-f0-9]{32}$/)
  assert.match(facts.owner, /^S-1-/)
  assert.equal(facts.directory_id, n.inspectDirectoryFileId(dir))
  assert.equal(facts.parent_id, n.inspectDirectoryFileId(root))
  assert.equal(facts.bytes, 0)
  assert.throws(() => n.openWindowsWorkJournal(pin, facts.file_id))
  assert.throws(() => n.openWindowsWorkJournal(pin, 'create'))
  const file = path.join(dir, 'work.sqlite')
  database = new DatabaseSync(file)
  database.exec('PRAGMA synchronous=EXTRA;CREATE TABLE original(n INTEGER); INSERT INTO original VALUES(17);')
  database.close()
  database = undefined
  assert.ok(n.inspectWindowsWorkJournal(own).bytes > 0)
  assert.throws(() => fs.renameSync(file, path.join(dir, 'replaced')))
  n.closeWindowsWorkJournal(own)
  handle = undefined
  assert.throws(() => n.inspectWindowsWorkJournal(own))
  const again = handle = n.openWindowsWorkJournal(pin, facts.file_id)
  assert.equal(n.inspectWindowsWorkJournal(again).file_id, facts.file_id)
  n.closeWindowsWorkJournal(again)
  handle = undefined
  fs.renameSync(file, path.join(dir, 'prior'))
  const replacement = handle = n.openWindowsWorkJournal(pin, 'create')
  assert.notEqual(n.inspectWindowsWorkJournal(replacement).file_id, facts.file_id)
  n.closeWindowsWorkJournal(replacement)
  handle = undefined
  assert.throws(() => n.openWindowsWorkJournal(pin, facts.file_id))
  fs.unlinkSync(file)
  assert.throws(() => n.openWindowsWorkJournal(pin, facts.file_id))
  assert.equal(fs.existsSync(file), false)
})
