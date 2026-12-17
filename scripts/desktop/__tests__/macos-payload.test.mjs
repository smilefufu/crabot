import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import build from '../../lib/native-build.cjs'
import { stageMacNativeBinaries } from '../macos-payload.mjs'

const macTest = process.platform === 'darwin' ? test : test.skip
const repo = fileURLToPath(new URL('../../../', import.meta.url))

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mac-native-stage-')))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const output = path.join(root, 'stage')
  await fs.mkdir(output)
  for (const name of ['scripts/build-native.mjs', 'scripts/lib/native-build.cjs', 'scripts/lib/native-probe.cjs', 'crabot-native/src']) {
    await fs.cp(path.join(repo, name), path.join(root, name), { recursive: true })
  }
  const source = build.standardDirectory(root)
  await fs.mkdir(source, { recursive: true })
  for (const name of build.nativeFiles()) await fs.writeFile(path.join(source, name), 'sample ' + name, { mode: 0o755 })
  const base = build.nativeSignature(root)
  build.writeNativeReceipt(root, source, base)
  return { root, output, source, run: () => stageMacNativeBinaries(root, output, process.version) }
}

macTest('native packaging only copies the receipt set, excluding stale build artifacts and test state', async t => {
  const { output, source, run } = await fixture(t)
  for (const name of ['disk.raw', 'observer.log']) {
    await fs.writeFile(path.join(source, name), 'stale')
  }
  await fs.symlink('observer.log', path.join(source, 'old-alias'))
  await run()
  const dir = build.standardDirectory(output)
  const files = [...build.nativeFiles(), 'native-build.json']
  assert.deepEqual((await fs.readdir(dir)).sort(), files.sort())
  for (const name of files) assert.deepEqual(await fs.readFile(path.join(dir, name)), await fs.readFile(path.join(source, name)))
  assert.equal(await fs.readFile(path.join(source, 'disk.raw'), 'utf8'), 'stale')
})

for (const fault of ['stale-source', 'base-binary', 'node-version', 'hardlink', 'symlink', 'collision']) {
  macTest('refuses a Mac native build with ' + fault, async t => {
    const { output, source, root, run } = await fixture(t)
    const program = path.join(source, 'crabot')
    if (fault === 'stale-source') await fs.appendFile(path.join(root, 'crabot-native/src/identity.cc'), ' ')
    if (fault === 'base-binary') await fs.appendFile(program, '!')
    if (fault === 'node-version') {
      const file = path.join(source, 'native-build.json')
      const receipt = JSON.parse(await fs.readFile(file))
      await fs.writeFile(file, JSON.stringify({ ...receipt, node: 'v0.0.1' }))
    }
    if (fault === 'hardlink') await fs.link(program, path.join(root, 'alias'))
    if (fault === 'symlink') {
      await fs.rename(program, program + '.kept')
      await fs.symlink(program + '.kept', program)
    }
    const dir = build.standardDirectory(output)
    if (fault === 'collision') {
      await fs.mkdir(dir, { recursive: true })
      await fs.writeFile(path.join(dir, 'crabot'), 'keep')
    }
    await assert.rejects(run())
    if (fault === 'collision') assert.equal(await fs.readFile(path.join(dir, 'crabot'), 'utf8'), 'keep')
  })
}
