import { describe, expect, it } from 'vitest'
import { isQualifiedLinuxExecutionArchitecture, parseLinuxExecutionInstalledProfile, type LinuxExecutionInstalledProfile } from './execution-installed-profile.js'
import { renderLinuxExecutionUnits } from './execution-installed-units.js'

// Parser fixture only. These numbers are not a qualified deployment profile.
function profile(): LinuxExecutionInstalledProfile {
  const budget = (memory_bytes: number, pids: number) => ({ memory_bytes, pids, nano_cpus: 1000000000 })
  const wire = { connections: 16, connectionsPerUid: 4, inFlight: 8, inFlightPerUid: 2, inFlightPerConnection: 2,
    frameBytes: 65536, pendingBytes: 131072, requestMs: 90000, idleMs: 120000, requestsPerSecond: 100, requestsPerUidSecond: 20 }
  return { version: 1, arch: 'arm64', image: 'sha256:' + 'a'.repeat(64), capacity: { memory_bytes: 1024, pids: 200 },
    platform: budget(2048, 400), infrastructure: budget(768, 120), helpers: budget(128, 32), work_parent: budget(768, 128),
    core_budget: budget(256, 64), work_baseline: { memory_bytes: 32, pids: 2 }, work_slots_per_instance: 2,
    sandbox_infrastructure: budget(128, 16), services: { control: budget(128, 24), anchor: budget(32, 4), engine: budget(256, 32),
      server: budget(128, 24), uplink: budget(32, 4) }, helper_budget: { ...budget(64, 8), nano_cpus: 500000000, timeout_ms: 30000 }, helper_concurrency: 2,
    slots_max_bytes: 32768, core_wait_ms: 90000, state_limits: { database_bytes: 1048576, journal_bytes: 2097152, record_bytes: 32768,
      records: 256, transaction_bytes: 131072, transaction_records: 32, cache_bytes: 65536, busy_ms: 100 },
    admission: { total: 4, per_instance: 2, wait_ms: 1000 },
    wire: { control: { ...wire, inFlightPerUid: 3, inFlightPerConnection: 3 }, startup: { ...wire } },
    workload: { work: { ...budget(512, 64), nano_cpus: 500000000 }, auxiliary: { ...budget(128, 16), nano_cpus: 500000000 }, runtime_bytes: 64 } }
}

describe('sealed execution profile and fixed units', () => {
  it('accepts the two supported Linux build architectures and rejects other architectures', () => {
    expect(isQualifiedLinuxExecutionArchitecture('arm64')).toBe(true)
    expect(isQualifiedLinuxExecutionArchitecture('x64')).toBe(true)
    for (const arch of ['arm', 'ia32', 'mips', 'ppc64', 's390x'] as const) {
      expect(isQualifiedLinuxExecutionArchitecture(arch)).toBe(false)
    }
  })

  it('copies a closed, finite profile without creating host configuration', () => {
    const input = profile(), parsed = parseLinuxExecutionInstalledProfile(input)
    input.services.control.memory_bytes++
    expect(parsed.services.control.memory_bytes).toBe(128)
    expect(parsed).not.toBe(input)
  })
  it.each(['program', 'path', 'uid', 'api_key'])('refuses employee or machine-specific %s fields', field => {
    expect(() => parseLinuxExecutionInstalledProfile({ ...profile(), [field]: '/tmp/anything' })).toThrow(/profile/)
  })
  it.each([
    (p: LinuxExecutionInstalledProfile) => { p.platform.memory_bytes = 1024 },
    (p: LinuxExecutionInstalledProfile) => { p.infrastructure.pids = 16 },
    (p: LinuxExecutionInstalledProfile) => { p.helpers.memory_bytes = 64 },
    (p: LinuxExecutionInstalledProfile) => { p.work_parent.memory_bytes = 1024 },
    (p: LinuxExecutionInstalledProfile) => { p.work_slots_per_instance = 64 },
    (p: LinuxExecutionInstalledProfile) => { p.workload.auxiliary.pids = 128 },
    (p: LinuxExecutionInstalledProfile) => { p.workload.runtime_bytes = 1024 },
    (p: LinuxExecutionInstalledProfile) => { p.services.engine.nano_cpus = 10000001 },
    (p: LinuxExecutionInstalledProfile) => { p.helper_budget.timeout_ms = 30001 },
    (p: LinuxExecutionInstalledProfile) => { p.helper_budget.nano_cpus = 1000000000 },
    (p: LinuxExecutionInstalledProfile) => { p.state_limits.database_bytes = 12345 },
    (p: LinuxExecutionInstalledProfile) => { p.wire.control.pendingBytes = 65536 },
    (p: LinuxExecutionInstalledProfile) => { p.wire.control.inFlightPerConnection = 2 },
    (p: LinuxExecutionInstalledProfile) => { p.wire.startup.inFlightPerUid = 1;p.wire.startup.inFlightPerConnection = 1 },
    (p: LinuxExecutionInstalledProfile) => { p.wire.startup.connectionsPerUid = 1 },
  ])('rejects an uncovered or unrepresentable budget', change => {
    const p = profile();change(p)
    expect(() => parseLinuxExecutionInstalledProfile(p)).toThrow(/profile/)
  })
  it('selects the personal Root entry using the verified install mode and preserves the service budget', () => {
    const root = '/opt/crabot-user-sandbox/releases/' + 'c'.repeat(64)
    const python = root + '/runtime/bin/python3'
    const system = renderLinuxExecutionUnits(root, profile(), python, 'system')
    const personal = renderLinuxExecutionUnits(root, profile(), python, 'user')
    expect(personal.control).toContain('ExecStart=:"' + root + '/bin/crabot" "_execution-user-service"')
    expect(personal.control.replace('"_execution-user-service"', '"_execution-service"')).toEqual(system.control)
    for (const role of ['anchor', 'uplink', 'server'] as const) expect(personal[role]).toEqual(system[role])
    expect(personal.engine).toContain('PrivateMounts=no\n')
    expect(system.engine).toEqual(personal.engine.replace('PrivateMounts=no\n', 'PrivateMounts=yes\n'))
    expect(renderLinuxExecutionUnits(root, profile(), python)).toEqual(system)
    expect(() => renderLinuxExecutionUnits(root, profile(), python, 'other' as 'user')).toThrow(/mode/)
  })
  it('renders only fixed programs in the selected release, with both management and service limits', () => {
    const root = '/opt/crabot/releases/' + 'b'.repeat(64), units = renderLinuxExecutionUnits(root, profile(), root + '/python/bin/python3')
    expect(units.control).toContain('ExecStart=:"' + root + '/bin/crabot" "_execution-service"')
    expect(units.engine).toContain('JoinsNamespaceOf=crabot-execution-network.service')
    expect(units.engine).toContain('Environment="PATH=' + root + '/.execution-runtime/bin:/usr/sbin:/usr/bin:/sbin:/bin"')
    expect(units.server).toContain('ExecStart=:"' + root + '/bin/crabot" "_execution-server"')
    // The trusted bootstrap needs the manager bus and original unit definitions.
    // The Python handoff hides /run and /etc before dropping to slirp's uid.
    expect(units.uplink).not.toContain('BindReadOnlyPaths=')
    expect(units.uplink).toContain('ProtectSystem=strict\nProtectHome=yes\nPrivateTmp=yes\n')
    expect(units.control).toContain('After=crabot-execution-engine.service crabot-execution-server.service crabot-execution-uplink.service\n')
    for (const [role, text] of Object.entries(units)) {
      expect(text).toContain('MemorySwapMax=0\nTasksMax=')
      expect(text).toContain('Restart=no\nKillMode=' + (role === 'control' ? 'mixed' : 'control-group') + '\nSendSIGKILL=no\n')
      expect(text).toContain('UnsetEnvironment=NODE_OPTIONS NODE_PATH LD_PRELOAD LD_LIBRARY_PATH LD_AUDIT PYTHONPATH PYTHONHOME')
    }
  })
  it('quotes systemd specifiers and refuses paths outside the verified release', () => {
    const root = '/opt/crabot/percent% space', p = profile()
    expect(renderLinuxExecutionUnits(root, p, root + '/python')[ 'control' ]).toContain('/opt/crabot/percent%% space/bin/crabot')
    for (const python of ['/usr/bin/python3', root + '/../python', root + '/python\nUser=other']) {
      expect(() => renderLinuxExecutionUnits(root, p, python)).toThrow(/Unverified/)
    }
    expect(() => renderLinuxExecutionUnits('/opt/first:/user/other', p, '/opt/first:/user/other/python')).toThrow(/Unverified/)
  })
  it.each(['control', 'engine', 'server'] as const)('places %s namespace joining in Unit so systemd actually applies it', role => {
    const root = '/opt/crabot/releases/' + 'b'.repeat(64)
    const [unit, service] = renderLinuxExecutionUnits(root, profile(), root + '/python/bin/python3')[role].split('\n[Service]\n')
    expect(unit).toContain('JoinsNamespaceOf=crabot-execution-network.service\n')
    expect(service).not.toContain('JoinsNamespaceOf=')
    expect(service).toContain('PrivateNetwork=yes\nPrivateMounts=' + (role === 'engine' ? 'yes' : 'no') + '\n')
  })
})
