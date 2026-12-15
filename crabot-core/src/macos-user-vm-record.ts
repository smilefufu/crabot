import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { WorkerProcessIdentity } from 'crabot-shared'
import type { MacUserVmInitialization, MacUserVmOriginalFile, MacUserVmOriginalIntent, MacUserVmOwnerBinding, MacUserVmOwnerRecord } from './macos-user-vm-types.js'

type Fields = Record<string, unknown>
const closed = (value: unknown, fields: string): value is Fields => !!value && typeof value === 'object'
  && !Array.isArray(value) && Object.keys(value).sort().join(',') === fields
const uuid = (value: unknown) => typeof value === 'string' && value !== '00000000-0000-0000-0000-000000000000'
  && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value)
const digest = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const integer = (value: unknown, minimum = 1, maximum = Number.MAX_SAFE_INTEGER): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum && value <= maximum
const id = (value: unknown) => typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value)
const absolute = (value: unknown): value is string => typeof value === 'string' && value.length <= 4096
  && !/[\0\r\n]/.test(value) && value === path.resolve(value) && value !== '/'
const processId = (value: unknown, owner: number): value is WorkerProcessIdentity =>
  closed(value, 'executable,owner,parent,pid,started') && integer(value.pid, 2, 2147483647) && integer(value.parent, 1, 2147483647)
  && value.owner === String(owner) && typeof value.started === 'string' && /^[1-9][0-9]{0,19}:(?:0|[1-9][0-9]{0,5})$/.test(value.started)
  && absolute(value.executable)
function file(value: unknown, disk = false): value is MacUserVmOriginalFile {
  if (!closed(value, disk ? 'bytes,device,inode,persistent' : 'device,inode,persistent') || !id(value.device) || !id(value.inode)
    || disk && !integer(value.bytes)) return false
  const p = value.persistent
  return p === null || closed(p, 'birth_nanoseconds,birth_seconds,link_id,volume_uuid')
    && uuid(p.volume_uuid) && id(p.link_id) && id(p.birth_seconds) && integer(p.birth_nanoseconds, 0, 999999999)
}
export function isMacUserVmOwnerBinding(value: unknown): value is MacUserVmOwnerBinding {
  return closed(value, 'data_dir,data_identity,facility_identity,install_identity,install_root,install_scope,installation_id,instance_id,machine_binding_sha256,owner_uid,writer_identity')
    && uuid(value.installation_id) && digest(value.instance_id) && digest(value.machine_binding_sha256) && integer(value.owner_uid, 1, 0xfffffffe)
    && (value.install_scope === 'desktop' || value.install_scope === 'user') && absolute(value.install_root) && absolute(value.data_dir)
    && file(value.install_identity) && file(value.data_identity) && file(value.facility_identity) && file(value.writer_identity)
}
export { file as isMacUserVmOriginalFile }
export const macVmInitialization = 'macos-vm-initialization.json'
export function isMacUserVmInitialization(value: unknown): value is MacUserVmInitialization {
  const withDisk = !!value && typeof value === 'object' && 'first_disk' in value
  if (!closed(value, withDisk ? 'binding,first_disk,host_boot_id,registration_source,release_id,version'
    : 'binding,host_boot_id,registration_source,release_id,version')) return false
  return value.version === 1 && isMacUserVmOwnerBinding(value.binding) && uuid(value.host_boot_id) && digest(value.release_id)
    && (value.registration_source === null || file(value.registration_source))
    && (!withDisk || value.first_disk === null && value.registration_source === null || file(value.first_disk, true))
}
export function isMacUserVmOriginalIntent(value: unknown, owner: number): value is MacUserVmOriginalIntent {
  if (!closed(value, 'core,core_generation,cpu_count,disk,host_boot_id,initrd_sha256,kernel_sha256,memory_bytes,native,native_executable,native_sha256,selected_core_id,terminal,vm_id')
    || !uuid(value.vm_id) || !uuid(value.host_boot_id) || !uuid(value.core_generation) || !processId(value.core, owner)
    || !digest(value.selected_core_id) || !absolute(value.native_executable) || path.basename(value.native_executable) !== 'crabot-user-sandbox-vm'
    || !digest(value.native_sha256) || !digest(value.kernel_sha256) || !digest(value.initrd_sha256)
    || !integer(value.cpu_count) || !integer(value.memory_bytes) || value.memory_bytes % 1048576 !== 0
    || !file(value.disk, true) || !file(value.terminal)
    || value.disk.device === value.terminal.device && value.disk.inode === value.terminal.inode) return false
  return value.native === null || processId(value.native, owner) && value.native.pid !== value.core.pid
    && value.native.parent === value.core.pid && value.native.executable === value.native_executable
}
export function isMacUserVmOwnerRecord(value: unknown): value is MacUserVmOwnerRecord {
  const withPrevious = !!value && typeof value === 'object' && 'previous_terminal' in value
  if (!closed(value, withPrevious ? 'binding,original,physical_outcome,previous_terminal,version' : 'binding,original,physical_outcome,version')) return false
  if (value.version !== 1 || !isMacUserVmOwnerBinding(value.binding)) return false
  if (value.original === null) return !withPrevious && value.physical_outcome === null
  if (withPrevious) {
    const prior = value.previous_terminal
    if (!closed(prior, 'host_boot_id,sha256,terminal') || !uuid(prior.host_boot_id) || !digest(prior.sha256) || !file(prior.terminal)) return false
  }
  return isMacUserVmOriginalIntent(value.original, value.binding.owner_uid)
    && (value.physical_outcome === 'held' || value.original.native !== null
      && (value.physical_outcome === 'stopped' || value.physical_outcome === 'not_started' || value.physical_outcome === 'host_rebooted'))
}

/** The device number is meaningful within the original boot. Stable APFS identity is compulsory across boots. */
export function sameMacVmOriginalFile(original: MacUserVmOriginalFile, observed: MacUserVmOriginalFile, acrossBoot: boolean): boolean {
  if (original.inode !== observed.inode || !acrossBoot && original.device !== observed.device) return false
  return original.persistent === null ? !acrossBoot : isDeepStrictEqual(original.persistent, observed.persistent)
}
