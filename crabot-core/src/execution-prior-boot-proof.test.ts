import { describe, expect, it } from 'vitest'
import { hasExecutionInstanceProvisionShape, type ExecutionInstanceProvision, type ExecutionInstancePriorBootSettlement } from './execution-platform-state-types.js'

function fixture() {
  const boot = '11111111-1111-4111-8111-111111111111'
  const provision: ExecutionInstanceProvision = { version: 1, operation_id: '22222222-2222-4222-8222-222222222222', uid: 62179,
    instance_id: 'a'.repeat(64), binding_sha256: 'b'.repeat(64), profile_sha256: 'c'.repeat(64), phase: 'prepared' }
  const proof: ExecutionInstancePriorBootSettlement = { version: 1, operation_id: '33333333-3333-4333-8333-333333333333',
    binding: { boot_id: boot, core_id: 'd'.repeat(64), profile_sha256: 'e'.repeat(64) }, boot_operation_id: '44444444-4444-4444-8444-444444444444',
    source_boot_id: '55555555-5555-4555-8555-555555555555', source_sha256: '1'.repeat(64), intent_sha256: '2'.repeat(64),
    native_exit_sha256: '3'.repeat(64), objects_exit_sha256: '4'.repeat(64), original_core: { version: 1,
      baseline_id: '66666666-6666-4666-8666-666666666666', instance_id: provision.instance_id, uid: provision.uid, phase: 'idle', launch: null, birth: null } }
  return { provision, proof }
}

describe('bounded per-instance settlement metadata shape', () => {
  it.each([false, true])('keeps old prepared rows and optional upgraded profile=%s', upgraded => {
    const f = fixture()
    if (upgraded) f.provision.prepared_profile_sha256 = 'f'.repeat(64)
    expect(hasExecutionInstanceProvisionShape(f.provision)).toBe(true)
    f.provision.prior_boot_settlement = f.proof
    expect(hasExecutionInstanceProvisionShape(f.provision)).toBe(true)
    expect(f.provision.phase).toBe('prepared')
  })

  it.each(['reserved', 'preparing', 'unknown'] as const)('refuses a settlement on %s provisioning', phase => {
    const f = fixture();f.provision.phase = phase;f.provision.prior_boot_settlement = f.proof
    expect(hasExecutionInstanceProvisionShape(f.provision)).toBe(false)
  })

  it.each(['version', 'extra_key', 'operation', 'boot_operation', 'same_operation', 'same_boot', 'bad_binding', 'source_hash', 'intent_hash',
    'native_hash', 'objects_hash', 'core_uid', 'core_instance', 'core_extra', 'core_phase', 'core_birth', 'missing_proof'] as const)(
    'refuses incomplete or foreign proof metadata: %s', issue => {
      const f = fixture();f.provision.prior_boot_settlement = f.proof
      if (issue === 'version') Object.assign(f.proof, { version: 2 })
      if (issue === 'extra_key') Object.assign(f.proof, { ready: true })
      if (issue === 'operation') f.proof.operation_id = 'bad'
      if (issue === 'boot_operation') f.proof.boot_operation_id = 'bad'
      if (issue === 'same_operation') f.proof.operation_id = f.proof.boot_operation_id
      if (issue === 'same_boot') f.proof.source_boot_id = f.proof.binding.boot_id
      if (issue === 'bad_binding') f.proof.binding.core_id = 'bad'
      if (issue === 'source_hash') f.proof.source_sha256 = 'bad'
      if (issue === 'intent_hash') f.proof.intent_sha256 = 'bad'
      if (issue === 'native_hash') f.proof.native_exit_sha256 = 'bad'
      if (issue === 'objects_hash') f.proof.objects_exit_sha256 = 'bad'
      if (issue === 'core_uid') f.proof.original_core.uid++
      if (issue === 'core_instance') f.proof.original_core.instance_id = '0'.repeat(64)
      if (issue === 'core_extra') Object.assign(f.proof.original_core, { settled: true })
      if (issue === 'core_phase') f.proof.original_core.phase = 'running'
      if (issue === 'core_birth') Object.assign(f.proof.original_core, { birth: {} })
      if (issue === 'missing_proof') f.provision.prior_boot_settlement = undefined
      expect(hasExecutionInstanceProvisionShape(f.provision)).toBe(false)
    })
})
