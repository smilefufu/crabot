import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { isExecutionProtectionStatus } from 'crabot-shared'
import { unpreparedUserSandbox } from './user-sandbox-startup.js'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function installation(scope: 'user' | 'system') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-user-sandbox-startup-'))
  directories.push(root)
  const coreId = 'a'.repeat(64)
  const core = path.join(root, 'releases', coreId)
  fs.mkdirSync(core, { recursive: true })
  fs.writeFileSync(path.join(root, 'cli-installation.json'), JSON.stringify({
    schema_version: 1, scope, launcher_sha256: 'b'.repeat(64),
  }))
  fs.writeFileSync(path.join(root, 'current-core'), coreId + '\n')
  fs.writeFileSync(path.join(core, 'core-release.json'), JSON.stringify({
    schema_version: 1, inventory_sha256: coreId, version: '1.2.3',
  }))
  return { root, core }
}

it('shows the default protected user policy and refuses work before the backend is prepared', async () => {
  const { core } = installation('user')
  const protection = unpreparedUserSandbox(core)
  expect(protection).toBeDefined()
  const report = await protection!.observe()
  expect(isExecutionProtectionStatus(report)).toBe(true)
  expect(report).toMatchObject({
    deployment_mode: 'user', state: 'not_ready', reason_codes: ['PROFILE_UNQUALIFIED'], core_version: '1.2.3',
    user_sandbox: { platform: process.platform, desired_policy: 'enabled', running_policy: 'enabled',
      settings_revision: 0, owner_verification: 'unavailable' },
  })
  await expect(protection!.assertReady()).rejects.toThrow('默认沙盒暂未就绪')
})

it('keeps the user policy separate from system installations and developer trees', () => {
  const { root, core } = installation('system')
  expect(unpreparedUserSandbox(core)).toBeUndefined()
  expect(unpreparedUserSandbox(root)).toBeUndefined()
})

it('refuses to derive a running policy from a stale or unselected user release', () => {
  const { root, core } = installation('user')
  fs.writeFileSync(path.join(root, 'current-core'), 'c'.repeat(64) + '\n')
  expect(() => unpreparedUserSandbox(core)).toThrow('不是当前版本')
})
