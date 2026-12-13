import { isDeepStrictEqual } from 'node:util'
import { createHash } from 'node:crypto'

const hash = value => createHash('sha256').update(value).digest('hex')
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const unverified = () => {
  throw Object.assign(new Error('原专用后端对象无法核验。'), { code: 'CRABOT_EXECUTION_BOOT_UNVERIFIED', boot_step: 'backend_images' })
}

/** Read-only proof for old inert objects. Their original work accounting belongs to the ledger. */
export function proveBootInventory(objects, domains, planFor, egressImage, requireEmpty = false, deletionFor) {
  if (requireEmpty && objects.length !== 0) return unverified()
  const current = new Map(domains.map(row => [row.domain_id, row]))
  const seen = new Set(), roles = new Set(), facts = []
  for (const object of objects) {
    const { id, labels, state, host, image } = object
    if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id) || seen.has(id)
      || state?.Running !== false || state.Pid !== 0 || state.Paused || state.Restarting || state.Dead
      || !['created', 'exited'].includes(state.Status) || !['', 'no'].includes(host?.RestartPolicy?.Name)
      || host.RestartPolicy.MaximumRetryCount !== 0 || host.Privileged !== false) return unverified()
    const domainId = labels?.['crabot.domain_id']
    if (typeof domainId !== 'string' || !uuid.test(domainId)) return unverified()
    const original = current.get(domainId), plan = original && planFor(domainId)
    if (!original?.sandbox_id || !plan || plan.domain_id !== domainId || plan.owner?.instance_id !== original.owner.instance_id
      || plan.owner.runtime_id !== original.owner.runtime_id || plan.execution_id !== original.execution_id
      || plan.commitment_id !== original.commitment_id || labels['crabot.plan_sha256'] !== hash(JSON.stringify(plan) + '\n')
      || labels['crabot.instance_id'] !== original.owner.instance_id || labels['crabot.runtime_id'] !== original.owner.runtime_id
      || labels['crabot.commitment_id'] !== original.commitment_id) return unverified()
    const sidecar = labels['opensandbox.io/egress-sidecar-for']
    const role = sidecar ? 'auxiliary' : 'work', limit = plan.roles?.[role], key = domainId + ':' + role
    if ((sidecar ?? labels['opensandbox.io/id']) !== original.sandbox_id || roles.has(key) || !limit
      || host.CgroupParent !== limit.parent || host.Memory !== limit.memory_bytes || host.MemorySwap !== limit.memory_bytes
      || host.NanoCpus !== limit.nano_cpus || host.PidsLimit !== limit.pids
      || image !== (sidecar ? egressImage : JSON.parse(plan.request_json).image?.uri)) return unverified()
    seen.add(id);roles.add(key);facts.push([id, key])
  }
  for (const domainId of new Set(facts.map(([, key]) => key.split(':')[0]))) {
    const present = objects.filter(object => object.labels['crabot.domain_id'] === domainId)
    const source = deletionFor?.(domainId)
    if (source) {
      if (!Array.isArray(source) || source.length !== 2 || new Set(source.map(object => object.id)).size !== 2
        || present.some(object => { const { state, ...identity } = object;
          const names=['crabot.domain_id','crabot.plan_sha256','crabot.instance_id','crabot.runtime_id','crabot.commitment_id','opensandbox.io/id','opensandbox.io/egress-sidecar-for']
          identity.labels=Object.fromEntries(names.filter(key=>identity.labels[key]!==undefined).map(key=>[key,identity.labels[key]]))
          return !source.some(original => isDeepStrictEqual(original, identity)) })) return unverified()
    } else if (present.length !== 2) return unverified()
  }
  facts.sort(([a], [b]) => a.localeCompare(b))
  return { stopped_objects: facts.length, inventory_sha256: hash(JSON.stringify(facts)),
    retained_object_ids: facts.map(([id]) => id) }
}
