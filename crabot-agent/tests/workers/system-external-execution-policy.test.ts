import { beforeEach, expect, test, vi } from 'vitest'
import type { ResolvedPermissions } from '../../src/types.js'
import { executionAdmission, assertExecutionPolicy } from '../../src/workers/execution-policy.js'
import { assertHostExecutionAllowed, installedPersonalExecutionPlatform, requiresManagedSystemExecution } from '../../src/engine/execution-protection.js'

vi.mock('../../src/engine/execution-protection.js', () => ({ assertHostExecutionAllowed: vi.fn(), installedPersonalExecutionPlatform: vi.fn(), requiresManagedSystemExecution: vi.fn() }))
const permissions = { storage: { scope: 'all', access: 'readwrite' }, tool_access: { file_io: true, shell: true } } as unknown as ResolvedPermissions
beforeEach(() => { vi.resetAllMocks();vi.mocked(requiresManagedSystemExecution).mockReturnValue(true) })

for (const impl of ['codex', 'claude-code'] as const) {
  test('system refuses ' + impl + ' even with full permissions and a host executor that would allow it', () => {
    const status = executionAdmission(impl, permissions);expect(status.status).toBe('blocked');expect(status.reasons.join()).toContain('只支持内置')
    expect(() => assertExecutionPolicy(impl, permissions, true)).toThrow(/EXECUTION_POLICY_UNSUPPORTED/)
    expect(assertHostExecutionAllowed).not.toHaveBeenCalled()
  })
  test('system refusal remains explicit for missing principal: ' + impl, () => {
    expect(executionAdmission(impl).reasons.join()).toContain('system mode')
  })
  test('unknown deployment never permits a host fallback for ' + impl, () => {
    vi.mocked(requiresManagedSystemExecution).mockImplementation(() => { throw Error('bad selection') })
    expect(executionAdmission(impl, permissions).status).toBe('blocked');expect(assertHostExecutionAllowed).not.toHaveBeenCalled()
  })
}
test('builtin retains original permission semantics and does not require an external execution path', () => {
  expect(executionAdmission('builtin', permissions).status).toBe('allowed');expect(executionAdmission('builtin').status).toBe('unknown')
  expect(() => assertExecutionPolicy('builtin', permissions, true)).not.toThrow();expect(requiresManagedSystemExecution).not.toHaveBeenCalled()
})
test('user still checks the original host permission gate; this does not activate unqualified self-sandbox execution', () => {
  vi.mocked(requiresManagedSystemExecution).mockReturnValue(false)
  vi.mocked(assertHostExecutionAllowed).mockImplementation(() => { throw Error('unprepared user protection') })
  expect(executionAdmission('codex', permissions).status).toBe('blocked');expect(assertHostExecutionAllowed).toHaveBeenCalledOnce()
})

test.each(['linux', 'darwin', 'win32'] as const)('verified %s personal execution keeps the original host and business gates', platform => {
  vi.mocked(requiresManagedSystemExecution).mockReturnValue(false)
  vi.mocked(installedPersonalExecutionPlatform).mockReturnValue(platform)
  for (const impl of ['codex', 'claude-code'] as const) {
    expect(executionAdmission(impl, permissions, platform)).toEqual({ status: 'allowed', reasons: [] })
    expect(() => assertExecutionPolicy(impl, permissions, true)).not.toThrow()
    expect(executionAdmission(impl).status).toBe('unknown')
    const limited = { ...permissions, storage: { workspace_path: '/project', access: 'readwrite' as const } }
    expect(executionAdmission(impl, limited, platform).status).toBe('blocked')
    const revoked = { ...permissions, tool_access: { ...permissions.tool_access, shell: false } }
    expect(() => assertExecutionPolicy(impl, revoked)).toThrow(/EXECUTION_POLICY_UNSUPPORTED/)
    vi.mocked(assertHostExecutionAllowed).mockImplementationOnce(() => { throw Error('installation changed') })
    expect(executionAdmission(impl, permissions).status).toBe('blocked')
    vi.mocked(installedPersonalExecutionPlatform).mockImplementationOnce(() => { throw Error('binding lost') })
    expect(executionAdmission(impl, permissions)).toMatchObject({ status: 'blocked', reasons: [expect.stringContaining('部署模式无法核验')] })
  }
  expect(executionAdmission('builtin', permissions)).toEqual({ status: 'allowed', reasons: [] })
})
