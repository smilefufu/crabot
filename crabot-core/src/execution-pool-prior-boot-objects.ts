import { isDeepStrictEqual } from 'node:util'
import path from 'node:path'
import { ExecutionControlError, controlUuid } from './execution-control-protocol.js'
import { ExecutionPlatformRecordFile } from './execution-platform-record-file.js'
import { copyResourceFloor } from './execution-resource-floor.js'
import { copyPoolLease } from './execution-resource-ledger.js'
import { readExecutionOriginalBackendCreation, readExecutionOriginalBackendObjects, readExecutionOriginalBackendInventory, verifyExecutionOriginalBackendSavedPlans } from './execution-prior-boot-objects.js'
import type { ExecutionPlatformRecordMap } from './execution-platform-state-types.js'
import type { ExecutionPoolInstancePriorBootSource } from './execution-pool-prior-boot-types.js'

type OriginalInput = Parameters<typeof readExecutionOriginalBackendObjects>[0]
interface Input extends Omit<OriginalInput, 'source' | 'account'> {
  source: ExecutionPoolInstancePriorBootSource
  /** Request and owner checks inside a synchronous saved-file pass only. */
  assertMaterialCurrent?(): void
}
type Objects = Awaited<ReturnType<typeof readExecutionOriginalBackendObjects>>
type Material = ReturnType<typeof readExecutionOriginalBackendCreation>[number]
type Disposition = 'preparing' | 'prepared' | 'closed_before_acceptance' | 'rejected_before_effect' | 'rolled_back' | 'retired' | 'resources_returned'
interface Proof {
  boot_inventory_sha256: string
  domains: { baseline_id: string; source_boot_id: string; objects: Objects }[]
  not_dispatched: { baseline_id: string; source_boot_id: string; domain_id: string }[]
  settled: { baseline_id: string; source_boot_id: string; disposition: Disposition; material: Material }[]
}
const unknown = (): never => { throw new ExecutionControlError('OUTCOME_UNKNOWN') }
type Slot = ExecutionPoolInstancePriorBootSource['slots'][number]
interface BootInventoryRows {
  domains: ExecutionPlatformRecordMap['domain'][]
  leases: ExecutionPlatformRecordMap['pool_lease'][]
  slots: ExecutionPlatformRecordMap['work_slot'][]
  commitments: ExecutionPlatformRecordMap['commitment'][]
}

/** Only for matching inert pool objects before instance recovery. No SQL attachment or credit return. */
export function readExecutionPoolBootDomains(input: Pick<Input, 'context' | 'plans' | 'egressImage' | 'assertCurrent'>,
  observed: ReadonlySet<string>, rows: BootInventoryRows) {
  const bound = new Set(rows.domains.map(row => row.sandbox_id))
  return rows.domains.map(domain => {
    if (domain.sandbox_id !== null || !observed.has(domain.domain_id)) return domain
    const claims = rows.leases.filter(row => row.kind === 'work' && row.domain_id === domain.domain_id)
    if (claims.length !== 1 || !['preparing', 'stopping', 'unknown'].includes(domain.state)) return unknown()
    const lease = copyPoolLease(claims[0])
    const slot = rows.slots.find(row => row.baseline_id === lease.baseline_id)
    if (lease.kind !== 'work' || !slot?.lease || slot.lease.lease_id !== lease.lease_id
      || slot.identity.boot_id !== lease.boot_id || slot.instance_id !== domain.owner.instance_id
      || slot.lease.domain_id !== domain.domain_id) return unknown()
    const commitment = rows.commitments.find(row => row.commitment_id === domain.commitment_id)
    if (!commitment || !['committed', 'unknown'].includes(commitment.state)
      || !isDeepStrictEqual(slot.lease.resources, commitment.resources)
      || [lease, slot.lease, commitment].some(row => row.commitment_id !== domain.commitment_id
        || row.execution_id !== domain.execution_id || !isDeepStrictEqual(row.owner, domain.owner))) return unknown()
    const [material] = readExecutionOriginalBackendCreation({
      ...input, account: { uid: lease.uid, gid: lease.gid },
      source: { uid: lease.uid, instance_id: domain.owner.instance_id, source_boot_id: lease.boot_id,
        subjects: [{ domain, parent: slot.parent, resources: commitment.resources }] },
    })
    if (material.creation.phase !== 'dispatching' || material.receipt?.state !== 'created'
      || bound.has(material.receipt.sandbox_id)) return unknown()
    bound.add(material.receipt.sandbox_id)
    return { ...domain, sandbox_id: material.receipt.sandbox_id }
  })
}

function inputFor<T extends Pick<Input, 'source' | 'assertCurrent'>>(input: T, row: Slot, subject: boolean) {
  const s = row.source, domain = s.domain, slot = s.work_slot
  const resources = s.commitment?.resources ?? (domain?.state === 'stopped' && !s.lease && slot?.lease?.resource_floor ? slot.lease.resources : null)
  if (subject && (!domain || !resources)) return unknown()
  return { ...input, account: { uid: input.source.uid, gid: input.source.gid }, source: {
    instance_id: input.source.instance.instance_id, uid: input.source.uid, source_boot_id: s.slot.identity.boot_id,
    subjects: subject ? [{ domain: domain!, parent: s.slot.parent, resources: resources! }] : [],
  } }
}
function disposition(row: Slot, material: Material): Disposition | 'created' {
  const s = row.source, domain = s.domain!, creation = material.creation, receipt = material.receipt
  if (material.domain_id !== domain.domain_id || receipt && domain.sandbox_id !== null && receipt.sandbox_id !== domain.sandbox_id) return unknown()
  if (creation.phase === 'retired') {
    if (!resourcesReturned(row) || receipt?.state === 'accepted') return unknown()
    return 'retired'
  }
  if (!resourcesReturned(row) && (!s.commitment || s.commitment.state === 'reserved' || s.lease?.kind !== 'work')) return unknown()
  if (creation.phase === 'preparing' || creation.phase === 'prepared') {
    if (domain.sandbox_id !== null || receipt !== null) return unknown()
    return creation.phase
  }
  if (creation.phase !== 'dispatching' || !receipt) return unknown()
  if (receipt.state === 'created' || receipt.state === 'rolled_back') return receipt.state
  if (receipt.state === 'closed_before_acceptance' && domain.sandbox_id === null && domain.stop_requested) return receipt.state
  if (receipt.state === 'rejected_before_effect' && domain.sandbox_id === null) return receipt.state
  return unknown()
}
function resourcesReturned(row: Slot): boolean {
  const s = row.source, work = s.work_slot?.lease
  if (s.lease || s.commitment || s.domain?.state !== 'stopped' || !s.domain.stop_requested || work?.state !== 'sealed' || !work.resource_floor) return false
  const floor = copyResourceFloor(work.resource_floor, s.slot.baseline)
  return floor.lease_id === work.lease_id && isDeepStrictEqual(floor.identity, s.slot.identity)
}
function createdInput<T extends Pick<Input, 'source' | 'assertCurrent'>>(input: T, row: Slot, material: Material) {
  if (material.receipt?.state !== 'created') return unknown()
  const base = inputFor(input, row, true), subject = base.source.subjects[0]
  // Only the original durable created receipt can resolve an unattached ID; the captured SQL source remains unchanged.
  base.source.subjects = [{ ...subject, domain: { ...subject.domain, sandbox_id: material.receipt.sandbox_id } }]
  return base
}
async function observeSettled(input: Pick<Input, 'platform' | 'assertCurrent'>, row: Slot, material: Material): Promise<void> {
  const byDomain = await input.platform.containers(row.source.domain!.domain_id)
  input.assertCurrent()
  if (!Array.isArray(byDomain) || byDomain.length !== 0) return unknown()
  const sandbox = material.receipt?.sandbox_id ?? row.source.domain!.sandbox_id
  if (sandbox !== null) {
    const bySandbox = await input.platform.sandboxContainers(sandbox);input.assertCurrent()
    if (!Array.isArray(bySandbox) || bySandbox.length !== 0) return unknown()
  }
}
function unstarted(row: Slot, input: Pick<Input, 'plans' | 'assertCurrent'>) {
  const s = row.source, lease = s.lease, c = s.commitment, domain = s.domain
  if (lease?.kind !== 'work' || !c || c.state !== 'reserved' || s.work_slot?.lease || !domain
    || domain.state !== 'preparing' || domain.sandbox_id !== null || domain.stop_requested || !controlUuid(domain.domain_id)) return unknown()
  // The coordinator commits C before calling backend.create, which creates these files before any materialization.
  // A reserved C with any creation material is contradictory, even if today's engine listing is empty.
  for (const prefix of ['domain-', 'creation-', 'create-receipt-']) {
    const file = new ExecutionPlatformRecordFile<unknown>(path.join(input.plans, prefix + domain.domain_id + '.json'),65536,input.assertCurrent,unknown,unknown)
    if (file.read() !== null) return unknown()
  }
  return { baseline_id: row.stock.baseline.baseline_id, source_boot_id: s.slot.identity.boot_id, domain_id: domain.domain_id }
}

/** Requires the caller's full qualified SQL/private source. Reads original objects only; no removal, Native exit or resource return. */
export async function readExecutionPoolPriorBootObjects(input: Input): Promise<Proof> {
  try {
    input.assertCurrent()
    const source = structuredClone(input.source), owned = { ...input, source }, first = source.slots[0]
    if (!first || source.slots.length > 401) return unknown()
    const inventory = readExecutionOriginalBackendInventory(inputFor(owned, first, false)), proof: Proof = {
      boot_inventory_sha256: inventory.inventory_sha256, domains: [], not_dispatched: [], settled: [],
    }
    for (const row of source.slots) {
      input.assertCurrent()
      const domain = row.source.domain
      if (!domain) continue
      if (row.source.commitment?.state === 'reserved') {
        const original = unstarted(row, input)
        const objects = await input.platform.containers(domain.domain_id);input.assertCurrent()
        if (!Array.isArray(objects) || objects.length !== 0) return unknown()
        proof.not_dispatched.push(original)
        continue
      }
      const material = readExecutionOriginalBackendCreation(inputFor(owned, row, true))[0], state = disposition(row, material)
      if (state !== 'created') {
        await observeSettled(input, row, material)
        proof.settled.push({ baseline_id: row.stock.baseline.baseline_id, source_boot_id: row.source.slot.identity.boot_id, disposition: state, material })
        continue
      }
      if (resourcesReturned(row)) {
        const listed = await input.platform.containers(domain.domain_id);input.assertCurrent()
        if (!Array.isArray(listed)) return unknown()
        if (listed.length === 0) {
          await observeSettled(input, row, material)
          proof.settled.push({ baseline_id: row.stock.baseline.baseline_id, source_boot_id: row.source.slot.identity.boot_id, disposition: 'resources_returned', material });continue
        }
      }
      const objects = await readExecutionOriginalBackendObjects(createdInput(owned, row, material));input.assertCurrent()
      const { objects_sha256: _hash, objects: _objects, deletion_source:_deletion, ...observed } = objects.domains[0]
      if (!isDeepStrictEqual(material, observed)) return unknown()
      proof.domains.push({ baseline_id: row.stock.baseline.baseline_id, source_boot_id: row.source.slot.identity.boot_id, objects })
    }
    input.assertCurrent();return proof
  } catch { input.assertCurrent();return unknown() }
}

/** Rechecks immutable plans and saved facts, never interprets missing containers as original exit proof. */
export function verifyExecutionPoolPriorBootSavedPlans(input: Omit<Input, 'platform' | 'inventory' | 'inventory_sha256'>, saved: Proof): void {
  try {
    input.assertCurrent()
    const proof = structuredClone(saved), source = structuredClone(input.source)
    // No engine calls, writes or awaits between the two full source checks.
    const files = { ...input, source, assertCurrent: input.assertMaterialCurrent ?? input.assertCurrent }
    if (Object.keys(proof).sort().join(',') !== 'boot_inventory_sha256,domains,not_dispatched,settled'
      || !/^[a-f0-9]{64}$/.test(proof.boot_inventory_sha256) || !Array.isArray(proof.domains) || !Array.isArray(proof.not_dispatched) || !Array.isArray(proof.settled)
      || proof.domains.length + proof.not_dispatched.length + proof.settled.length > 201 || !source.slots.length || source.slots.length > 401) return unknown()
    const domains: Proof['domains'] = [], notDispatched: Proof['not_dispatched'] = [], settled: Proof['settled'] = []
    for (const row of source.slots) {
      const domain = row.source.domain
      if (!domain) continue
      if (row.source.commitment?.state === 'reserved') {
        notDispatched.push(unstarted(row, files));continue
      }
      const material = readExecutionOriginalBackendCreation(inputFor(files, row, true))[0], state = disposition(row, material)
      const baseline_id = row.stock.baseline.baseline_id, original = proof.domains.find(p => p.baseline_id === baseline_id)
      if (state === 'created' && resourcesReturned(row) && proof.settled.some(p => p.baseline_id === baseline_id && p.disposition === 'resources_returned')) {
        settled.push({ baseline_id, source_boot_id: row.source.slot.identity.boot_id, disposition: 'resources_returned', material });continue
      }
      if (state !== 'created') {
        settled.push({ baseline_id, source_boot_id: row.source.slot.identity.boot_id, disposition: state, material });continue
      }
      if (!original || Object.keys(original).sort().join(',') !== 'baseline_id,objects,source_boot_id'
        || original.source_boot_id !== row.source.slot.identity.boot_id || original.objects.boot_inventory_sha256 !== proof.boot_inventory_sha256) return unknown()
      verifyExecutionOriginalBackendSavedPlans(createdInput(files, row, material), original.objects)
      domains.push(original)
    }
    if (!isDeepStrictEqual(domains, proof.domains) || !isDeepStrictEqual(notDispatched, proof.not_dispatched) || !isDeepStrictEqual(settled, proof.settled)) return unknown()
    input.assertCurrent()
  } catch { input.assertCurrent();return unknown() }
}

/** Fresh absence only for positive original terminal outcomes. Created-object deletion still requires its persisted exact targets. */
export async function observeExecutionPoolPriorBootSettledObjects(input: Omit<Input, 'inventory' | 'inventory_sha256'>, saved: Proof): Promise<void> {
  try {
    const proof = structuredClone(saved), source = structuredClone(input.source), owned = { ...input, source }
    verifyExecutionPoolPriorBootSavedPlans(owned, proof)
    for (const row of source.slots) {
      const id = row.stock.baseline.baseline_id
      if (proof.not_dispatched.some(p => p.baseline_id === id)) {
        const objects = await input.platform.containers(row.source.domain!.domain_id);input.assertCurrent()
        if (!Array.isArray(objects) || objects.length !== 0) return unknown()
      }
      const settled = proof.settled.find(p => p.baseline_id === id)
      if (settled) await observeSettled(input, row, settled.material)
    }
    verifyExecutionPoolPriorBootSavedPlans(owned, proof)
  } catch { input.assertCurrent();return unknown() }
}
