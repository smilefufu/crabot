import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'

const source = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8')
const start = source.indexOf('  // Any unfinished removal, in either format')
const branch = source.slice(start, source.indexOf('  const windowsFirstUse =')).replaceAll('import.meta.url', "'fixture-main'")
assert.ok(start > 0 && branch.includes('bootUninstall'), 'the resume branch is found in the application entry')
const selection = JSON.stringify({ version: '1.2.3', gui_id: 'original', core_id: 'original-core' }) + '\n'
// The state itself is read inside the resume entry: any unfinished removal,
// in either format, resumes there instead of starting.
async function run({ present = true, platform = 'win32', pin = selection, failure } = {}) {
  let resumed = 0
  const resume = async () => { resumed++; if (failure) throw failure }
  const result = await vm.runInNewContext(`(async () => {${branch}; return 'first-use' })()`, {
    app: { isPackaged: true }, process: { platform }, pin: pin === null ? undefined : pin, windowsRoot: path.resolve('/fixture/install'), path,
    existsSync: () => present, bootUninstall: resume,
  })
  return { result, resumed }
}
test('the Windows GUI resumes an unfinished removal before first-use or Core loading, whatever wrote the state', async () => {
  assert.deepEqual(await run({ present: true }), { result: undefined, resumed: 1 })
  assert.deepEqual(await run({ present: true, pin: JSON.stringify({ version: '9.9.9', gui_id: 'reinstalled', core_id: 'another' }) + '\n' }),
    { result: undefined, resumed: 1 }, 'the entry decides from the installation, not from the GUI pin')
})
test('ordinary first use, other platforms and an unverified GUI pin never enter removal', async () => {
  for (const options of [{ present: false }, { platform: 'darwin' }, { platform: 'linux' }, { pin: null }]) {
    assert.deepEqual(await run(options), { result: 'first-use', resumed: 0 })
  }
})
test('a state the resume entry cannot read propagates its own error instead of starting', async () => {
  const failure = Object.assign(new Error('卸载记录无法核验，原程序、用户数据和保护已保留。'), { code: 'CRABOT_DESKTOP_REMOVAL' })
  await assert.rejects(run({ failure }), error => error === failure)
})
