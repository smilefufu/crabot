import fs from 'node:fs'
import path from 'node:path'
import { homedir } from 'node:os'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { ExecutionControlReasonCode } from 'crabot-shared/dist/execution-protection-status.js'
import { MacUserVmPhysicalOwner, macVmFacility, macVmRegistration, type MacUserVmSelectedInstallation } from './macos-user-vm-physical-owner.js'

function present(file: string): boolean {
  try { fs.lstatSync(file); return true } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
}
function stamp(file: string) {
  const s = fs.lstatSync(file, { bigint: true })
  if (!s.isFile() || s.nlink !== 1n || (s.mode & 0o022n) !== 0n || fs.realpathSync(file) !== file) throw Error('unverified local installation')
  return [s.dev, s.ino, s.uid, s.mode, s.size, s.mtimeNs, s.ctimeNs]
}
const missingRegistration = Symbol('missing original VM registration')

/** Called by the managed Core only after its parent has published its original OS birth. */
export async function selectedMacUserVmCore(coreRoot: string, dataDir: string): Promise<MacUserVmSelectedInstallation | undefined> {
  if (process.platform !== 'darwin') return undefined
  const { assertSelectedCli } = require('../../scripts/lib/cli-location.cjs')
  const mac = require('../../scripts/lib/mac-app-binding.cjs'), management = require('../../scripts/lib/desktop-management.cjs')
  const app = mac.macAppPathForCore(coreRoot) as string | null
  const cli = !app && assertSelectedCli(coreRoot)
  if (!app && cli?.scope !== 'user') return undefined
  if (fs.realpathSync(coreRoot) !== coreRoot || management.requireExistingDataRoot(dataDir) !== dataDir) throw Error('unverified selected installation')
  const scope = app ? 'desktop' : 'user', installRoot = app ?? cli.root
  const registrationDir = app ? path.dirname(mac.bindingFile(homedir())) : installRoot
  const registration = path.join(registrationDir, macVmRegistration)
  if (!present(registration)) {
    if ([macVmFacility, '.macos-user-vm-preparing', 'macos-vm-initialization.json', 'macos-vm-initialization.json.tmp'].some(name => present(path.join(dataDir, name)))
      || present(path.join(registrationDir, 'macos-vm-installation.pending'))) throw missingRegistration
    return undefined
  }
  const checkSelection = () => {
    if (app) {
      const bound = mac.readMacAppBinding()
      if (mac.macAppForCore(coreRoot) !== app || bound?.app_path !== app || bound.data_dir !== dataDir) throw Error('unverified original App')
    } else {
      const selected = assertSelectedCli(coreRoot)
      if (selected?.scope !== 'user' || selected.root !== installRoot || selected.id !== cli.id) throw Error('unverified original CLI')
    }
  }
  checkSelection()
  const identity = require('../../scripts/lib/process-identity.cjs')
  const expectedNode = fs.realpathSync(process.execPath), entry = path.join(coreRoot, 'crabot-core/dist/main.js')
  const relativeNode = path.relative(coreRoot, expectedNode), manifestPath = path.join(coreRoot, 'product-runtime.json')
  if (relativeNode.startsWith('..' + path.sep) || relativeNode === '..' || path.isAbsolute(relativeNode)) throw Error('unverified original Core executable')
  const files = [path.join(coreRoot, 'core-release.json'), path.join(coreRoot, 'core-files.json'), manifestPath, entry, expectedNode,
    app ? mac.bindingFile(homedir()) : path.join(dataDir, 'cli-managed.json')]
  const fixed = files.map(stamp)
  const { verifyMacUserVmRelease } = require('../../scripts/lib/macos-vm-release.cjs')
  const release = await verifyMacUserVmRelease({ coreRoot, dataDir, installRoot, scope })
  if (!app && release.inventory_sha256 !== cli.id) throw Error('unverified selected installation')
  // The complete selected inventory has just hashed this manifest and the executable.
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')), declared = manifest.executables?.node
  if (typeof declared !== 'string' || path.isAbsolute(declared) || path.posix.normalize(declared) !== declared
    || declared.split('/').includes('..') || !manifest.files?.[declared]
    || fs.realpathSync(path.join(coreRoot, declared)) !== expectedNode) throw Error('unverified original Core executable')
  const { readInstanceRuntime } = require('../../scripts/lib/instance-runtime-record.cjs')
  const local = readInstanceRuntime(dataDir), ownerUid = process.getuid!()
  const assertCurrent = () => {
    checkSelection()
    const next = readInstanceRuntime(dataDir), self = identity.inspectProcess(process.pid)
    if (!ownerUid || process.geteuid!() !== ownerUid || process.env.NODE_OPTIONS || Object.keys(process.env).some(key => key.startsWith('DYLD_'))
      || !local?.mm || !isDeepStrictEqual(next, local) || local.install_root !== coreRoot || local.data_dir !== dataDir
      || local.instance_id !== createHash('sha256').update(String(ownerUid) + '\0' + dataDir).digest('hex')
      || !identity.sameProcess(local.mm, self) || self?.owner !== String(ownerUid) || self.executable !== expectedNode
      || self.parent !== local.controller.pid || !identity.sameProcess(local.controller, identity.inspectProcess(local.controller.pid))
      || !isDeepStrictEqual(identity.inspectProcessArguments(process.pid), [expectedNode, entry])
      || !isDeepStrictEqual(files.map(stamp), fixed)) throw Error('unverified original Core')
  }
  assertCurrent()
  return { installRoot, coreRoot, dataDir, registrationDir, scope, releaseId: release.inventory_sha256,
    node: expectedNode, coreGeneration: local.generation, assertCurrent }
}

interface MacCoreVmRecovery { reason?: ExecutionControlReasonCode; owner?: MacUserVmPhysicalOwner }

export function retainMacUserVmOwner(selected: MacUserVmSelectedInstallation): MacCoreVmRecovery {
  const physical = new MacUserVmPhysicalOwner(selected)
  try {
    const reason = physical.recoverStatusReason()
    if (!reason) return { owner: physical }
    physical.close()
    return { reason }
  } catch (error) { physical.close(); throw error }
}

export async function retainMacUserVmForCore(coreRoot: string, dataDir: string): Promise<MacCoreVmRecovery> {
  try {
    const selected = await selectedMacUserVmCore(coreRoot, dataDir)
    return selected ? retainMacUserVmOwner(selected) : {}
  } catch (error) { return { reason: error === missingRegistration ? 'STORAGE_UNAVAILABLE' : 'CONTROL_UNVERIFIED' } }
}

/** One-shot diagnostics must never keep the installation writer. */
export async function recoverMacUserVmForCore(coreRoot: string, dataDir: string): Promise<ExecutionControlReasonCode | undefined> {
  const { owner, reason } = await retainMacUserVmForCore(coreRoot, dataDir)
  owner?.close()
  return reason
}
