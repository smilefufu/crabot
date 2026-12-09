import { createHash } from 'node:crypto'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'
import { OpenSandboxCreationJournal } from './execution-opensandbox-creation.js'
import { PrivateExecutionJournal } from './private-execution-journal.js'
import { assertExecutionInstallBinding } from './execution-platform-install.js'
import { linuxExecutionDomainLimit } from './execution-linux-observer.js'
import type { ExecutionBootContext } from './execution-platform-boot.js'
import type { ExecutionBackendRoleLimit, OpenSandboxCreateReceipt, OpenSandboxCreationRecord, OpenSandboxExecutionPlan } from './execution-opensandbox-types.js'
import type { ExecutionOpenSandboxClient } from './execution-opensandbox-client.js'
import type { readExecutionPriorBootSource } from './execution-prior-boot-source.js'

type Source = Pick<ReturnType<typeof readExecutionPriorBootSource>, 'source_boot_id' | 'control' | 'domains' | 'commitments' | 'work_slots'>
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
function listing(values: unknown[]): string[] {
  if (!Array.isArray(values) || values.length !== 2) return unknown()
  const ids = values.map(value => (value as { Id?: unknown } | null)?.Id)
  if (!ids.every(id) || new Set(ids).size !== 2) return unknown()
  return ids.sort()
}

function readOriginalIdentity(input: PlanInput) {
  input.assertCurrent()
  const source = structuredClone(input.source), context = structuredClone(input.context), egressImage = input.egressImage
  assertExecutionInstallBinding(context.binding)
  if (!controlUuid(context.operation_id) || !controlUuid(source.source_boot_id) || source.source_boot_id === context.binding.boot_id
    || source.control.uid !== input.account.uid || !Number.isSafeInteger(input.account.gid) || input.account.gid < 0 || input.account.gid > 0xfffffffe
    || source.domains.length > source.work_slots.length || !/^sha256:[a-f0-9]{64}$/.test(egressImage)) return unknown()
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

function readOriginalPlan(input: PlanInput, scope: ReturnType<typeof readOriginalIdentity>, domain: Source['domains'][number]) {
  const { source, context } = scope
  input.assertCurrent()
  const commitment = source.commitments.find(row => row.commitment_id === domain.commitment_id)
  const slot = source.work_slots.find(row => row.lease?.domain_id === domain.domain_id)
  if (!controlUuid(domain.domain_id) || !domain.sandbox_id || !slot || !commitment
    || domain.owner.instance_id !== source.control.instance_id || slot.instance_id !== source.control.instance_id) return unknown()
  const planJournal = new PrivateExecutionJournal<OpenSandboxExecutionPlan>(input.plans, 'domain-' + domain.domain_id + '.json', 65536)
  const plan = planJournal.initial
  if (!keys(plan, 'commitment_id,domain_id,execution_id,owner,request_json,roles,version,workload_gid,workload_uid')
    || plan.version !== 1 || plan.domain_id !== domain.domain_id || typeof plan.request_json !== 'string'
    || !keys(plan.roles, 'auxiliary,work')) return unknown()
  const creator = new OpenSandboxCreationJournal(input.plans, plan)
  creator.verifyOriginalForBoot(domain, context.binding.boot_id, context.binding.core_id)
  const creationJournal = creator.load(domain), creation = creationJournal.initial
  if (creation.version !== 2 || creation.backend.boot_id !== source.source_boot_id
    || plan.workload_uid !== input.account.uid || plan.workload_gid !== input.account.gid
    || !isDeepStrictEqual(plan.owner, domain.owner) || plan.execution_id !== domain.execution_id
    || plan.commitment_id !== domain.commitment_id) return unknown()
  const receiptJournal = creator.receipt(creation), receipt = receiptJournal?.initial
  if (!receiptJournal || receipt?.state !== 'created' || receipt.sandbox_id !== domain.sandbox_id) return unknown()
  const work = plan.roles?.work, auxiliary = plan.roles?.auxiliary
  const aggregate = linuxExecutionDomainLimit(plan)
  const inside = (group: string) => typeof group === 'string' && path.posix.normalize(group) === group
    && group.startsWith(slot.parent.cgroup_path + '/')
  if (!work || !auxiliary || !inside(work.cgroup_path) || !inside(auxiliary.cgroup_path)
    || [work, auxiliary].some(role => !keys(role, 'cgroup_path,memory_bytes,nano_cpus,parent,pids')
      || ![role.memory_bytes, role.nano_cpus, role.pids].every(value => Number.isSafeInteger(value) && value > 0))
    || aggregate.nano_cpus > slot.parent.nano_cpus
    || path.posix.dirname(aggregate.cgroup_path) !== slot.parent.cgroup_path
    || !isDeepStrictEqual(commitment.resources, { memory_bytes: aggregate.memory_bytes, pids: aggregate.pids })) return unknown()
  return { plan, creation, receipt, limits: { domain: aggregate, work, auxiliary }, journals: [planJournal, creationJournal, receiptJournal] }
}

function verifyOriginalFacts(input: PlanInput, scope: ReturnType<typeof readOriginalIdentity>, domain: Source['domains'][number],
  plan: OpenSandboxExecutionPlan, objects: ReturnType<typeof readExecutionPriorBootObjectFacts>[]) {
  const listed = listing(objects.map(object => ({ Id: object.id })))
  if (objects.some(object => typeof object.user !== 'string'
    || !object.labels['opensandbox.io/egress-sidecar-for'] && object.user !== input.account.uid + ':' + input.account.gid
    || ['Running', 'Paused', 'Restarting', 'Dead'].some(key => object.state[key] !== false))) return unknown()
  const { proveBootInventory } = require('../../scripts/lib/execution-boot-backend.mjs') as {
    proveBootInventory(objects: unknown[], domains: Source['domains'], planFor: (id: string) => OpenSandboxExecutionPlan,
      egressImage: string): { stopped_objects: number; inventory_sha256: string; retained_object_ids: string[] }
  }
  const checked = proveBootInventory(objects, [domain], () => plan, scope.egressImage)
  if (checked.stopped_objects !== 2 || !isDeepStrictEqual(checked.retained_object_ids, listed)) return unknown()
  return checked
}

/** Original identity proof only. No delete route, effect intent, exit assertion or resource release. */
export async function readExecutionPriorBootObjects(input: Input) {
  try {
    input.assertCurrent()
    const scope = readOriginalScope(input), { source, inventorySha256, inventoryIds } = scope
    const originals: { confirmDurable(): void }[] = []
    const proof: { domain_id: string; plan_sha256: string; objects_sha256: string;
      creation: Extract<OpenSandboxCreationRecord, { version: 2 }>;
      receipt: Extract<OpenSandboxCreateReceipt, { state: 'created' }>;
      limits: { domain: ExecutionBackendRoleLimit; work: ExecutionBackendRoleLimit; auxiliary: ExecutionBackendRoleLimit };
      objects: ReturnType<typeof readExecutionPriorBootObjectFacts>[] }[] = []
    for (const domain of source.domains) {
      input.assertCurrent()
      const { plan, creation, receipt, limits, journals } = readOriginalPlan(input, scope, domain)
      const labelled = listing(await input.platform.containers(domain.domain_id));input.assertCurrent()
      const sandbox = listing(await input.platform.sandboxContainers(receipt.sandbox_id));input.assertCurrent()
      if (!isDeepStrictEqual(labelled, sandbox) || labelled.some(value => !inventoryIds.has(value))) return unknown()
      const objects = []
      for (const target of labelled) {
        objects.push(readExecutionPriorBootObjectFacts(await input.platform.container(target), target));input.assertCurrent()
      }
      const checked = verifyOriginalFacts(input, scope, domain, plan, objects)
      originals.push(...journals)
      proof.push({ domain_id: domain.domain_id, plan_sha256: creation.plan_sha256,
        objects_sha256: checked.inventory_sha256, creation, receipt, limits, objects })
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
export function verifyExecutionPriorBootSavedPlans(input: PlanInput, saved: Awaited<ReturnType<typeof readExecutionPriorBootObjects>>): void {
  try {
    const scope = readOriginalIdentity(input), original = structuredClone(saved)
    if (!id(original.boot_inventory_sha256) || original.domains.length !== scope.source.domains.length
      || new Set(original.domains.map(row => row.domain_id)).size !== original.domains.length) return unknown()
    const originals: { confirmDurable(): void }[] = []
    for (const domain of scope.source.domains) {
      const savedDomain = original.domains.find(row => row.domain_id === domain.domain_id)
      if (!savedDomain) return unknown()
      const actual = readOriginalPlan(input, scope, domain)
      if (savedDomain.plan_sha256 !== actual.creation.plan_sha256 || !isDeepStrictEqual(savedDomain.creation, actual.creation)
        || !isDeepStrictEqual(savedDomain.receipt, actual.receipt) || !isDeepStrictEqual(savedDomain.limits, actual.limits)) return unknown()
      if (verifyOriginalFacts(input, scope, domain, actual.plan, savedDomain.objects).inventory_sha256 !== savedDomain.objects_sha256) return unknown()
      originals.push(...actual.journals)
    }
    input.assertCurrent()
    for (const journal of originals) journal.confirmDurable()
  } catch { input.assertCurrent();return unknown() }
}

/** Recheck saved observations within their original boot inventory, without querying the engine. */
export function verifyExecutionPriorBootSavedObjects(input: OriginalInput, saved: Awaited<ReturnType<typeof readExecutionPriorBootObjects>>): void {
  try {
    const scope = readOriginalScope(input)
    if (saved.boot_inventory_sha256 !== scope.inventorySha256
      || saved.domains.some(row => row.objects.some(object => !scope.inventoryIds.has(object.id)))) return unknown()
    verifyExecutionPriorBootSavedPlans(input, saved)
  } catch { input.assertCurrent();return unknown() }
}

/** Read only the current trusted boot inventory; callers must separately observe the exact retained objects. */
export function readExecutionPriorBootInventory(input: OriginalInput): { inventory_sha256: string; object_ids: ReadonlySet<string> } {
  try {
    const scope = readOriginalScope(input);input.assertCurrent()
    return { inventory_sha256: scope.inventorySha256, object_ids: scope.inventoryIds }
  } catch { input.assertCurrent();return unknown() }
}
