import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecutionDomainDeletionSource, readExecutionDeletionObjectIdentity } from './execution-domain-deletion-source.js'
import type { OpenSandboxExecutionPlan, OpenSandboxCreateReceipt, OpenSandboxCreationRecord } from './execution-opensandbox-types.js'
import type { ExecutionDomainRecord } from './execution-domain-types.js'

const roots: string[] = []
afterEach(() => { vi.restoreAllMocks();for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }) })
function fixture() {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-deletion-source-')))
  fs.chmodSync(directory, 0o700);roots.push(directory)
  const owner = { instance_id: 'a'.repeat(64), runtime_id: 'runtime' }
  const record: ExecutionDomainRecord = { domain_id: '11111111-1111-4111-8111-111111111111', owner,
    execution_id: 'git', commitment_id: 'commit', sandbox_id: '22222222-2222-4222-8222-222222222222', state: 'stopping', stop_requested: true }
  const role = (name: string) => ({ parent: name + '.slice', cgroup_path: '/crabot.slice/' + name + '.slice', memory_bytes: 1048576, nano_cpus: 100000000, pids: 24 })
  const plan: OpenSandboxExecutionPlan = { version: 1, domain_id: record.domain_id, owner, execution_id: record.execution_id,
    commitment_id: record.commitment_id, workload_uid: 62179, workload_gid: 62180,
    roles: { work: role('work'), auxiliary: role('auxiliary') }, request_json: JSON.stringify({ image: { uri: 'sha256:' + '1'.repeat(64) }, env: { SECRET: 'not-for-source' } }) }
  const creation: Extract<OpenSandboxCreationRecord, { version: 2 }> = { version: 2, domain_id: record.domain_id, owner,
    execution_id: record.execution_id, commitment_id: record.commitment_id, phase: 'dispatching',
    plan_sha256: createHash('sha256').update(JSON.stringify(plan) + '\n').digest('hex'),
    backend: { boot_id: '33333333-3333-4333-8333-333333333333', core_id: 'b'.repeat(64), server_pid: 123, server_start_ticks: '456' } }
  const { phase: _, ...identity } = creation
  const receipt: OpenSandboxCreateReceipt = { ...identity, version: 1, state: 'created', sandbox_id: record.sandbox_id!, reason_code: null }
  const objects = ['work', 'auxiliary'].map((role, i) => ({ Id: String(i + 3).repeat(64), Image: 'sha256:' + String(i + 1).repeat(64),
    Config: { User: i ? '' : '62179:62180', Env: ['SECRET=not-for-source'], Labels: { 'crabot.domain_id': record.domain_id,
      'crabot.instance_id': owner.instance_id, 'crabot.runtime_id': owner.runtime_id, 'crabot.commitment_id': record.commitment_id,
      'crabot.plan_sha256': creation.plan_sha256, [i ? 'opensandbox.io/egress-sidecar-for' : 'opensandbox.io/id']: record.sandbox_id, ignored: 'not-for-source' } },
    State: { Running: true, Pid: 123 + i }, HostConfig: { Privileged: false, CgroupParent: plan.roles[role as 'work' | 'auxiliary'].parent,
      Memory: 1048576, MemorySwap: 1048576, NanoCpus: 100000000, PidsLimit: 24, RestartPolicy: { Name: 'no', MaximumRetryCount: 0 } } }))
  let current = true
  const assertCurrent = vi.fn(() => { if (!current) throw Error('stale writer') })
  const open = () => new ExecutionDomainDeletionSource(directory, record, plan, creation, receipt, assertCurrent)
  const file = path.join(directory, 'deletion-source-' + record.domain_id + '.json')
  return { directory, record, plan, creation, receipt, objects, assertCurrent, open, file, expire: () => { current = false } }
}

describe.skipIf(process.platform === 'win32')('original backend deletion source', () => {
  it('publishes two exact verified identities once, without tokens or runtime exit claims', () => {
    const f = fixture(), source = f.open();expect(source.read()).toBeNull()
    const saved = source.capture(f.objects), bytes = fs.readFileSync(f.file), inode = fs.statSync(f.file).ino
    expect(saved.objects).toEqual(f.objects.map(readExecutionDeletionObjectIdentity))
    expect(bytes.toString()).not.toContain('not-for-source');expect(bytes.toString()).not.toContain('Running')
    expect(bytes.length).toBeLessThan(16384);expect(fs.statSync(f.file).mode & 0o777).toBe(0o600)
    expect(f.open().capture([...f.objects].reverse())).toEqual(saved)
    expect(fs.readFileSync(f.file)).toEqual(bytes);expect(fs.statSync(f.file).ino).toBe(inode)
  })

  it.each(['not-stopping', 'one-object', 'duplicate', 'wrong-label', 'wrong-user', 'wrong-limit', 'restart', 'wrong-image', 'stale'] as const)(
    'does not publish an unverified %s', problem => {
      const f = fixture()
      if (problem === 'not-stopping') f.record.stop_requested = false
      if (problem === 'one-object') f.objects.pop()
      if (problem === 'duplicate') f.objects[1] = f.objects[0]
      if (problem === 'wrong-label') f.objects[0].Config.Labels['crabot.instance_id'] = 'c'.repeat(64)
      if (problem === 'wrong-user') f.objects[0].Config.User = '0:0'
      if (problem === 'wrong-limit') f.objects[0].HostConfig.Memory++
      if (problem === 'restart') f.objects[0].HostConfig.RestartPolicy.Name = 'always'
      if (problem === 'wrong-image') f.objects[0].Image = 'sha256:' + '9'.repeat(64)
      if (problem === 'stale') f.expire()
      expect(() => f.open().capture(f.objects)).toThrow();expect(fs.existsSync(f.file)).toBe(false)
    })

  it('never fills missing original identities from a later partial inventory', () => {
    const f = fixture();expect(() => f.open().capture(f.objects.slice(0, 1))).toThrow()
    const saved = f.open().capture(f.objects)
    expect(f.open().capture(f.objects.slice(0, 1))).toEqual(saved)
    expect(f.open().capture([])).toEqual(saved)
    const stranger = structuredClone(f.objects[0]);stranger.Id = '9'.repeat(64)
    expect(() => f.open().capture([stranger])).toThrow()
  })

  it('holds the original bytes after confirmation loss and confirms them before reuse', () => {
    const f = fixture(), sync = fs.fsyncSync
    let calls = 0
    vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => { if (++calls === 2) throw Error('confirmation lost');sync(fd) })
    expect(() => f.open().capture(f.objects)).toThrow('confirmation lost')
    const bytes = fs.readFileSync(f.file);vi.restoreAllMocks()
    expect(f.open().capture(f.objects)).toMatchObject({ domain_id: f.record.domain_id })
    expect(fs.readFileSync(f.file)).toEqual(bytes)
  })

  it('never promotes an interrupted unpublished scratch record into deletion authority',()=>{
    const f=fixture();fs.writeFileSync(f.file+'.tmp','unfinished',{mode:0o600})
    expect(f.open().read()).toBeNull();expect(fs.existsSync(f.file)).toBe(false)
    expect(()=>f.open().capture([])).toThrow()
    expect(f.open().capture(f.objects).objects).toHaveLength(2)
  })

  it('rejects replacement, conflicting receipt, and symlink records without overwriting them', () => {
    const f = fixture(), source = f.open();source.capture(f.objects)
    const bytes = fs.readFileSync(f.file);fs.unlinkSync(f.file);fs.writeFileSync(f.file, bytes, { mode: 0o600 })
    expect(() => source.read()).toThrow()
    f.receipt.sandbox_id = '44444444-4444-4444-8444-444444444444'
    expect(() => f.open().read()).toThrow();expect(fs.readFileSync(f.file)).toEqual(bytes)
    fs.unlinkSync(f.file);fs.symlinkSync(path.join(f.directory, 'absent'), f.file)
    expect(() => f.open()).toThrow()
  })
})
