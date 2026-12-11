import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import { executionAccountBinding } from './execution-account-binding.js'
import { linuxUserRegistrationBinding } from './linux-user-installation-record.js'
import type { LinuxUserInstallationRecord } from './linux-user-installation-types.js'

const record: LinuxUserInstallationRecord = { version: 1, installation_id: 'a0000000-0000-4000-8000-000000000001', machine_id: 'b'.repeat(32),
  account: { uid: 1000, gid: 1000, user: 'person', home: '/home/person' }, data_dir: '/srv/person data', core_id: 'c'.repeat(64), source_scope: 'user' }
const account = { ...record.account, data_dir: record.data_dir, port_offset: 100 }

it('preserves the existing System binding bytes and ignores ordinary lifecycle flags', () => {
  const old = createHash('sha256').update(JSON.stringify({ uid: 1000, gid: 1000, user: 'person', home: '/home/person', data_dir: '/srv/person data', port_offset: 100 })).digest('hex')
  expect(executionAccountBinding(account)).toBe(old)
  expect(executionAccountBinding({ ...account, ...{ enabled: false, autostart: true } })).toBe(old)
})

it('keeps original installation identity across qualified Core upgrades and JSON field ordering', () => {
  const original = linuxUserRegistrationBinding(record)
  expect(linuxUserRegistrationBinding({ ...record, core_id: 'd'.repeat(64) })).toBe(original)
  expect(linuxUserRegistrationBinding({ ...record, account: { home: record.account.home, user: record.account.user, gid: record.account.gid, uid: record.account.uid } })).toBe(original)
  expect(executionAccountBinding({ ...account, registration_binding: original })).not.toBe(executionAccountBinding(account))
})

it.each(['installation_id', 'machine_id', 'data_dir', 'source_scope', 'uid', 'gid', 'user', 'home'])('changes the personal binding with original %s', field => {
  const changed = structuredClone(record)
  if (field === 'installation_id') changed.installation_id = 'd0000000-0000-4000-8000-000000000001'
  if (field === 'machine_id') changed.machine_id = 'd'.repeat(32)
  if (field === 'data_dir') changed.data_dir += '-new'
  if (field === 'source_scope') changed.source_scope = 'desktop'
  if (field === 'uid') changed.account.uid++
  if (field === 'gid') changed.account.gid++
  if (field === 'user') changed.account.user += '-new'
  if (field === 'home') changed.account.home += '-new'
  expect(linuxUserRegistrationBinding(changed)).not.toBe(linuxUserRegistrationBinding(record))
})
