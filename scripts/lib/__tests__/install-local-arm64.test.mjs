import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const source = await fs.readFile(new URL('../../../install.sh', import.meta.url), 'utf8')
const start = source.indexOf('detect_platform() {'), end = source.indexOf('\n}\n', start) + 3
assert.ok(start >= 0 && end > start)
const detection = source.slice(start, end)
async function detect(t, { local = true, sealed = true, fromSource = false, version = 'latest', arch = 'aarch64' } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-local-arm64-'));t.after(() => fs.rm(root, { recursive: true, force: true }))
  if (sealed) await fs.writeFile(path.join(root, 'core-release.json'), '{}')
  // Architecture detection fixture only. This does not execute the installer or qualify a fake Core.
  const script = 'error(){ printf "%s\\n" "$*" >&2; }; uname(){ case "$1" in -s) echo Linux;; -m) echo "$TEST_ARCH";; esac; };\n'
    + detection + '\ndetect_platform\n'
  return promisify(execFile)('/bin/bash', ['--noprofile', '--norc', '-c', script], { env: { PATH: '/usr/bin:/bin', HOME: root, BASH_ENV: '/dev/null', SOURCE_DIR: root,
    SOURCE_IS_LOCAL: String(local), FROM_SOURCE: String(fromSource), CRABOT_VERSION: version, TEST_ARCH: arch }, timeout: 5000 })
}
test('recognizes a local sealed ARM64 candidate before ordinary package integrity checks', async t => {
  assert.equal((await detect(t)).stdout.trim(), 'linux-arm64')
})
for (const [name, input] of Object.entries({ remote: { local: false }, incomplete: { sealed: false }, source: { fromSource: true },
  published_version: { version: 'v2026.11.18.1' } })) test('keeps the unpublished ARM64 refusal for ' + name, async t => {
  await assert.rejects(detect(t, input), error => error.code === 1 && /no native package is published/.test(error.stderr))
})
test('ordinary Linux x64 detection keeps its original behavior', async t => {
  assert.equal((await detect(t, { local: false, sealed: false, arch: 'x86_64' })).stdout.trim(), 'linux-x64')
})
