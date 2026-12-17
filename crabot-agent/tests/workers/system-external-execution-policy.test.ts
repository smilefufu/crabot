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

test.each(['linux', 'darwin', 'win32'] as const)('an installed %s personal instance refuses an external host carrier before checking ordinary host access', platform => {
  vi.mocked(requiresManagedSystemExecution).mockReturnValue(false)
  vi.mocked(installedPersonalExecutionPlatform).mockReturnValue(platform)
  for (const impl of ['codex', 'claude-code'] as const) {
    expect(executionAdmission(impl, permissions)).toMatchObject({ status: 'blocked', reasons: [expect.stringContaining('只有指定工具能取得本次授权信息')] })
    const detail = executionAdmission(impl, permissions).reasons.join(' ')
    if (impl === 'claude-code') {
      expect(detail).toMatch(/Bash.*文件工具.*MCP/)
      if (platform === 'win32') expect(detail).toContain('WSL2')
    } else expect(detail).toMatch(/工作区.*读取.*联网.*MCP/)
    expect(() => assertExecutionPolicy(impl, permissions, true)).toThrow(/EXECUTION_POLICY_UNSUPPORTED/)
  }
  expect(executionAdmission('builtin', permissions)).toEqual({ status: 'allowed', reasons: [] })
  expect(assertHostExecutionAllowed).not.toHaveBeenCalled()
})
