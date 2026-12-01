import test from 'node:test'
import assert from 'node:assert/strict'
import { executionHostCpuCount, parseExecutionInstallUnitFacts } from '../system-execution-prepare.mjs'

test('counts the real host CPU set rather than the boot helper quota', () => {
  assert.equal(executionHostCpuCount('0-3\n'), 4)
  assert.equal(executionHostCpuCount('0,2-3,7'), 4)
  for (const malformed of ['', '0-2,2-3', '2-1', '0,,2', '0-9007199254740992']) {
    assert.throws(() => executionHostCpuCount(malformed), { install_reason: 'host_reserve_unverified' })
  }
})

// Actual systemd slice output has no MainPID property. It must still retain
// the original manager identity and all fixed-source/no-pending-job checks.
const slice = `ControlGroup=/crabot.slice/crabot-execution.slice
Id=crabot-execution.slice
FragmentPath=/etc/systemd/system/crabot-execution.slice
DropInPaths=
Job=
NeedDaemonReload=no
Transient=no
InvocationID=5fd05bed8cc049748ef67e3a1188ba1f`
test('accepts real slice output without inventing a service MainPID', () => {
  const facts = parseExecutionInstallUnitFacts('crabot-execution.slice', slice)
  assert.equal(facts.ControlGroup, '/crabot.slice/crabot-execution.slice')
  assert.equal(facts.InvocationID, '5fd05bed8cc049748ef67e3a1188ba1f')
  assert.equal(Object.hasOwn(facts, 'MainPID'), false)
})

const service = slice.replaceAll('crabot-execution.slice', 'crabot-execution.service')
test('still requires MainPID for an actual service', () => {
  assert.throws(() => parseExecutionInstallUnitFacts('crabot-execution.service', service))
  assert.equal(parseExecutionInstallUnitFacts('crabot-execution.service', service + '\nMainPID=1234').MainPID, '1234')
})
for (const [label, output] of [
  ['missing Job', slice.replace('Job=\n', '')],
  ['pending Job', slice.replace('Job=\n', 'Job=123\n')],
  ['wrong fragment', slice.replace('FragmentPath=/etc/systemd/system/', 'FragmentPath=/run/systemd/transient/')],
  ['drop-in', slice.replace('DropInPaths=\n', 'DropInPaths=/etc/systemd/system/unexpected.conf\n')],
  ['reload needed', slice.replace('NeedDaemonReload=no', 'NeedDaemonReload=yes')],
]) test('refuses slice with ' + label, () => {
  assert.throws(() => parseExecutionInstallUnitFacts('crabot-execution.slice', output))
})
