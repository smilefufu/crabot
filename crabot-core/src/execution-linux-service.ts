import { isDeepStrictEqual } from 'node:util'
import type { WorkerProcessIdentity } from 'crabot-shared'
import type { ExecutionResourceBaseline, ExecutionResourceVector } from './execution-resource-types.js'
import type { ExecutionControlContext } from './execution-control-dispatch.js'
import type { ExecutionControlStatus } from './execution-control-types.js'
import type { ExecutionControlLimits } from './execution-control-server.js'
import type { LinuxExecutionResourceHelperPolicy } from './execution-opensandbox-types.js'
import { DurableExecutionResourceLedger } from './durable-execution-resource-ledger.js'
import { DurableExecutionDomainRegistry } from './durable-execution-domain-registry.js'
import { LinuxExecutionSlots } from './execution-linux-slots.js'
import { LinuxExecutionResourceSupervisor } from './execution-linux-resource-supervisor.js'
import { LinuxExecutionManagedCoreLauncher } from './execution-managed-core-launcher.js'
import { LinuxExecutionManagedCoreAuthority } from './execution-managed-core-authority.js'
import { PrivateExecutionJournal } from './private-execution-journal.js'
import { ExecutionResourceAdmission } from './execution-resource-admission.js'
import { ExecutionOpenSandboxClient } from './execution-opensandbox-client.js'
import { ExecutionOpenSandboxBackend } from './execution-opensandbox-backend.js'
import { LinuxExecutionResources } from './execution-linux-resources.js'
import { ExecutionDomainCoordinator } from './execution-domain-coordinator.js'
import { ExecutionControlAuthority } from './execution-control-authority.js'
import { ExecutionControlDispatch } from './execution-control-dispatch.js'
import { ExecutionControlServer } from './execution-control-server.js'
import { ExecutionStartupControl } from './execution-startup-control.js'
import { ExecutionStartupServer } from './execution-startup-server.js'
import { ExecutionControlError } from './execution-control-protocol.js'

type CoreConfiguration = ConstructorParameters<typeof LinuxExecutionManagedCoreLauncher>[0]
type Account = CoreConfiguration['account']
type Native = ConstructorParameters<typeof LinuxExecutionManagedCoreAuthority>[0] & { inspectPeer(fd: number): WorkerProcessIdentity | null }
interface Configuration {
  state: string
  plans: string
  boot_id: string
  programs: { node: string; controller: string; core: string }
  capacity: ExecutionResourceVector
  instance_limits: ReadonlyMap<string, ExecutionResourceVector>
  baselines: ReadonlyArray<ExecutionResourceBaseline>
  work_slots: ConstructorParameters<typeof LinuxExecutionSlots>[2]
  controls: ReadonlyArray<Omit<CoreConfiguration, 'node' | 'controller_entry' | 'core_entry'>>
  helper: LinuxExecutionResourceHelperPolicy
  platform: ConstructorParameters<typeof ExecutionOpenSandboxClient>[0]
  resources: { installation: ConstructorParameters<typeof LinuxExecutionResources>[0]; inventory: ConstructorParameters<typeof LinuxExecutionResources>[1] }
  records: { ledger_bytes: number; domain_bytes: number; slot_bytes: number }
  admission: { total: number; per_instance: number; wait_ms: number }
  wire: { control: ExecutionControlLimits; startup: ExecutionControlLimits }
}
interface Dependencies {
  native: Native
  registry: { read(): ReadonlyArray<Account>; verifyAccount(account: Account): Pick<Account, 'uid' | 'gid' | 'user' | 'home'> }
  qualifyControl(): Promise<boolean>
  qualifyInstallation(): Promise<boolean>
  checkPolicy(context: ExecutionControlContext): Promise<Omit<ExecutionControlStatus, 'owner'>>
  assertAvailable(peer: WorkerProcessIdentity, uid: number, method: 'start_core' | 'stop_core'): void | Promise<void>
}

/** The fixed entrypoint calls this only inside listenExecutionServices' OS-lock factory. Recovery loads, never initializes. */
export async function createLinuxExecutionServices(configuration: Configuration, dependencies: Dependencies, generation: string, assertOwner: () => void) {
  assertOwner()
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || await dependencies.qualifyControl() !== true) throw new ExecutionControlError('NOT_READY')
  assertOwner()
  const c = configuration, d = dependencies
  const accounts = () => { assertOwner();return d.registry.read() }
  const verifyAccount = (expected: Account): boolean => {
    try {
      assertOwner()
      const current = accounts().find(a => a.uid === expected.uid)
      if (!current?.enabled || !['uid','gid','user','home','data_dir','port_offset'].every(key => current[key as keyof Account] === expected[key as keyof Account])) return false
      const actual = d.registry.verifyAccount(current)
      return ['uid','gid','user','home'].every(key => actual[key as keyof typeof actual] === expected[key as keyof Account])
    } catch { return false }
  }
  const ledger = new DurableExecutionResourceLedger(c.state, c.capacity, c.instance_limits, c.records.ledger_bytes, c.baselines)
  const domains = new DurableExecutionDomainRegistry(c.state, ledger, c.records.domain_bytes)
  const slots = new LinuxExecutionSlots(c.state, ledger, c.work_slots, c.records.slot_bytes)
  const controls = c.controls.map(item => ({ baseline_id: item.baseline_id, instance_id: item.instance_id, uid: item.account.uid,
    parent: item.launch.parent, identity: item.launch.parent_identity }))
  const supervisor = new LinuxExecutionResourceSupervisor(c.state, slots, c.helper, controls)
  const launchers = new Map<number, LinuxExecutionManagedCoreLauncher>()
  for (const item of c.controls) {
    if (launchers.has(item.account.uid)) throw new ExecutionControlError('NOT_READY')
    const current = accounts().find(a => a.uid === item.account.uid)
    if (!current || !['uid','gid','user','home','data_dir','port_offset'].every(key => current[key as keyof Account] === item.account[key as keyof Account])) throw new ExecutionControlError('NOT_READY')
    const journal = new PrivateExecutionJournal<ReturnType<LinuxExecutionManagedCoreLauncher['snapshot']>>(c.state, 'core-' + item.baseline_id + '.json', 16384)
    // The profile fixes the binding/capacity; the current registry's enabled flag is checked on every start.
    const launcher = new LinuxExecutionManagedCoreLauncher({ ...item, account: { ...item.account, enabled: true }, node: c.programs.node,
      controller_entry: c.programs.controller, core_entry: c.programs.core }, journal, {
      native: d.native, ledger, assertOwner, qualifyInstallation: () => d.qualifyInstallation(), verifyAccount,
      prepareParent: async (record, launch) => {
        assertOwner()
        if (record.baseline_id !== item.baseline_id || !isDeepStrictEqual(launch, item.launch)) throw new ExecutionControlError('NOT_READY')
        await supervisor.prepareControl(record.baseline_id);assertOwner();return true
      },
    })
    launchers.set(item.account.uid, launcher)
  }
  const admission = new ExecutionResourceAdmission(ledger, c.admission.total, c.admission.per_instance)
  let platform: ExecutionOpenSandboxClient | undefined, backend: ExecutionOpenSandboxBackend | undefined
  try {
    platform = new ExecutionOpenSandboxClient(c.platform)
    const resources = new LinuxExecutionResources(c.resources.installation, c.resources.inventory, platform, d.native, slots, supervisor)
    backend = new ExecutionOpenSandboxBackend(c.plans, platform, resources, record => {
      assertOwner()
      const actual = domains.snapshot().domains.find(r => r.domain_id === record.domain_id)
      if (!actual || actual.state === 'stopped') return
      domains.markUnknown(actual)
      const held = ledger.snapshot().commitments.find(commitment => commitment.commitment_id === actual.commitment_id)
      if (held && held.state !== 'reserved') ledger.markUnknown(actual)
    })
    const coordinator = new ExecutionDomainCoordinator(ledger, domains, admission, backend, async context => {
      assertOwner();const status = await d.checkPolicy(context);assertOwner();return status
    }, c.admission.wait_ms)
    const births = new LinuxExecutionManagedCoreAuthority(d.native, id => {
      for (const launcher of launchers.values()) { const birth = launcher.lookup(id);if (birth) return birth }
      return undefined
    }, c.programs.node, c.programs.controller, c.programs.core)
    const authority = new ExecutionControlAuthority(d.native, accounts, c.programs.node, c.programs.core, c.boot_id, births.verify)
    const startup = new ExecutionStartupControl({ native: d.native, accounts, launchers, domains, ledger, slots, coordinator, assertOwner,
      assertAvailable: (peer, uid, method) => d.assertAvailable(peer, uid, method) })
    const controlServer = new ExecutionControlServer(generation, authority, fd => d.native.inspectPeer(fd), new ExecutionControlDispatch(coordinator), c.wire.control)
    const startupServer = new ExecutionStartupServer(generation, startup, fd => d.native.inspectPeer(fd), c.wire.startup)
    return { control: controlServer, startup: startupServer, close: async () => {
      assertOwner();admission.close();backend!.close();assertOwner()
    } }
  } catch (error) {
    admission.close();if (backend) backend.close();else platform?.close()
    throw error
  }
}
