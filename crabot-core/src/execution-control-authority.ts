import { createHash } from 'node:crypto'
import path from 'node:path'
import type { WorkerProcessIdentity } from 'crabot-shared'
import type { ExecutionResourceOwner } from './execution-resource-types.js'
import { ExecutionControlError } from './execution-control-protocol.js'

interface RegisteredExecutionAccount {
  uid: number
  data_dir: string
  enabled: boolean
}
interface ExecutionPeerInspector {
  inspectProcess(pid: number): WorkerProcessIdentity | null
  inspectProcessArguments(pid: number): string[]
}
export interface ExecutionControlActor {
  uid: number
  peer: WorkerProcessIdentity
  owner: ExecutionResourceOwner
}

const same = (left: WorkerProcessIdentity, right: WorkerProcessIdentity | null) => !!right
  && left.pid === right.pid && left.parent === right.parent && left.owner === right.owner && left.started === right.started && left.executable === right.executable
const hash = (text: string) => createHash('sha256').update(text).digest('hex')

/** Names the observed process. Only the server's original managed birth can authorize it. */
export function executionControlOwner(peer: WorkerProcessIdentity, dataDir: string, bootId: string): ExecutionResourceOwner {
  return { instance_id: hash(peer.owner+'\0'+dataDir), runtime_id: hash(bootId+'\0'+peer.owner+'\0'+peer.pid+'\0'+peer.started) }
}

/** Native identity, administrator inventory and current managed birth; no employee JSON or frame claims. */
export class ExecutionControlAuthority {
  constructor(private readonly native: ExecutionPeerInspector, private readonly accounts: () => ReadonlyArray<RegisteredExecutionAccount>,
    private readonly node: string, private readonly coreEntry: string, private readonly bootId: string,
    private readonly verifyManaged: (peer: WorkerProcessIdentity, instance_id: string) => boolean) {
    if (!path.isAbsolute(node) || path.normalize(node) !== node || !path.isAbsolute(coreEntry) || path.normalize(coreEntry) !== coreEntry
      || !bootId || /[\0\r\n]/.test(node+coreEntry+bootId) || typeof verifyManaged !== 'function') throw new Error('Invalid trusted execution authority configuration')
  }

  authorize(peer: WorkerProcessIdentity): ExecutionControlActor {
    try {
      if (!peer || !/^[1-9][0-9]*$/.test(peer.owner) || !Number.isSafeInteger(peer.pid) || peer.pid < 1
        || peer.executable !== this.node || !same(peer,this.native.inspectProcess(peer.pid))) throw new Error('peer')
      const uid = Number(peer.owner)
      if (!Number.isSafeInteger(uid) || uid > 0xfffffffe) throw new Error('uid')
      const entries = this.accounts().filter(entry => entry.uid === uid)
      if (entries.length !== 1 || !entries[0].enabled || !path.isAbsolute(entries[0].data_dir)
        || path.normalize(entries[0].data_dir) !== entries[0].data_dir || entries[0].data_dir === '/' || /[\0\r\n]/.test(entries[0].data_dir)) throw new Error('account')
      const args = this.native.inspectProcessArguments(peer.pid)
      if (args.length !== 2 || args[0] !== this.node || args[1] !== this.coreEntry || !same(peer,this.native.inspectProcess(peer.pid))) throw new Error('entry')
      const owner = executionControlOwner(peer, entries[0].data_dir, this.bootId)
      if (this.verifyManaged(peer,owner.instance_id) !== true || !same(peer,this.native.inspectProcess(peer.pid))) throw new Error('birth')
      return Object.freeze({ uid, peer: Object.freeze({ ...peer }), owner: Object.freeze(owner) })
    } catch { throw new ExecutionControlError('UNAUTHORIZED') }
  }

  revalidate(actor: ExecutionControlActor): void {
    const current = this.authorize(actor.peer)
    if (current.owner.instance_id !== actor.owner.instance_id || current.owner.runtime_id !== actor.owner.runtime_id) {
      throw new ExecutionControlError('STALE_INSTANCE')
    }
  }
}
