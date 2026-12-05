import test from 'node:test'
import assert from 'node:assert/strict'
import { executionHostCpuCount, parseExecutionInstallUnitFacts, waitForExecutionControlPublication,
  waitForExecutionServiceVerification } from '../system-execution-prepare.mjs'
import { executionInstallDiagnostic } from '../execution-install-diagnostics.mjs'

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

test('rejects a fixed service verification that arrives after the deadline', async () => {
  let now = 89_999
  await assert.rejects(waitForExecutionServiceVerification(async () => {
    now = 90_001
    return { pid: 1234, started: '29' }
  }, () => {}, 90_000, { now: () => now }),
  { code: 'CRABOT_EXECUTION_INSTALL_UNVERIFIED', install_reason: 'service_unverified' })
})

test('retries fixed service verification within the original window and rechecks its process', async () => {
  let now = 0, attempts = 0, identityChecks = 0
  const verified = { pid: 1234, started: '29' }
  const facts = await waitForExecutionServiceVerification(async () => {
    if (++attempts === 1) throw new Error('service not ready')
    return verified
  }, () => { identityChecks++ }, 90_000, { now: () => now, wait: async delay => { now += delay } })
  assert.equal(attempts, 2)
  assert.equal(identityChecks, 3)
  assert.equal(facts, verified)
})

test('discards a fixed service verification when its original process changes during the read', async () => {
  let current = true
  const stale = new Error('original process changed')
  await assert.rejects(waitForExecutionServiceVerification(async () => {
    current = false
    return { pid: 1234, started: '29' }
  }, () => {
    if (!current) throw stale
  }, 90_000, { now: () => 0 }), error => error === stale)
})

test('waits for an authenticated control socket after systemd has started the service', async () => {
  let now = 0, checks = 0, closed = false
  const observed = []
  await waitForExecutionControlPublication(async requestMs => {
    observed.push([now, requestMs])
    if (now === 0) throw new Error('publication not yet present')
    return { close() { closed = true } }
  }, () => { checks++ }, { now: () => now, wait: async delay => { now += delay } })
  assert.deepEqual(observed, [[0, 1000], [250, 1000]])
  assert.equal(checks, 3)
  assert.equal(closed, true)
})

test('fails at the original publication deadline and directs the administrator to the control log', async () => {
  let now = 0, checks = 0
  const observed = []
  await assert.rejects(waitForExecutionControlPublication(async requestMs => {
    observed.push(requestMs)
    now += requestMs
    throw new Error('unverified socket')
  }, () => { if (++checks === 1) now += 44_995 }, { now: () => now, wait: async delay => { now += delay } }),
  { code: 'CRABOT_EXECUTION_INSTALL_UNVERIFIED', install_reason: 'service_unverified' })
  assert.deepEqual(observed, [5])
  const diagnostic = executionInstallDiagnostic({ install_step: 'control_start', install_reason: 'service_unverified' }, '/opt/crabot')
  assert.match(diagnostic, /可信控制入口/)
  assert.match(diagnostic, /journalctl -u crabot-execution\.service/)
})

test('rejects a changed installation binding even after connecting and closes the observation', async () => {
  let checks = 0, closed = false
  const stale = new Error('current release changed')
  await assert.rejects(waitForExecutionControlPublication(async () => ({ close() { closed = true } }), () => {
    if (++checks === 2) throw stale
  }), error => error === stale)
  assert.equal(closed, true)
})
