import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { proveBootInventory } from '../execution-boot-backend.mjs'

function original() {
  const domain_id = '20000000-0000-4000-8000-000000000001'
  const owner = { instance_id: 'b'.repeat(64), runtime_id: '20000000-0000-4000-8000-000000000002' }
  const sandbox_id = '20000000-0000-4000-8000-000000000003', execution_id = '20000000-0000-4000-8000-000000000004'
  const commitment_id = '20000000-0000-4000-8000-000000000005'
  const domain = { domain_id, owner, sandbox_id, execution_id, commitment_id, state: 'unknown' }
  const image = 'sha256:' + '1'.repeat(64), egress = 'sha256:' + '2'.repeat(64)
  const limits = { parent: 'fixed-work.slice', memory_bytes: 1048576, nano_cpus: 50000000, pids: 8 }
  const plan = { domain_id, owner, execution_id, commitment_id, roles: { work: limits, auxiliary: { ...limits, parent: 'fixed-egress.slice' } },
    request_json: JSON.stringify({ image: { uri: image } }) }
  const labels = { 'crabot.domain_id': domain_id, 'crabot.instance_id': owner.instance_id, 'crabot.runtime_id': owner.runtime_id,
    'crabot.commitment_id': commitment_id, 'opensandbox.io/id': sandbox_id,
    'crabot.plan_sha256': createHash('sha256').update(JSON.stringify(plan) + '\n').digest('hex') }
  const state = { Status: 'exited', Running: false, Pid: 0, Restarting: false, Paused: false, Dead: false }
  const host = { Privileged: false, RestartPolicy: { Name: 'no', MaximumRetryCount: 0 }, CgroupParent: limits.parent,
    Memory: limits.memory_bytes, MemorySwap: limits.memory_bytes, NanoCpus: limits.nano_cpus, PidsLimit: limits.pids }
  const work = { id: 'a'.repeat(64), image, labels, state, host }
  const sidecar = { ...structuredClone(work), id: 'b'.repeat(64), image: egress,
    labels: { ...labels, 'opensandbox.io/egress-sidecar-for': sandbox_id },
    host: { ...host, CgroupParent: plan.roles.auxiliary.parent } }
  return { work, sidecar, domain, plan, prove: (objects, domains = [domain]) => proveBootInventory(objects, domains, () => plan, egress) }
}

test('recognizes original inert objects without touching the unknown domain or its accounting', () => {
  const f = original(), before = structuredClone(f.domain)
  const proof = f.prove([f.sidecar, f.work])
  assert.equal(proof.stopped_objects, 2)
  assert.deepEqual(proof.retained_object_ids, [f.work.id, f.sidecar.id])
  assert.throws(()=>f.prove([f.sidecar]),{code:'CRABOT_EXECUTION_BOOT_UNVERIFIED'})
  const identities=[f.work,f.sidecar].map(({state,...identity})=>identity)
  assert.deepEqual(proveBootInventory([f.sidecar],[f.domain],()=>f.plan,'sha256:'+'2'.repeat(64),false,()=>identities).retained_object_ids,[f.sidecar.id])
  assert.throws(()=>proveBootInventory([{...f.sidecar,id:'c'.repeat(64)}],[f.domain],()=>f.plan,'sha256:'+'2'.repeat(64),false,()=>identities),{code:'CRABOT_EXECUTION_BOOT_UNVERIFIED'})
  assert.deepEqual(f.prove([f.work, f.sidecar]), proof)
  assert.deepEqual(f.domain, before)
})

test('the limited interrupted branch admits only an actual empty object inventory', () => {
  const f = original()
  assert.throws(() => proveBootInventory([f.work], [f.domain], () => f.plan, 'sha256:' + '2'.repeat(64), true),
    { code: 'CRABOT_EXECUTION_BOOT_UNVERIFIED', boot_step: 'backend_images' })
  assert.equal(proveBootInventory([], [f.domain], () => assert.fail('no object requires a plan'), '', true).stopped_objects, 0)
})

for (const [name, update] of [
  ['running process', object => { object.state.Running = true;object.state.Pid = 20 }],
  ['nonzero retained PID', object => { object.state.Pid = 20 }],
  ['restart policy', object => { object.host.RestartPolicy.Name = 'always' }],
  ['foreign plan', object => { object.labels['crabot.plan_sha256'] = 'a'.repeat(64) }],
  ['different sandbox', object => { object.labels['opensandbox.io/id'] = '20000000-0000-4000-8000-000000000099' }],
  ['different cgroup', object => { object.host.CgroupParent = 'other.slice' }],
]) {
  test('rejects an object with ' + name, () => {
    const f = original();update(f.work)
    assert.throws(() => f.prove([f.work]), { code: 'CRABOT_EXECUTION_BOOT_UNVERIFIED', boot_step: 'backend_images' })
  })
}

test('rejects unowned objects and multiple objects in one original role', () => {
  const f = original()
  assert.throws(() => f.prove([f.work], []), { code: 'CRABOT_EXECUTION_BOOT_UNVERIFIED' })
  assert.throws(() => f.prove([f.work, { ...f.work, id: 'c'.repeat(64) }]), { code: 'CRABOT_EXECUTION_BOOT_UNVERIFIED' })
})
