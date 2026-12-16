import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { stageMacMxcPayload } from '../macos-mxc-payload.mjs'

const repo = fileURLToPath(new URL('../../../', import.meta.url))
const relative = 'crabot-native/vendor/mxc/1.2.0/darwin-arm64'
async function temporary(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-mac-seatbelt-release-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  return root
}

test('stages the pinned Microsoft ARM64 executor, process-owner library and license', async t => {
  const output = await temporary(t)
  await stageMacMxcPayload(repo, output)
  const staged = path.join(output, relative)
  assert.deepEqual((await fs.readdir(staged)).sort(), ['LICENSE.md', 'libmxc_ffi.dylib', 'mxc-exec-mac'])
  const file = await fs.readFile(path.join(staged, 'mxc-exec-mac'))
  assert.equal(file.length, 4780928)
  assert.equal(createHash('sha256').update(file).digest('hex'), '6151d6c9ef6d690d7d0602009c14a21ff0316e4feb7cdb595c89fdd03cce1af9')
  const library = await fs.readFile(path.join(staged, 'libmxc_ffi.dylib'))
  assert.equal(library.length, 5884944)
  assert.equal(createHash('sha256').update(library).digest('hex'), '023649578b4ad08b60e76eccc84aa0c9c35e742540c67317b2c97deb94df6f12')
  await assert.rejects(stageMacMxcPayload(repo, output))
})

test('a correctly-sized changed executable cannot be staged from a user-controlled tree', async t => {
  const root = await temporary(t)
  const source = path.join(root, 'source'), input = path.join(source, relative), output = path.join(root, 'out')
  await fs.mkdir(input, { recursive: true })
  await fs.mkdir(output)
  for (const name of ['LICENSE.md', 'libmxc_ffi.dylib', 'mxc-exec-mac']) await fs.copyFile(path.join(repo, relative, name), path.join(input, name))
  const file = await fs.open(path.join(input, 'mxc-exec-mac'), 'r+')
  try { await file.write(Buffer.alloc(8), 0, 8, 0) } finally { await file.close() }
  await assert.rejects(stageMacMxcPayload(source, output))
  assert.deepEqual(await fs.readdir(output), [])
})
