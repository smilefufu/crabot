import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyCoreRelease, verifyLinuxUserCoreBase, writeCoreRelease } from '../core-release.mjs'

const relative = 'scripts/execution/org.crabot.user-sandbox.policy'
const source = new URL('../../../' + relative, import.meta.url)

test('the only Polkit action requires fresh owner authentication for a local active user', { skip: process.platform === 'win32' }, () => {
  // ElementTree reads the local action document without fetching the external DTD.
  execFileSync('python3', ['-I', '-B', '-c', `
import sys
from xml.etree import ElementTree as ET
root = ET.parse(sys.argv[1]).getroot()
assert root.tag == 'policyconfig'
actions = root.findall('action')
assert len(actions) == 1 and actions[0].attrib == {'id': 'org.crabot.user-sandbox.disable'}
action = actions[0]
assert not action.findall('annotate'), 'owner authentication cannot imply another action or executable'
defaults = action.findall('defaults')
assert len(defaults) == 1
assert sorted((item.tag, item.text) for item in defaults[0]) == [
    ('allow_active', 'auth_self'), ('allow_any', 'no'), ('allow_inactive', 'no'),
]
lang = '{http://www.w3.org/XML/1998/namespace}lang'
for name in ('description', 'message'):
    text = {item.get(lang): item.text for item in action.findall(name)}
    assert text.get(None) and text.get('zh_CN'), 'missing authentication dialog text'
`, fileURLToPath(source)], { timeout: 5000 })
})

test('the personal Core seal covers the host policy even when the sandbox backend is absent', async t => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'crabot-owner-policy-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const file = path.join(root, relative)
  await fs.mkdir(path.dirname(file), { recursive: true })
  const policy = await fs.readFile(source, 'utf8')
  await fs.writeFile(file, policy)
  for (const manifest of ['package.json', 'product-runtime.json']) {
    await fs.writeFile(path.join(root, manifest), JSON.stringify({ version: '1.2.3' }))
  }
  await fs.writeFile(path.join(root, 'cli.mjs'), '// fixture')
  await writeCoreRelease(root, { schema_version: 1, platform: 'linux', arch: process.arch,
    version: '1.2.3', commit: '1'.repeat(40), source_dirty: false })
  const full = await verifyCoreRelease(root, { platform: 'linux' })
  assert.deepEqual(await verifyLinuxUserCoreBase(root), full)
  const inventory = JSON.parse(await fs.readFile(path.join(root, 'core-files.json'), 'utf8'))
  assert.equal(inventory.files[relative].sha256, createHash('sha256').update(policy).digest('hex'))
  await fs.writeFile(file, policy.replace('auth_self', 'yes      '))
  await assert.rejects(verifyLinuxUserCoreBase(root), { code: 'CRABOT_CORE_INTEGRITY' })
  await fs.unlink(file)
  await assert.rejects(verifyLinuxUserCoreBase(root), { code: 'CRABOT_CORE_INTEGRITY' })
})
