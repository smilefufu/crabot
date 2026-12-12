import { isDeepStrictEqual } from 'node:util'
import path from 'node:path'
import { ExecutionControlError, controlUuid } from './execution-control-protocol.js'
import { ExecutionPlatformRecordFile } from './execution-platform-record-file.js'
import { readExecutionOriginalBackendObjects, readExecutionOriginalBackendInventory, verifyExecutionOriginalBackendSavedPlans } from './execution-prior-boot-objects.js'
import type { ExecutionPoolInstancePriorBootSource } from './execution-pool-prior-boot-types.js'

type OriginalInput = Parameters<typeof readExecutionOriginalBackendObjects>[0]
interface Input extends Omit<OriginalInput, 'source' | 'account'> { source: ExecutionPoolInstancePriorBootSource }
type Objects = Awaited<ReturnType<typeof readExecutionOriginalBackendObjects>>
interface Proof {
  boot_inventory_sha256: string
  domains: { baseline_id: string; source_boot_id: string; objects: Objects }[]
  not_dispatched: { baseline_id: string; source_boot_id: string; domain_id: string }[]
}
const unknown = (): never => { throw new ExecutionControlError('OUTCOME_UNKNOWN') }
type Slot = ExecutionPoolInstancePriorBootSource['slots'][number]
function inputFor<T extends Pick<Input, 'source' | 'assertCurrent'>>(input: T, row: Slot, subject: boolean) {
  const s = row.source, domain = s.domain, slot = s.work_slot
  const resources = s.commitment?.resources ?? (domain?.state === 'stopped' && !s.lease && slot?.lease?.resource_floor ? slot.lease.resources : null)
  if (subject && (!domain || !slot || !resources)) return unknown()
  return { ...input, account: { uid: input.source.uid, gid: input.source.gid }, source: {
    instance_id: input.source.instance.instance_id, uid: input.source.uid, source_boot_id: s.slot.identity.boot_id,
    subjects: subject ? [{ domain: domain!, slot: slot!, resources: resources! }] : [],
  } }
}
function unstarted(row: Slot, input: Pick<Input, 'plans' | 'assertCurrent'>) {
  const s = row.source, lease = s.lease, c = s.commitment, domain = s.domain
  if (lease?.kind !== 'work' || !c || c.state !== 'reserved' || s.work_slot !== null || !domain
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
      boot_inventory_sha256: inventory.inventory_sha256, domains: [], not_dispatched: [],
    }
    for (const row of source.slots) {
      input.assertCurrent()
      const domain = row.source.domain
      if (!domain) continue
      if (domain.sandbox_id === null) {
        const original = unstarted(row, input)
        const objects = await input.platform.containers(domain.domain_id);input.assertCurrent()
        if (!Array.isArray(objects) || objects.length !== 0) return unknown()
        proof.not_dispatched.push(original)
      } else {
        const objects = await readExecutionOriginalBackendObjects(inputFor(owned, row, true));input.assertCurrent()
        proof.domains.push({ baseline_id: row.stock.baseline.baseline_id, source_boot_id: row.source.slot.identity.boot_id, objects })
      }
    }
    input.assertCurrent();return proof
  } catch { input.assertCurrent();return unknown() }
}

/** Rechecks immutable plans and saved facts, never interprets missing containers as original exit proof. */
export function verifyExecutionPoolPriorBootSavedPlans(input: Omit<Input, 'platform' | 'inventory' | 'inventory_sha256'>, saved: Proof): void {
  try {
    input.assertCurrent()
    const proof = structuredClone(saved), source = structuredClone(input.source)
    if (Object.keys(proof).sort().join(',') !== 'boot_inventory_sha256,domains,not_dispatched'
      || !/^[a-f0-9]{64}$/.test(proof.boot_inventory_sha256) || !Array.isArray(proof.domains) || !Array.isArray(proof.not_dispatched)
      || proof.domains.length + proof.not_dispatched.length > 201 || !source.slots.length || source.slots.length > 401) return unknown()
    const domains: Proof['domains'] = [], notDispatched: Proof['not_dispatched'] = []
    for (const row of source.slots) {
      const domain = row.source.domain
      if (!domain) continue
      if (domain.sandbox_id === null) notDispatched.push(unstarted(row, input))
      else {
        const baseline_id = row.stock.baseline.baseline_id, original = proof.domains.find(p => p.baseline_id === baseline_id)
        if (!original || Object.keys(original).sort().join(',') !== 'baseline_id,objects,source_boot_id'
          || original.source_boot_id !== row.source.slot.identity.boot_id || original.objects.boot_inventory_sha256 !== proof.boot_inventory_sha256) return unknown()
        verifyExecutionOriginalBackendSavedPlans(inputFor({ ...input, source }, row, true), original.objects)
        domains.push(original)
      }
    }
    if (!isDeepStrictEqual(domains, proof.domains) || !isDeepStrictEqual(notDispatched, proof.not_dispatched)) return unknown()
    input.assertCurrent()
  } catch { input.assertCurrent();return unknown() }
}
