import test from 'node:test'
import assert from 'node:assert/strict'
import { executionInstallObjectCounts } from '../system-execution-prepare.mjs'

test('installation capacity covers observed fixed services plus the required conservative reserve', () => {
  const counts = executionInstallObjectCounts(198, 99, 2)
  for (const [role, visible, reserve] of [['platform', 7, 1987], ['infrastructure', 3, 201], ['helpers', 0, 2]]) {
    assert.ok(visible + reserve <= counts[role], role)
  }
  assert.deepEqual(counts, { platform: 3976, infrastructure: 402, helpers: 4 })
})

test('one complete generation and all possible new objects fit while the bound remains finite', () => {
  const counts = executionInstallObjectCounts(198, 99, 2)
  assert.equal(2 + 1987 + 1987, counts.platform)
  assert.equal(201 + 201, counts.infrastructure)
  assert.equal(2 + 2, counts.helpers)
  assert.deepEqual(executionInstallObjectCounts(1, 1, 1), { platform: 38, infrastructure: 8, helpers: 2 })
})
