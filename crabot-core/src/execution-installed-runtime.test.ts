import fs from 'node:fs'
import { afterEach, expect, it, vi } from 'vitest'
import { createInstalledLinuxExecutionServices } from './execution-installed-runtime.js'
import { executionUnitNames } from './execution-installed-units.js'
import { LinuxExecutionObjectCapacity } from './execution-linux-object-capacity.js'

const claim = vi.hoisted(() => vi.fn())
vi.mock('./execution-linux-service-authority.js', () => ({ LinuxExecutionServiceAuthority: class {
  constructor(_native: unknown, private readonly definition: { unit: string }) {}
  claim() { return claim(this.definition.unit) }
} }))
vi.mock('./execution-installed-profile.js', () => ({
  parseLinuxExecutionInstalledProfile: () => ({ arch: process.arch === 'x64' ? 'amd64' : process.arch, services: {} }),
}))
vi.mock('./execution-installed-units.js', async original => ({
  ...await original<typeof import('./execution-installed-units.js')>(),
  renderLinuxExecutionUnits: () => ({ control: '', anchor: '', engine: '', server: '', uplink: '' }),
}))
vi.mock('./private-execution-journal.js', () => ({ PrivateExecutionJournal: class {
  initial: unknown
  constructor(_root: string, name: string) {
    const group = '/crabot.slice/crabot-execution.slice'
    const role = (parent: string) => ({ parent, cgroup_path: group + (parent === 'crabot-execution.slice' ? '' : '/' + parent) })
    this.initial = name === 'platform-key.json' ? { version: 1, api_key: 'a'.repeat(64) }
      : name === 'uplink-account.json' ? { version: 1, uid: 1001, gid: 1001 }
      : { platform: role('crabot-execution.slice'), infrastructure: role('crabot-execution-infrastructure.slice'),
        helpers: role('crabot-execution-helpers.slice') }
  }
} }))

afterEach(() => { vi.restoreAllMocks() })
it('refuses an unsupported Root host with a closed repair stage before loading private state', async () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
  const read = vi.spyOn(fs, 'openSync')
  await expect(createInstalledLinuxExecutionServices({} as Parameters<typeof createInstalledLinuxExecutionServices>[0], 'unused', () => {}))
    .rejects.toMatchObject({ code: 'NOT_READY', root_stage: 'verify_platform' })
  expect(read).not.toHaveBeenCalled()
})

it.each([
  ['system', true], ['system', false], ['user', false],
] as const)('checks the cleanup engine on %s restart before work admission (engine available: %s)', async (mode, available) => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
  vi.spyOn(process, 'getuid').mockReturnValue(0)
  vi.spyOn(process, 'geteuid').mockReturnValue(0)
  vi.spyOn(fs, 'realpathSync').mockImplementation(name => String(name))
  vi.spyOn(fs, 'lstatSync').mockReturnValue({ isDirectory: () => true, uid: 0, mode: 0o755 } as fs.Stats)
  vi.spyOn(fs, 'openSync').mockReturnValue(123)
  vi.spyOn(fs, 'fstatSync').mockReturnValue({ isFile: () => true, uid: 0, nlink: 1, mode: 0o644, size: 2 } as fs.Stats)
  vi.spyOn(fs, 'readSync').mockImplementationOnce(((_fd: number, b: Buffer) => b.write('{}')) as typeof fs.readSync).mockReturnValue(0)
  vi.spyOn(fs, 'closeSync').mockImplementation(() => {})
  claim.mockReset().mockImplementation(unit => unit === executionUnitNames.engine && !available ? null : { pid: process.pid })
  // A missing engine may block disposal, but must not prevent management startup or imply a ready backend.
  vi.spyOn(LinuxExecutionObjectCapacity.prototype, 'verifyProtection').mockRejectedValue(new Error('stop before state'))
  const input = { root: '/test', python: '/test/python', programs: { node: '/test/node' }, deployment_mode: mode,
    uplink: { uid: 1001, gid: 1001 } } as Parameters<typeof createInstalledLinuxExecutionServices>[0]
  await expect(createInstalledLinuxExecutionServices(input, 'test', () => {})).rejects.toMatchObject({ root_stage: 'verify_object_capacity' })
  expect(claim.mock.calls.flat()).toEqual([executionUnitNames.control, executionUnitNames.anchor, ...(mode === 'system' ? [executionUnitNames.engine] : [])])
})
