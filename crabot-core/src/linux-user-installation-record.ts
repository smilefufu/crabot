import path from 'node:path'
import { createHash } from 'node:crypto'
import { RuntimeRpcError } from 'crabot-shared'
import type { LinuxUserInstallationRecord, LinuxUserInstallationSelection } from './linux-user-installation-types.js'

type Identity = Pick<LinuxUserInstallationRecord, 'machine_id' | 'account'>
const closed = (value: unknown, fields: string): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join(',') === fields
const uid = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 0xfffffffe
const canonical = (value: unknown): value is string => typeof value === 'string' && Buffer.byteLength(value) <= 4096
  && value === path.resolve(value) && value !== path.parse(value).root && !/[\u0000-\u001f\u007f]/.test(value)
const unavailable = (): never => { throw new RuntimeRpcError('NOT_READY', '本机个人安装登记无法核验，请核对原安装及本机准备状态。') }

/** Structural copies only; these never prove an OS identity, publication or sandbox readiness. */
export function copyLinuxUserInstallationIdentity(value: unknown): Identity {
  if (!closed(value, 'account,machine_id') || typeof value.machine_id !== 'string' || !/^[a-f0-9]{32}$/.test(value.machine_id)) return unavailable()
  const a = value.account
  if (!closed(a, 'gid,home,uid,user') || !uid(a.uid) || a.uid === 0 || !uid(a.gid) || typeof a.user !== 'string'
    || a.user.length === 0 || Buffer.byteLength(a.user) > 256 || /[\s\u0000-\u001f\u007f/:]/.test(a.user) || !canonical(a.home)) return unavailable()
  return { machine_id: value.machine_id, account: { uid: a.uid, gid: a.gid, user: a.user, home: a.home } }
}

export function copyLinuxUserInstallationSelection(value: unknown): LinuxUserInstallationSelection {
  if (!closed(value, 'core_id,data_dir,source_scope') || !canonical(value.data_dir) || typeof value.core_id !== 'string'
    || !/^[a-f0-9]{64}$/.test(value.core_id) || !['user', 'desktop'].includes(value.source_scope)) return unavailable()
  return { data_dir: value.data_dir, core_id: value.core_id, source_scope: value.source_scope }
}

export function copyLinuxUserInstallationRecord(value: unknown): LinuxUserInstallationRecord {
  if (!closed(value, 'account,core_id,data_dir,installation_id,machine_id,source_scope,version') || value.version !== 1
    || typeof value.installation_id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value.installation_id)) return unavailable()
  return { version: 1, installation_id: value.installation_id,
    ...copyLinuxUserInstallationIdentity({ machine_id: value.machine_id, account: value.account }),
    ...copyLinuxUserInstallationSelection({ data_dir: value.data_dir, core_id: value.core_id, source_scope: value.source_scope }) }
}

/** Stable original installation identity. Qualified Core upgrades keep it; a new installation cannot inherit it. */
export function linuxUserRegistrationBinding(record: LinuxUserInstallationRecord): string {
  const r = copyLinuxUserInstallationRecord(record)
  return createHash('sha256').update(JSON.stringify({ installation_id: r.installation_id, machine_id: r.machine_id,
    account: r.account, data_dir: r.data_dir, source_scope: r.source_scope })).digest('hex')
}
