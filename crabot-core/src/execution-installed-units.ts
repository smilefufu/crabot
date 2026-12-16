import path from 'node:path'
import { parseLinuxExecutionInstalledProfile, type LinuxExecutionInstalledProfile, type LinuxExecutionPlatformServiceRole } from './execution-installed-profile.js'

export const executionUnitNames: Record<LinuxExecutionPlatformServiceRole, string> = {
  control: 'crabot-execution.service', anchor: 'crabot-execution-network.service', engine: 'crabot-execution-engine.service',
  server: 'crabot-execution-server.service', uplink: 'crabot-execution-uplink.service',
}
export const executionBootUnitName = 'crabot-execution-boot.service'
const quoted = (s: string) => '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%') + '"'

function assertInstalledRoot(root: string): void {
  if (root !== path.resolve(root) || root === '/' || /[\0\r\n:]/.test(root)) throw new Error('Unverified installed execution root')
}

export function renderLinuxExecutionBootUnit(root: string): string {
  assertInstalledRoot(root)
  return '# Managed by Crabot: fixed execution boot recovery.\n[Unit]\nDescription=Crabot system execution boot recovery\n'
    + 'After=local-fs.target\nRequiresMountsFor=/var/lib/crabot-execution/engine-data\n\n[Service]\nType=oneshot\nRemainAfterExit=yes\n'
    + 'User=root\nGroup=root\nUMask=0077\nWorkingDirectory=/\nNoNewPrivileges=yes\n'
    + 'ExecStart=:' + quoted(path.join(root, 'bin/crabot')) + ' "_execution-boot"\n'
    + 'Slice=crabot.slice\nMemoryAccounting=yes\nCPUAccounting=yes\nTasksAccounting=yes\nMemoryMax=512M\nMemorySwapMax=0\n'
    + 'CPUQuota=100%\nTasksMax=64\nTimeoutStartSec=600\nKillMode=control-group\n'
    + 'UnsetEnvironment=NODE_OPTIONS NODE_PATH LD_PRELOAD LD_LIBRARY_PATH LD_AUDIT PYTHONPATH PYTHONHOME\n'
    + 'StandardOutput=journal\nStandardError=journal\n\n[Install]\nWantedBy=multi-user.target\n'
}

export function linuxExecutionControlArgument(mode: 'system' | 'user' = 'system'): string {
  if (mode === 'system') return '_execution-service'
  if (mode === 'user') return '_execution-user-service'
  throw new Error('Unverified installed execution mode')
}

/** Fixed service programs only; not a general systemd or root command renderer. */
export function renderLinuxExecutionUnits(root: string, profile: LinuxExecutionInstalledProfile, python: string, mode?: 'system' | 'user'): Record<LinuxExecutionPlatformServiceRole, string> {
  assertInstalledRoot(root)
  if (python !== path.resolve(python) || !python.startsWith(root + path.sep) || /[\0\r\n]/.test(python)) throw new Error('Unverified installed execution root')
  const p = parseLinuxExecutionInstalledProfile(profile)
  const commands: Record<LinuxExecutionPlatformServiceRole, string[]> = {
    control: [path.join(root, 'bin/crabot'), linuxExecutionControlArgument(mode)], anchor: ['/usr/bin/sleep', 'infinity'],
    engine: [path.join(root, '.execution-runtime/bin/dockerd'), '--config-file=/var/lib/crabot-execution/daemon.json'],
    server: [path.join(root, 'bin/crabot'), '_execution-server'],
    uplink: [path.join(root, 'bin/crabot'), '_execution-uplink'],
  }
  const shared = 'crabot-execution-infrastructure.slice', platform = 'crabot-execution.slice'
  const values = {} as Record<LinuxExecutionPlatformServiceRole, string>
  for (const role of Object.keys(commands) as LinuxExecutionPlatformServiceRole[]) {
    const b = p.services[role], network = [executionUnitNames.anchor, executionUnitNames.uplink]
    const dependencies = role === 'anchor' ? '' : 'BindsTo=' + executionUnitNames.anchor + '\nAfter=' + executionUnitNames.anchor + '\n'
    const joinsAnchor = !network.includes(executionUnitNames[role])
    const isolateMounts = role === 'engine' && mode !== 'user'
    const namespace = joinsAnchor ? 'PrivateNetwork=yes\nPrivateMounts=' + (isolateMounts ? 'yes' : 'no') + '\n' : ''
    const extra = role === 'anchor' ? 'PrivateNetwork=yes\nPrivateMounts=no\nCapabilityBoundingSet=\n'
      : role === 'engine' ? 'CapabilityBoundingSet=~CAP_MAC_ADMIN\n'
        : role === 'uplink' ? 'CapabilityBoundingSet=CAP_SYS_ADMIN CAP_NET_ADMIN CAP_SETUID CAP_SETGID CAP_SETPCAP CAP_SYS_CHROOT\nProtectSystem=strict\nProtectHome=yes\nPrivateTmp=yes\n' : ''
    const servicePath = role === 'engine' ? path.join(root, '.execution-runtime/bin') + ':/usr/sbin:/usr/bin:/sbin:/bin' : '/usr/bin:/bin'
    values[role] = '# Managed by Crabot: fixed execution infrastructure.\n[Unit]\nDescription=Crabot execution ' + role + '\n' + dependencies
      + (role === 'control' ? 'After=' + [executionUnitNames.engine, executionUnitNames.server, executionUnitNames.uplink].join(' ') + '\n' : '')
      + (joinsAnchor ? 'JoinsNamespaceOf=' + executionUnitNames.anchor + '\n' : '')
      + 'StartLimitIntervalSec=300\nStartLimitBurst=3\n\n[Service]\nType=exec\nUser=root\nGroup=root\nUMask=0077\nWorkingDirectory=/\n'
      + 'ExecStart=:' + commands[role].map(quoted).join(' ') + '\nRestart=no\nKillMode=' + (role === 'control' ? 'mixed' : 'control-group')
      + '\nSendSIGKILL=no\nTimeoutStopSec=90\n'
      + 'Slice=' + (role === 'anchor' || role === 'uplink' ? platform : shared) + '\nNoNewPrivileges=yes\n'
      + 'MemoryAccounting=yes\nCPUAccounting=yes\nTasksAccounting=yes\nMemoryMax=' + b.memory_bytes + '\nMemorySwapMax=0\nTasksMax=' + b.pids + '\n'
      + 'CPUQuota=' + b.nano_cpus / 10000000 + '%\nCPUQuotaPeriodSec=100ms\n'
      + 'Environment=' + quoted('PATH=' + servicePath) + ' "LANG=C.UTF-8"\nUnsetEnvironment=NODE_OPTIONS NODE_PATH LD_PRELOAD LD_LIBRARY_PATH LD_AUDIT PYTHONPATH PYTHONHOME\n'
      + 'StandardOutput=journal\nStandardError=journal\nLogRateLimitIntervalSec=30s\nLogRateLimitBurst=100\n' + namespace + extra
  }
  return values
}
