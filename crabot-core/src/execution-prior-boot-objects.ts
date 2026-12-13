import { createHash } from 'node:crypto'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'
import { ExecutionDomainDeletionSource, type ExecutionDomainDeletionRecord } from './execution-domain-deletion-source.js'
import { OpenSandboxCreationJournal } from './execution-opensandbox-creation.js'
import { PrivateExecutionJournal } from './private-execution-journal.js'
import { assertExecutionInstallBinding } from './execution-platform-install.js'
import { linuxExecutionDomainLimit } from './execution-linux-observer.js'
import type { ExecutionBootContext } from './execution-platform-boot.js'
import type { ExecutionBackendRoleLimit, OpenSandboxCreateReceipt, OpenSandboxCreationRecord, OpenSandboxExecutionPlan } from './execution-opensandbox-types.js'
import type { ExecutionOpenSandboxClient } from './execution-opensandbox-client.js'
import type { readExecutionPriorBootSource } from './execution-prior-boot-source.js'
import type { ExecutionDomainRecord } from './execution-domain-types.js'
import type { ExecutionResourceVector } from './execution-resource-types.js'

type PriorSource = Pick<ReturnType<typeof readExecutionPriorBootSource>, 'source_boot_id' | 'control' | 'domains' | 'commitments' | 'work_slots'>
interface Subject {
  domain: ExecutionDomainRecord
  parent: ExecutionBackendRoleLimit
  resources: ExecutionResourceVector
}
interface Source {
  source_boot_id: string
  instance_id: string
  uid: number
  subjects: Subject[]
}
export interface ExecutionOriginalBackendCreationMaterial {
  domain_id: string
  plan_sha256: string
  creation: Extract<OpenSandboxCreationRecord, { version: 2 }>
  receipt: OpenSandboxCreateReceipt | null
  limits: { domain: ExecutionBackendRoleLimit; work: ExecutionBackendRoleLimit; auxiliary: ExecutionBackendRoleLimit }
}
interface Input {
  source: Source
  context: ExecutionBootContext
  account: { uid: number; gid: number }
  plans: string
  egressImage: string
  inventory: Buffer
  inventory_sha256: string
  platform: Pick<ExecutionOpenSandboxClient, 'containers' | 'sandboxContainers' | 'container'>
  assertCurrent(): void
}
type OriginalInput = Omit<Input, 'platform'>
type PlanInput = Omit<OriginalInput, 'inventory' | 'inventory_sha256'>
const unknown = (): never => { throw new ExecutionControlError('OUTCOME_UNKNOWN') }
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const id = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const keys = (value: unknown, expected: string) => !!value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join(',') === expected
const labelNames = ['crabot.domain_id', 'crabot.plan_sha256', 'crabot.instance_id', 'crabot.runtime_id', 'crabot.commitment_id',
  'opensandbox.io/id', 'opensandbox.io/egress-sidecar-for'] as const
const stateNames = ['Running', 'Pid', 'Paused', 'Restarting', 'Dead', 'Status'] as const

export function readExecutionPriorBootObjectFacts(value: unknown, expectedId: string) {
  const object = value as { Id?: unknown; Config?: { Labels?: Record<string, unknown>; User?: unknown }; State?: Record<string, unknown>;
    HostConfig?: Record<string, unknown> & { RestartPolicy?: { Name?: unknown; MaximumRetryCount?: unknown } }; Image?: unknown } | null
  const labels = object?.Config?.Labels, state = object?.State, host = object?.HostConfig
  const user = object?.Config?.User
  if (!id(expectedId) || !object || object.Id !== expectedId || !labels || !state || !host?.RestartPolicy || typeof user !== 'string') return unknown()
  if (['Running', 'Paused', 'Restarting', 'Dead'].some(key => state[key] !== false)) return unknown()
  return {
    id: expectedId,
    user,
    labels: Object.fromEntries(labelNames.filter(key => labels[key] !== undefined).map(key => [key, labels[key]])),
    state: Object.fromEntries(stateNames.map(key => [key, state[key]])),
    host: { Privileged: host.Privileged, CgroupParent: host.CgroupParent, Memory: host.Memory,
      MemorySwap: host.MemorySwap, NanoCpus: host.NanoCpus, PidsLimit: host.PidsLimit,
      RestartPolicy: { Name: host.RestartPolicy.Name, MaximumRetryCount: host.RestartPolicy.MaximumRetryCount } },
    image: object.Image,
  }
}
function listing(values: unknown[], subset=false): string[] {
  if (!Array.isArray(values) || (subset ? values.length > 2 : values.length !== 2)) return unknown()
  const ids = values.map(value => (value as { Id?: unknown } | null)?.Id)
  if (!ids.every(id) || new Set(ids).size !== ids.length) return unknown()
  return ids.sort()
}

function readOriginalIdentity(input: PlanInput) {
  input.assertCurrent()
  const source = structuredClone(input.source), context = structuredClone(input.context), egressImage = input.egressImage
  assertExecutionInstallBinding(context.binding)
  if (!controlUuid(context.operation_id) || !controlUuid(source.source_boot_id) || source.source_boot_id === context.binding.boot_id
    || source.uid !== input.account.uid || !Number.isSafeInteger(source.uid) || source.uid < 1 || source.uid > 0xfffffffe || !id(source.instance_id)
    || !Number.isSafeInteger(input.account.gid) || input.account.gid < 0 || input.account.gid > 0xfffffffe
    || !Array.isArray(source.subjects) || source.subjects.length > 201 || !/^sha256:[a-f0-9]{64}$/.test(egressImage)) return unknown()
  if (new Set(source.subjects.map(row => row.domain.domain_id)).size !== source.subjects.length) return unknown()
  return { source, context, egressImage }
}
function readOriginalScope(input: OriginalInput) {
  const identity = readOriginalIdentity(input), { context } = identity
  const inventoryBytes = Buffer.from(input.inventory), inventorySha256 = input.inventory_sha256
  if (!id(inventorySha256) || inventoryBytes.length > 1048576 || hash(inventoryBytes) !== inventorySha256) return unknown()
  const inventory = JSON.parse(inventoryBytes.toString('utf8')) as {
    version: number; binding: ExecutionBootContext['binding']; operation_id: string; object_ids: string[]
  }
  if (!keys(inventory, 'binding,object_ids,operation_id,version') || inventory.version !== 1
    || !isDeepStrictEqual(inventory.binding, context.binding) || inventory.operation_id !== context.operation_id
    || !Array.isArray(inventory.object_ids) || inventory.object_ids.length > 12672 || !inventory.object_ids.every(id)
    || new Set(inventory.object_ids).size !== inventory.object_ids.length
    || !isDeepStrictEqual([...inventory.object_ids].sort(), inventory.object_ids)) return unknown()
  const inventoryIds = new Set(inventory.object_ids)
  return { ...identity, inventorySha256, inventoryIds }
}

function readOriginalMaterial(input: PlanInput, scope: ReturnType<typeof readOriginalIdentity>, subject: Subject) {
  const { source, context } = scope
  input.assertCurrent()
  const { domain, parent, resources } = subject
  if (!controlUuid(domain.domain_id) || domain.sandbox_id !== null && !controlUuid(domain.sandbox_id) || !parent || !resources
    || domain.owner.instance_id !== source.instance_id) return unknown()
  const planJournal = new PrivateExecutionJournal<OpenSandboxExecutionPlan>(input.plans, 'domain-' + domain.domain_id + '.json', 65536)
  const plan = planJournal.initial
  if (!keys(plan, 'commitment_id,domain_id,execution_id,owner,request_json,roles,version,workload_gid,workload_uid')
    || plan.version !== 1 || plan.domain_id !== domain.domain_id || typeof plan.request_json !== 'string'
    || !keys(plan.roles, 'auxiliary,work')) return unknown()
  const creator = new OpenSandboxCreationJournal(input.plans, plan)
  const creationJournal = creator.load(domain), creation = creationJournal.initial
  if (creation.version !== 2 || creation.backend.boot_id !== source.source_boot_id || creation.backend.core_id !== context.binding.core_id
    || plan.workload_uid !== input.account.uid || plan.workload_gid !== input.account.gid
    || !isDeepStrictEqual(plan.owner, domain.owner) || plan.execution_id !== domain.execution_id
    || plan.commitment_id !== domain.commitment_id) return unknown()
  const receiptJournal = creator.receipt(creation), receipt = receiptJournal?.initial
  const work = plan.roles?.work, auxiliary = plan.roles?.auxiliary
  const aggregate = linuxExecutionDomainLimit(plan)
  const inside = (group: string) => typeof group === 'string' && path.posix.normalize(group) === group
    && group.startsWith(parent.cgroup_path + '/')
  if (!work || !auxiliary || !inside(work.cgroup_path) || !inside(auxiliary.cgroup_path)
    || [work, auxiliary].some(role => !keys(role, 'cgroup_path,memory_bytes,nano_cpus,parent,pids')
      || ![role.memory_bytes, role.nano_cpus, role.pids].every(value => Number.isSafeInteger(value) && value > 0))
    || aggregate.nano_cpus > parent.nano_cpus
    || path.posix.dirname(aggregate.cgroup_path) !== parent.cgroup_path
    || !isDeepStrictEqual(resources, { memory_bytes: aggregate.memory_bytes, pids: aggregate.pids })) return unknown()
  return { plan, creation, receipt: receipt ?? null, limits: { domain: aggregate, work, auxiliary },
    journals: [planJournal, creationJournal, ...(receiptJournal ? [receiptJournal] : [])] }
}
function readOriginalPlan(input: PlanInput, scope: ReturnType<typeof readOriginalIdentity>, subject: Subject) {
  const material = readOriginalMaterial(input, scope, subject), receipt = material.receipt
  if (material.creation.phase !== 'dispatching' || receipt?.state !== 'created' || receipt.sandbox_id !== subject.domain.sandbox_id) return unknown()
  const deletionJournal=new ExecutionDomainDeletionSource(input.plans,subject.domain,material.plan,material.creation,receipt,input.assertCurrent,input.egressImage)
  const deletion=deletionJournal.read()??undefined
  if(deletion&&!subject.domain.stop_requested)return unknown()
  return { ...material, receipt, deletion, deletionJournal }
}

/** Original positive creation stage/receipt only. No engine observation, effect replay, exit assertion or resource return. */
export function readExecutionOriginalBackendCreation(input: PlanInput): ExecutionOriginalBackendCreationMaterial[] {
  try {
    const scope = readOriginalIdentity(input), materials = scope.source.subjects.map(subject => ({
      domain_id: subject.domain.domain_id, material: readOriginalMaterial(input, scope, subject),
    }))
    input.assertCurrent()
    for (const { material } of materials) for (const journal of material.journals) journal.confirmDurable()
    return materials.map(({ domain_id, material }) => ({ domain_id, plan_sha256: material.creation.plan_sha256,
      creation: material.creation, receipt: material.receipt, limits: material.limits }))
  } catch { input.assertCurrent();return unknown() }
}

function verifyOriginalFacts(input: PlanInput, scope: ReturnType<typeof readOriginalIdentity>, domain: ExecutionDomainRecord,
  plan: OpenSandboxExecutionPlan, objects: ReturnType<typeof readExecutionPriorBootObjectFacts>[], deletion?:ExecutionDomainDeletionRecord) {
  const listed = listing(objects.map(object => ({ Id: object.id })),!!deletion)
  if(deletion&&objects.some(object=>{const {state:_,...identity}=object;return !deletion.objects.some(original=>isDeepStrictEqual(original,identity))}))return unknown()
  if (objects.some(object => typeof object.user !== 'string'
    || !object.labels['opensandbox.io/egress-sidecar-for'] && object.user !== input.account.uid + ':' + input.account.gid
    || ['Running', 'Paused', 'Restarting', 'Dead'].some(key => object.state[key] !== false))) return unknown()
  const { proveBootInventory } = require('../../scripts/lib/execution-boot-backend.mjs') as {
    proveBootInventory(objects: unknown[], domains: ExecutionDomainRecord[], planFor: (id: string) => OpenSandboxExecutionPlan,
      egressImage: string, requireEmpty?:boolean, deletionFor?:(id:string)=>unknown): { stopped_objects: number; inventory_sha256: string; retained_object_ids: string[] }
  }
  const checked = proveBootInventory(objects, [domain], () => plan, scope.egressImage,false,deletion?()=>deletion.objects:undefined)
  if (checked.stopped_objects !== listed.length || !isDeepStrictEqual(checked.retained_object_ids, listed)) return unknown()
  return checked
}

/** Original identity proof only. No delete route, effect intent, exit assertion or resource release. */
export async function readExecutionOriginalBackendObjects(input: Input) {
  try {
    input.assertCurrent()
    const scope = readOriginalScope(input), { source, inventorySha256, inventoryIds } = scope
    const originals: { confirmDurable(): void }[] = []
    const proof: { domain_id: string; plan_sha256: string; objects_sha256: string;
      creation: Extract<OpenSandboxCreationRecord, { version: 2 }>;
      receipt: Extract<OpenSandboxCreateReceipt, { state: 'created' }>;
      limits: { domain: ExecutionBackendRoleLimit; work: ExecutionBackendRoleLimit; auxiliary: ExecutionBackendRoleLimit };
      objects: ReturnType<typeof readExecutionPriorBootObjectFacts>[]; deletion_source?:ExecutionDomainDeletionRecord }[] = []
    for (const subject of source.subjects) {
      const { domain } = subject
      input.assertCurrent()
      const { plan, creation, receipt, limits, journals, deletion, deletionJournal } = readOriginalPlan(input, scope, subject)
      const labelled = listing(await input.platform.containers(domain.domain_id),!!deletion);input.assertCurrent()
      const sandbox = listing(await input.platform.sandboxContainers(receipt.sandbox_id),!!deletion);input.assertCurrent()
      if (!isDeepStrictEqual(labelled, sandbox) || labelled.some(value => !inventoryIds.has(value))
        ||deletion&&labelled.some(value=>!deletion.objects.some(object=>object.id===value))) return unknown()
      const objects = []
      for (const target of deletion?deletion.objects.map(row=>row.id):labelled) {
        const actual=await input.platform.container(target);input.assertCurrent()
        if(actual===null) {if(!deletion||labelled.includes(target))return unknown();continue}
        if(!labelled.includes(target))return unknown()
        objects.push(readExecutionPriorBootObjectFacts(actual,target))
      }
      const checked = verifyOriginalFacts(input, scope, domain, plan, objects,deletion)
      originals.push(...journals,{confirmDurable:()=>{deletionJournal.read()}})
      proof.push({ domain_id: domain.domain_id, plan_sha256: creation.plan_sha256,
        objects_sha256: checked.inventory_sha256, creation, receipt, limits, objects,...(deletion?{deletion_source:deletion}:{}) })
    }
    input.assertCurrent()
    for (const journal of originals) journal.confirmDurable()
    return { boot_inventory_sha256: inventorySha256, domains: proof }
  } catch {
    input.assertCurrent()
    return unknown()
  }
}

/** Original private-plan proof only; deliberately makes no current inventory, engine or absence claim. */
export function verifyExecutionOriginalBackendSavedPlans(input: PlanInput, saved: Awaited<ReturnType<typeof readExecutionOriginalBackendObjects>>): void {
  try {
    const scope = readOriginalIdentity(input), original = structuredClone(saved)
    if (!id(original.boot_inventory_sha256) || original.domains.length !== scope.source.subjects.length
      || new Set(original.domains.map(row => row.domain_id)).size !== original.domains.length) return unknown()
    const originals: { confirmDurable(): void }[] = []
    for (const subject of scope.source.subjects) {
      const { domain } = subject
      const savedDomain = original.domains.find(row => row.domain_id === domain.domain_id)
      if (!savedDomain) return unknown()
      const actual = readOriginalPlan(input, scope, subject)
      if (savedDomain.plan_sha256 !== actual.creation.plan_sha256 || !isDeepStrictEqual(savedDomain.creation, actual.creation)
        || !isDeepStrictEqual(savedDomain.receipt, actual.receipt) || !isDeepStrictEqual(savedDomain.limits, actual.limits)) return unknown()
      if(!isDeepStrictEqual(savedDomain.deletion_source,actual.deletion))return unknown()
      if (verifyOriginalFacts(input, scope, domain, actual.plan, savedDomain.objects,actual.deletion).inventory_sha256 !== savedDomain.objects_sha256) return unknown()
      originals.push(...actual.journals,{confirmDurable:()=>{actual.deletionJournal.read()}})
    }
    input.assertCurrent()
    for (const journal of originals) journal.confirmDurable()
  } catch { input.assertCurrent();return unknown() }
}

/** Recheck saved observations within their original boot inventory, without querying the engine. */
export function verifyExecutionOriginalBackendSavedObjects(input: OriginalInput, saved: Awaited<ReturnType<typeof readExecutionOriginalBackendObjects>>): void {
  try {
    const scope = readOriginalScope(input)
    if (saved.boot_inventory_sha256 !== scope.inventorySha256
      || saved.domains.some(row => row.objects.some(object => !scope.inventoryIds.has(object.id)))) return unknown()
    verifyExecutionOriginalBackendSavedPlans(input, saved)
  } catch { input.assertCurrent();return unknown() }
}

/** Read only the current trusted boot inventory; callers must separately observe the exact retained objects. */
export function readExecutionOriginalBackendInventory(input: OriginalInput): { inventory_sha256: string; object_ids: ReadonlySet<string> } {
  try {
    const scope = readOriginalScope(input);input.assertCurrent()
    return { inventory_sha256: scope.inventorySha256, object_ids: scope.inventoryIds }
  } catch { input.assertCurrent();return unknown() }
}
type PriorInput = Omit<Input, 'source'> & { source: PriorSource }
function priorInput<T extends { source: PriorSource; assertCurrent(): void }>(input: T) {
  try {
    input.assertCurrent()
    const prior = input.source
    if (prior.domains.length > prior.work_slots.length) return unknown()
    const subjects = prior.domains.map(domain => {
      const commitment = prior.commitments.find(row => row.commitment_id === domain.commitment_id)
      const slot = prior.work_slots.find(row => row.lease?.domain_id === domain.domain_id)
      if (!commitment || !slot || slot.instance_id !== prior.control.instance_id) return unknown()
      return { domain, parent: slot.parent, resources: commitment.resources }
    })
    const source: Source = { source_boot_id: prior.source_boot_id, instance_id: prior.control.instance_id, uid: prior.control.uid, subjects }
    return { ...input, source }
  } catch { input.assertCurrent();return unknown() }
}

/** Permanent-instance source adapter only; observation below does not own its lifecycle or accounting. */
export async function readExecutionPriorBootObjects(input: PriorInput) {
  return readExecutionOriginalBackendObjects(priorInput(input))
}
export function verifyExecutionPriorBootSavedPlans(input: Omit<PriorInput, 'platform' | 'inventory' | 'inventory_sha256'>,
  saved: Awaited<ReturnType<typeof readExecutionPriorBootObjects>>): void {
  verifyExecutionOriginalBackendSavedPlans(priorInput(input), saved)
}
export function verifyExecutionPriorBootSavedObjects(input: Omit<PriorInput, 'platform'>,
  saved: Awaited<ReturnType<typeof readExecutionPriorBootObjects>>): void {
  verifyExecutionOriginalBackendSavedObjects(priorInput(input), saved)
}
export function readExecutionPriorBootInventory(input: Omit<PriorInput, 'platform'>): { inventory_sha256: string; object_ids: ReadonlySet<string> } {
  return readExecutionOriginalBackendInventory(priorInput(input))
}
