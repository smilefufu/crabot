import path from 'node:path'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'
import { validOpenSandboxCreationBinding } from './execution-opensandbox-creation.js'
import { ExecutionPlatformRecordFile } from './execution-platform-record-file.js'
import { verifyPrivateExecutionJournalDirectory } from './private-execution-journal.js'
import type { ExecutionDomainRecord } from './execution-domain-types.js'
import type { OpenSandboxCreateReceipt, OpenSandboxCreationRecord, OpenSandboxExecutionPlan } from './execution-opensandbox-types.js'

type Creation = Extract<OpenSandboxCreationRecord, { version: 2 }>
const unknown = (): never => { throw new ExecutionControlError('OUTCOME_UNKNOWN') }
const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value) + '\n').digest('hex')
const keys = (value: unknown, expected: string) => !!value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join(',') === expected
const labelNames = ['crabot.domain_id', 'crabot.plan_sha256', 'crabot.instance_id', 'crabot.runtime_id', 'crabot.commitment_id',
  'opensandbox.io/id', 'opensandbox.io/egress-sidecar-for'] as const

/** Static whitelist only: no environment, token, runtime state or exit assertion. */
export function readExecutionDeletionObjectIdentity(value: unknown) {
  const object = value as { Id?: unknown; Config?: { Labels?: Record<string, unknown>; User?: unknown };
    HostConfig?: Record<string, unknown> & { RestartPolicy?: { Name?: unknown; MaximumRetryCount?: unknown } }; Image?: unknown } | null
  const labels = object?.Config?.Labels, host = object?.HostConfig
  if (!object || !hash(object.Id) || !labels || typeof object.Config?.User !== 'string' || !host?.RestartPolicy) return unknown()
  return { id: object.Id, user: object.Config.User,
    labels: Object.fromEntries(labelNames.filter(key => labels[key] !== undefined).map(key => [key, labels[key]])),
    host: { Privileged: host.Privileged, CgroupParent: host.CgroupParent, Memory: host.Memory,
      MemorySwap: host.MemorySwap, NanoCpus: host.NanoCpus, PidsLimit: host.PidsLimit,
      RestartPolicy: { Name: host.RestartPolicy.Name, MaximumRetryCount: host.RestartPolicy.MaximumRetryCount } }, image: object.Image }
}
export type ExecutionDeletionObjectIdentity = ReturnType<typeof readExecutionDeletionObjectIdentity>
export interface ExecutionDomainDeletionRecord {
  version: 1
  domain_id: string
  owner: ExecutionDomainRecord['owner']
  execution_id: string
  commitment_id: string
  plan_sha256: string
  create_receipt_sha256: string
  backend: Creation['backend']
  sandbox_id: string
  objects: ExecutionDeletionObjectIdentity[]
}

export function verifyExecutionDeletionObjectIdentity(object: ExecutionDeletionObjectIdentity, plan: OpenSandboxExecutionPlan,
  sandbox: string, egressImage?: string): 'work' | 'auxiliary' {
  if (!keys(object, 'host,id,image,labels,user') || !hash(object.id) || typeof object.user !== 'string' || !object.labels
    || Object.keys(object.labels).some(key => !(labelNames as readonly string[]).includes(key))
    || !keys(object.host, 'CgroupParent,Memory,MemorySwap,NanoCpus,PidsLimit,Privileged,RestartPolicy')
    || !keys(object.host.RestartPolicy, 'MaximumRetryCount,Name')) return unknown()
  const labels = object.labels, auxiliary = labels['opensandbox.io/egress-sidecar-for'], role = auxiliary ? 'auxiliary' : 'work'
  const limit = plan.roles[role], host = object.host
  if ((auxiliary ?? labels['opensandbox.io/id']) !== sandbox || labels['crabot.domain_id'] !== plan.domain_id
    || labels['crabot.plan_sha256'] !== digest(plan) || labels['crabot.instance_id'] !== plan.owner.instance_id
    || labels['crabot.runtime_id'] !== plan.owner.runtime_id || labels['crabot.commitment_id'] !== plan.commitment_id
    || !auxiliary && object.user !== plan.workload_uid + ':' + plan.workload_gid
    || typeof object.image !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(object.image)
    || object.image !== (auxiliary ? egressImage ?? object.image : JSON.parse(plan.request_json).image?.uri)
    || host.Privileged !== false || !['', 'no'].includes(host.RestartPolicy.Name as string) || host.RestartPolicy.MaximumRetryCount !== 0
    || host.CgroupParent !== limit.parent || host.Memory !== limit.memory_bytes || host.MemorySwap !== limit.memory_bytes
    || host.NanoCpus !== limit.nano_cpus || host.PidsLimit !== limit.pids) return unknown()
  return role
}

/** Immutable pre-delete provenance, never a Native exit or capacity-return proof. */
export class ExecutionDomainDeletionSource {
  private readonly file: ExecutionPlatformRecordFile<ExecutionDomainDeletionRecord>
  constructor(directory: string, private readonly record: ExecutionDomainRecord, private readonly plan: OpenSandboxExecutionPlan,
    private readonly creation: Creation, private readonly receipt: OpenSandboxCreateReceipt | null, private readonly assertCurrent: () => void,
    private readonly egressImage?: string) {
    assertCurrent();verifyPrivateExecutionJournalDirectory(directory)
    if (!controlUuid(record.domain_id)) unknown()
    const name = path.join(directory, 'deletion-source-' + record.domain_id + '.json')
    // Never promote unpublished scratch bytes; recovery only closes this fixed original publication.
    this.file = new ExecutionPlatformRecordFile(name, 16384, assertCurrent, value => this.decode(value), unknown, true)
  }

  read(): ExecutionDomainDeletionRecord | null { this.assertCurrent();return this.file.confirmDurable() }

  capture(objects: readonly unknown[]): ExecutionDomainDeletionRecord {
    this.assertCurrent()
    if (!this.record.stop_requested || this.creation.phase !== 'dispatching' || this.receipt?.state !== 'created') return unknown()
    const actual = objects.map(readExecutionDeletionObjectIdentity).sort((a, b) => a.id.localeCompare(b.id))
    if (actual.length > 2 || new Set(actual.map(row => row.id)).size !== actual.length) return unknown()
    for (const object of actual) verifyExecutionDeletionObjectIdentity(object, this.plan, this.receipt.sandbox_id, this.egressImage)
    const previous = this.read()
    if (previous) {
      if (actual.some(object => !previous.objects.some(original => isDeepStrictEqual(original, object)))) return unknown()
      return previous
    }
    if (actual.length !== 2) return unknown()
    const value: ExecutionDomainDeletionRecord = { version: 1, domain_id: this.record.domain_id, owner: { ...this.record.owner },
      execution_id: this.record.execution_id, commitment_id: this.record.commitment_id, plan_sha256: digest(this.plan),
      create_receipt_sha256: digest(this.receipt), backend: { ...this.creation.backend }, sandbox_id: this.receipt.sandbox_id, objects: actual }
    this.file.write(value, original => { if (original !== null) unknown() })
    this.assertCurrent()
    return this.read() ?? unknown()
  }

  private decode(value: ExecutionDomainDeletionRecord): ExecutionDomainDeletionRecord {
    const { record, plan, creation, receipt } = this
    if (!keys(value, 'backend,commitment_id,create_receipt_sha256,domain_id,execution_id,objects,owner,plan_sha256,sandbox_id,version')
      || value.version !== 1 || !record.stop_requested || value.domain_id !== record.domain_id || !isDeepStrictEqual(value.owner, record.owner)
      || value.execution_id !== record.execution_id || value.commitment_id !== record.commitment_id
      || plan.domain_id !== record.domain_id || !isDeepStrictEqual(plan.owner, record.owner) || plan.execution_id !== record.execution_id
      || plan.commitment_id !== record.commitment_id || value.plan_sha256 !== digest(plan) || value.plan_sha256 !== creation.plan_sha256
      || !validOpenSandboxCreationBinding(value.backend) || !isDeepStrictEqual(value.backend, creation.backend)
      || creation.domain_id !== record.domain_id || !isDeepStrictEqual(creation.owner, record.owner)
      || creation.execution_id !== record.execution_id || creation.commitment_id !== record.commitment_id
      || !controlUuid(value.sandbox_id) || value.sandbox_id !== record.sandbox_id || !hash(value.create_receipt_sha256)
      || receipt !== null && (receipt.state !== 'created' || receipt.sandbox_id !== value.sandbox_id || digest(receipt) !== value.create_receipt_sha256
        || receipt.domain_id !== record.domain_id || !isDeepStrictEqual(receipt.owner, record.owner)
        || receipt.execution_id !== record.execution_id || receipt.commitment_id !== record.commitment_id
        || receipt.plan_sha256 !== value.plan_sha256 || !isDeepStrictEqual(receipt.backend, value.backend))
      || !Array.isArray(value.objects) || value.objects.length !== 2 || value.objects[0].id >= value.objects[1].id) return unknown()
    const roles = value.objects.map(object => verifyExecutionDeletionObjectIdentity(object, plan, value.sandbox_id, this.egressImage))
    if (new Set(roles).size !== 2) return unknown()
    return structuredClone(value)
  }
}
