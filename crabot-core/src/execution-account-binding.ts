import { createHash } from 'node:crypto'

interface Account { uid: number; gid: number; user: string; home: string; data_dir: string; port_offset: number; registration_binding?: string }

/** Existing employee bytes stay unchanged. Personal provisioning additionally binds its original installation. */
export function executionAccountBinding(a: Account): string {
  return createHash('sha256').update(JSON.stringify({ uid: a.uid, gid: a.gid, user: a.user, home: a.home, data_dir: a.data_dir, port_offset: a.port_offset,
    ...(a.registration_binding === undefined ? {} : { registration_binding: a.registration_binding }) })).digest('hex')
}
