import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import { executionAccountBinding } from './execution-account-binding.js'

const account = { uid: 1000, gid: 1000, user: 'person', home: '/home/person', data_dir: '/srv/person data', port_offset: 100 }

it('preserves the existing System binding bytes and ignores ordinary lifecycle flags', () => {
  const old = createHash('sha256').update(JSON.stringify({ uid: 1000, gid: 1000, user: 'person', home: '/home/person', data_dir: '/srv/person data', port_offset: 100 })).digest('hex')
  expect(executionAccountBinding(account)).toBe(old)
  expect(executionAccountBinding({ ...account, ...{ enabled: false, autostart: true } })).toBe(old)
})
