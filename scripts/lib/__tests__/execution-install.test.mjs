import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseExecutionImages, readInstalledWorkerExecutors } from '../execution-images.mjs'
import { executionBootDiagnostic, executionInstallDiagnostic, executionInstallRetry } from '../execution-install-diagnostics.mjs'

test('system mount capability failure identifies the kernel and original retry without exposing helper output', () => {
  const error = { install_step: 'preflight', install_reason: 'workspace_mount_unavailable', stderr: 'private-output' }
  const root = '/opt/crabot/releases/' + 'a'.repeat(64)
  const install = executionInstallDiagnostic(error, root)
  assert.match(install, /open_tree.*mount_setattr.*move_mount/)
  assert.match(install, /内核.*挂载权限/)
  assert.match(install, /_execution-install/)
  assert.doesNotMatch(install, /private-output/)
  assert.match(executionInstallDiagnostic(error, root, { conversionPreflight: true }), /重新执行原 system 安装命令/)
})

test('engine mount view failure names the dedicated service during installation and boot', () => {
  const error = { install_reason: 'engine_mount_unverified', install_step: 'engine', boot_step: 'engine', message: 'secret-path' }
  for (const text of [executionInstallDiagnostic(error, '/opt/crabot/releases/' + 'b'.repeat(64)), executionBootDiagnostic(error)]) {
    assert.match(text, /crabot-execution-engine\.service/)
    assert.match(text, /PrivateMounts/)
    assert.doesNotMatch(text, /secret-path/)
  }
})

test('boot driver mismatch gives a fixed package repair without exposing the rejected object',()=>{
  const message=executionBootDiagnostic({install_reason:'boot_driver_unverified',message:'private-driver-and-path'})
  assert.match(message,/部署模式不匹配/);assert.match(message,/所选完整发行及其封签/);assert.match(message,/不改用旧永久实例入口/)
  assert.match(message,/sudo systemctl start crabot-execution-boot.service/);assert.doesNotMatch(message,/private-driver-and-path/)
})

test('interrupted shared source failures identify the original receipts and ledger without exposing an error body', () => {
  const message = executionBootDiagnostic({ install_step: 'boot_preflight', install_reason: 'boot_source_unverified', message: 'private-key-and-argv' })
  assert.match(message, /boot-instances\.json/);assert.match(message, /execution-state\.sqlite/)
  assert.match(message, /原 Core 已空闲/);assert.match(message, /保留原账/)
  assert.doesNotMatch(message, /private-key-and-argv/)
})
for (const [reason, file] of [
  ['boot_host_network_record_unverified', 'host-netns.json'],
  ['boot_object_capacity_record_unverified', 'object-capacity.json'],
]) test('boot mismatch names the fixed original material: ' + file, () => {
  const message = executionBootDiagnostic({ install_step: 'boot_preflight', install_reason: reason,
    message: 'private-key-and-argv', path: '/home/private/secret.json' })
  assert.ok(message.includes('/var/lib/crabot-execution/' + file))
  assert.match(message, /boot-recovery\.json/);assert.match(message, /原收据/)
  assert.match(message, /保留原文件/);assert.match(message, /sudo systemctl start crabot-execution-boot\.service/)
  assert.doesNotMatch(message, /private-key-and-argv|secret\.json/)
})
test('an unknown material reason cannot become a path or a repair command', () => {
  const message = executionBootDiagnostic({ install_reason: 'boot_host_network_record_unverified;/home/private/secret',
    path: '/home/private/secret.json', message: 'private-key-and-argv' })
  assert.doesNotMatch(message, /\/home\/private|private-key-and-argv|host-netns\.json/)
  assert.match(message, /阶段=boot_preflight/)
})
import * as bootSystemd from '../execution-systemd-boot.mjs'

// Shape and refusal fixtures only, never deployment capacity qualification.
const profile = { arch: 'arm64', image: 'sha256:' + '1'.repeat(64) }
const locks = JSON.parse(readFileSync(new URL('../../execution/image-assets.json', import.meta.url), 'utf8'))
function material(arch = profile.arch) {
  const row = ({ id, sha256 }) => ({ id, bytes: 1024, sha256 })
  return { version: 1, arch, source_core_id: 'b'.repeat(64), host_reserve: { memory_bytes: 1024, nano_cpus: 1000, pids: 1 },
    images: { work: row({ id: profile.image, sha256: 'a'.repeat(64) }), execd: row(locks[arch].execd), egress: row(locks[arch].egress) } }
}
test('fixed image material is copied and cannot change runtime paths or supply commands', () => {
  const input = material(), result = parseExecutionImages(input, profile)
  input.images.work.id = 'sha256:' + '2'.repeat(64)
  assert.equal(result.images.work.id, profile.image)
})
test('accepts only the corresponding architecture and fixed backend archives', () => {
  const amd = { ...profile, arch: 'amd64' }
  const value = material(amd.arch)
  assert.deepEqual(parseExecutionImages(value, amd), value)
  for (const role of ['execd', 'egress']) {
    const mixed = material(amd.arch)
    mixed.images[role] = material().images[role]
    assert.throws(() => parseExecutionImages(mixed, amd), { code: 'CRABOT_EXECUTION_INSTALL_UNVERIFIED' })
    const repacked = material(amd.arch)
    repacked.images[role].sha256 = '0'.repeat(64)
    assert.throws(() => parseExecutionImages(repacked, amd), { code: 'CRABOT_EXECUTION_INSTALL_UNVERIFIED' })
  }
  assert.throws(() => parseExecutionImages({ ...value, arch: 'riscv64' }, { ...amd, arch: 'riscv64' }),
    { code: 'CRABOT_EXECUTION_INSTALL_UNVERIFIED' })
})
for (const [name, change] of Object.entries({
  architecture: v => { v.arch = 'amd64' }, source: v => { v.source_core_id = '../other' },
  download: v => { v.url = 'https://caller.invalid/' }, work: v => { v.images.work.id = 'sha256:' + '2'.repeat(64) },
  execd: v => { v.images.execd.id = profile.image }, egress: v => { v.images.egress.id = profile.image },
  command: v => { v.images.work.command = 'caller' }, oversized: v => { v.images.work.bytes = 9 * 1024 ** 3 },
  reserve: v => { v.host_reserve.pids = 0 }, infinite: v => { v.host_reserve.nano_cpus = Infinity },
  absent: v => { delete v.images.egress }, path: v => { v.host_reserve.path = '/caller' },
})) test('image material refuses ' + name, () => {
  const value = material();change(value)
  assert.throws(() => parseExecutionImages(value, profile), { code: 'CRABOT_EXECUTION_INSTALL_UNVERIFIED' })
})

test('recognizes only the canonical optional executor list tied to the selected Work image', () => {
  const input = material()
  assert.equal(parseExecutionImages(input, profile).worker_executors, undefined)
  for (const allowed of [['codex'], ['claude-code'], ['claude-code', 'codex']]) {
    assert.deepEqual(parseExecutionImages({ ...input, worker_executors: allowed }, profile).worker_executors, allowed)
  }
  for (const invalid of [[], ['shell'], ['codex', 'codex'], ['codex', 'claude-code'], [['codex']], 'codex', null]) {
    assert.throws(() => parseExecutionImages({ ...input, worker_executors: invalid }, profile), { code: 'CRABOT_EXECUTION_INSTALL_UNVERIFIED' })
  }
})

test('Core reads only a protected inventory for the same Work image', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-work-image-manifest-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const directory = path.join(await fs.realpath(root), '.execution-images')
  const file = path.join(directory, 'manifest.json'), input = material()
  await fs.mkdir(directory, { mode: 0o755 })
  await fs.writeFile(file, JSON.stringify({ ...input, worker_executors: ['codex'] }), { mode: 0o644 })
  const lstat = fs.lstat
  if (process.getuid?.() !== 0) {
    assert.deepEqual(await readInstalledWorkerExecutors(path.dirname(directory), profile), [])
    t.mock.method(fs, 'lstat', async name => Object.assign(await lstat(name), { uid: 0 }))
  }
  assert.deepEqual(await readInstalledWorkerExecutors(path.dirname(directory), profile), ['codex'])
  assert.deepEqual(await readInstalledWorkerExecutors(path.dirname(directory), { ...profile, image: 'sha256:' + '2'.repeat(64) }), [])
  await fs.chmod(file, 0o666)
  assert.deepEqual(await readInstalledWorkerExecutors(path.dirname(directory), profile), [])
})

test('repair diagnostics select the fixed service and explicit Root retry without printing arbitrary errors', () => {
  const text = executionInstallDiagnostic({ install_step: 'uplink', message: 'secret-from-child', stderr: 'api-key', install_reason: 'host_reserve_insufficient' }, '/opt/crabot/releases/' + 'a'.repeat(64))
  assert.match(text, /阶段=uplink/);assert.match(text, /crabot-execution-uplink.service/)
  assert.match(text, /宿主剩余容量/);assert.match(text, /sudo '\/opt\/crabot\/releases\/a+\/bin\/crabot' _execution-install/)
  assert.doesNotMatch(text, /secret-from-child|api-key/)
})
test('image import failures direct administrators to the dedicated engine journal', () => {
  const text = executionInstallDiagnostic({
    install_step: 'images', code: 'CRABOT_EXECUTION_INSTALL_UNKNOWN', stderr: 'private child output',
  })
  assert.match(text, /阶段=images/)
  assert.match(text, /journalctl -u crabot-execution-engine\.service -n 80 --no-pager/)
  assert.match(text, /原派发结果未知/)
  assert.doesNotMatch(text, /private child output/)
})
test('pool preparation failures name the original pool records and explicit administrator retry', () => {
  const text = executionInstallDiagnostic({ install_step: 'pool_preparation', code: 'OUTCOME_UNKNOWN', message: 'private child data' })
  assert.match(text, /阶段=pool_preparation/);assert.match(text, /pool-preparation\.json/)
  assert.match(text, /原 SQL/);assert.match(text, /显式重试/);assert.doesNotMatch(text, /private child data/)
})
test('uplink verification failures point to the uplink service during install and boot', () => {
  const error = { install_step: 'uplink', install_reason: 'service_unverified' }
  for (const diagnose of [executionInstallDiagnostic, executionBootDiagnostic]) {
    const text = diagnose(error)
    assert.match(text, /阶段=uplink/)
    assert.match(text, /固定服务尚未通过核验/)
    assert.match(text, /crabot-execution-uplink\.service/)
    assert.doesNotMatch(text, /认证可信控制入口|核对实际发布情况和控制服务日志/)
  }
})
test('retry uses the fixed selected Core entry and safely quotes spaces and shell characters', () => {
  assert.equal(executionInstallRetry("/opt/Crabot user's $()`/releases/" + 'a'.repeat(64)),
    "sudo '/opt/Crabot user'\\''s $()`/releases/" + 'a'.repeat(64) + "/bin/crabot' _execution-install")
  assert.equal(executionInstallRetry('/opt/caller\ncommand'), '重新运行原 system 安装/配置入口')
})
test('unknown dispatch remains unknown and malicious stages never become commands', () => {
  const text = executionInstallDiagnostic({ install_step: 'caller; command', install_reason: 'private text', code: 'CRABOT_EXECUTION_INSTALL_UNKNOWN' })
  assert.match(text, /阶段=preflight/);assert.match(text, /原派发结果未知/)
  assert.doesNotMatch(text, /caller|private text/)
})
test('missing fixed assets name the exact repair category without echoing unrelated filesystem errors', () => {
  const root = '/opt/crabot/releases/' + 'a'.repeat(64)
  assert.match(executionInstallDiagnostic({ code: 'ENOENT', path: root + '/execution-profile.json' }, root), /缺少或无法读取 execution-profile.json/)
  assert.match(executionInstallDiagnostic({ code: 'EACCES', path: root + '/.execution-images' }, root), /固定镜像材料缺失或不可读/)
  const text = executionInstallDiagnostic({ code: 'ENOENT', path: '/home/private/secret-body', message: 'private-business' }, root)
  assert.doesNotMatch(text, /secret-body|private-business/)
})
test('directs the administrator to the incomplete first-install receipt after reboot', () => {
  const boot = executionBootDiagnostic({ install_reason: 'first_install_incomplete', message: 'private body' })
  assert.match(boot, /首次准备记录尚未完成/)
  assert.match(boot, /execution-install\.json/)
  assert.match(boot, /最后派发的步骤/)
  assert.match(boot, /journalctl -u crabot-execution-boot\.service/)
  const retry = executionInstallDiagnostic({ install_reason: 'incomplete_install_from_another_boot', message: 'private body' })
  assert.match(retry, /来自此前开机/)
  assert.match(retry, /最后派发的步骤/)
  assert.doesNotMatch(boot + retry, /private body/)
})

test('points at the original pending install service and reports why immediate retry stays blocked', () => {
  const unfinished = { prior_boot_step: 'server', prior_boot_step_status: 'dispatching', message: 'private body' }
  const boot = executionBootDiagnostic({ ...unfinished, install_reason: 'first_install_incomplete' })
  const retry = executionInstallDiagnostic({ ...unfinished, install_reason: 'incomplete_install_from_another_boot' },
    '/opt/crabot/releases/' + 'a'.repeat(64))
  for (const text of [boot, retry]) {
    assert.match(text, /server 已派发，结果待核验/)
    assert.match(text, /journalctl -u crabot-execution-server\.service/)
    assert.match(text, /再次运行会继续拒绝/)
    assert.doesNotMatch(text, /sudo systemctl start|_execution-install|private body/)
  }
  const malformed = executionBootDiagnostic({ ...unfinished, install_reason: 'first_install_incomplete',
    prior_boot_step: 'caller; command' })
  assert.match(malformed, /journalctl -u crabot-execution-boot\.service/)
  assert.doesNotMatch(malformed, /caller|private body/)
  const conversionId = '10000000-0000-4000-8000-000000000000'
  const conversion = executionInstallDiagnostic({ ...unfinished, install_reason: 'incomplete_install_from_another_boot' },
    undefined, { conversionId })
  assert.ok(conversion.includes('sudo crabot system recover ' + conversionId + ' --continue'))
})

test('identifies the pending step from an interrupted earlier boot and keeps the diagnosis bounded', () => {
  const error = { install_reason: 'incomplete_recovery_from_another_boot',
    prior_boot_step: 'server', prior_boot_step_status: 'dispatching', message: 'private child output' }
  const diagnostic = executionBootDiagnostic(error)
  assert.match(diagnostic, /阶段=boot_preflight/)
  assert.match(diagnostic, /上一次开机的共享恢复尚未完成/)
  assert.match(diagnostic, /server 已派发，结果待核验/)
  assert.match(diagnostic, /boot-recovery\.json/)
  assert.match(diagnostic, /journalctl -u crabot-execution-server\.service -n 80 --no-pager/)
  assert.match(diagnostic, /重复启动恢复服务会继续拒绝业务/)
  assert.doesNotMatch(diagnostic, /private child output/)

  const malformed = executionBootDiagnostic({
    ...error, prior_boot_step: 'caller; command', prior_boot_step_status: 'caller status',
  })
  assert.match(malformed, /上一次开机的共享恢复尚未完成/)
  assert.doesNotMatch(malformed, /caller|private child output/)
})

test('host preparation and namespace failures provide closed administrator repair instructions', () => {
  const context = executionInstallDiagnostic({ install_reason: 'host_mount_namespace_unverified', message: 'private body' })
  assert.match(context, /普通宿主.*终端\/脚本/)
  const reference = executionInstallDiagnostic({ install_step: 'configuration', install_reason: 'host_namespace_unverified' })
  assert.match(reference, /host-netns\/host-netns.json/);assert.match(reference, /boot\/Core\/profile/)
  assert.doesNotMatch(context + reference, /private body/)
})

const observedSharedUnits = (bootActive, bootSub, serverActive) => async ([unit]) => {
  if (unit === 'crabot-execution-boot.service') return `ActiveState=${bootActive}\nSubState=${bootSub}`
  assert.equal(unit, 'crabot-execution-server.service')
  return serverActive
}
test('shared server failure after completed boot gives the real runtime repair and verifies before resuming', async () => {
  const message = await bootSystemd.sharedExecutionFailureDiagnostic(observedSharedUnits('active', 'exited', 'failed'))
  assert.match(message, /使用该服务的实例/)
  assert.match(message, /journalctl -u crabot-execution-server\.service -n 80 --no-pager/)
  assert.match(message, /sudo systemctl start crabot-execution-server\.service/)
  assert.match(message, /启动命令返回不代表管理接口已就绪/)
  assert.match(message, /校验安装文件.*准备完成.*原实例的停止命令/)
  const steps = [
    'sudo -H -u 用户名 crabot stop',
    '确认受影响的 Core 都已停止',
    'sudo systemctl restart crabot-execution.service',
    '仅对这些实例再次执行 sudo -H -u 用户名 crabot stop',
    '确认原工作域和额度已收口',
    'sudo -H -u 用户名 crabot start -d',
  ].map(step => message.indexOf(step))
  assert.ok(steps.every((position, index) => position >= 0 && (index === 0 || position > steps[index - 1])))
  assert.match(message, /本人旧沙盒工作尚未收口.*保留原账本和额度/)
  assert.match(message, /原来运行的实例.*重新核验/)
  assert.doesNotMatch(message, /sudo systemctl start crabot-execution-boot\.service|system start --all/)
})
test('only a failed boot recovery emits the boot helper retry', async () => {
  const failedBoot = await bootSystemd.sharedExecutionFailureDiagnostic(observedSharedUnits('failed', 'failed', 'failed'))
  assert.match(failedBoot, /journalctl -u crabot-execution-boot\.service/)
  assert.match(failedBoot, /sudo systemctl start crabot-execution-boot\.service/)
  assert.doesNotMatch(failedBoot, /sudo systemctl restart crabot-execution\.service/)
  const unresolved = await bootSystemd.sharedExecutionFailureDiagnostic(observedSharedUnits('activating', 'start', 'failed'))
  assert.match(unresolved, /核对开机恢复阶段/)
  assert.doesNotMatch(unresolved, /sudo systemctl start|sudo systemctl restart/)
  const unavailable = await bootSystemd.sharedExecutionFailureDiagnostic(observedSharedUnits('', '', 'failed'))
  assert.equal(unavailable, unresolved)
  assert.equal(await bootSystemd.sharedExecutionFailureDiagnostic(observedSharedUnits('active', 'exited', 'active')), null)
})
