// Fixed native roles only. Verify all release bytes before loading native or Python packages.
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { verifyExecutionInstallation } from './lib/root-execution-installation.mjs'
import product from './lib/product-runtime.cjs'
import { assertExecutionHostNetwork } from './lib/execution-host-namespace.mjs'

const root = path.resolve(fileURLToPath(new URL('../', import.meta.url)))
const state = '/var/lib/crabot-execution'
let stage = 'verify_installation'
try {
  const role = process.argv[2]
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0 || process.argv.length !== 3
    || !['server', 'uplink'].includes(role) || typeof process.execve !== 'function') throw new Error('unverified role')
  const installed = await verifyExecutionInstallation(root), runtime = product.loadProductRuntime(root, { required: true })
  if (installed.deployment_mode !== 'system') throw new Error('unverified deployment mode')
  if (process.execPath !== installed.programs.node) throw new Error('unverified runtime')
  const python = fs.realpathSync(path.join(runtime.pythonHome, 'bin/python3.12'))
  stage = 'verify_original_anchor'
  const [{ default: native }, { PrivateExecutionJournal }, { LinuxExecutionServiceAuthority }, { parseLinuxExecutionInstalledProfile },
    { renderLinuxExecutionUnits, executionUnitNames }] = await Promise.all([import('./lib/process-identity.cjs'),
    import('../crabot-core/dist/private-execution-journal.js'), import('../crabot-core/dist/execution-linux-service-authority.js'),
    import('../crabot-core/dist/execution-installed-profile.js'), import('../crabot-core/dist/execution-installed-units.js')])
  const profileBytes = fs.readFileSync(path.join(root, 'execution-profile.json'))
  const profile = parseLinuxExecutionInstalledProfile(JSON.parse(profileBytes.toString('utf8')))
  const units = renderLinuxExecutionUnits(root, profile, python)
  const objects = new PrivateExecutionJournal(state, 'object-capacity.json', 8192).initial
  const scope = objects.platform
  if (scope?.parent !== 'crabot-execution.slice' || scope.cgroup_path !== '/crabot.slice/crabot-execution.slice') throw new Error('unverified parent')
  const original = native.inspectProcess(process.pid)
  const assertOwner = () => {
    const current = native.inspectProcess(process.pid)
    if (!current || !original || !['pid', 'parent', 'owner', 'started', 'executable'].every(k => current[k] === original[k])) throw new Error('owner changed')
  }
  const anchor = await new LinuxExecutionServiceAuthority(native, { unit: executionUnitNames.anchor,
    fragment: '/etc/systemd/system/' + executionUnitNames.anchor, fragment_sha256: createHash('sha256').update(units.anchor).digest('hex'),
    start: { path: '/usr/bin/sleep', argv: ['/usr/bin/sleep', 'infinity'] }, executable: '/usr/bin/sleep', uid: 0, gid: 0,
    limits: profile.services.anchor, parent: { parent: scope.parent, cgroup_path: scope.cgroup_path, ...profile.platform }, parent_identity: scope.identity }, assertOwner).claim()
  if (!anchor) throw new Error('unverified anchor')
  const inode = file => fs.statSync(file, { bigint: true }).ino
  if (role === 'server') {
    if (inode('/proc/self/ns/net') !== inode('/proc/' + anchor.pid + '/ns/net')) throw new Error('unverified namespace')
  } else {
    stage = 'verify_host_namespace_reference'
    assertExecutionHostNetwork({ core_id: installed.core_id, profile_sha256: createHash('sha256').update(profileBytes).digest('hex'),
      boot_id: fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() })
  }
  const args = [python, '-I', '-B', path.join(root, 'scripts/execution-' + role + '.py')]
  if (role === 'uplink') {
    const account = new PrivateExecutionJournal(state, 'uplink-account.json', 1024).initial
    if (!account || Object.keys(account).sort().join(',') !== 'gid,uid,version' || account.version !== 1
      || ![account.uid, account.gid].every(n => Number.isSafeInteger(n) && n > 0 && n <= 0xfffffffe)) throw new Error('unverified account')
    args.push(String(anchor.pid), anchor.started, String(account.uid), String(account.gid))
  }
  stage = 'exec_fixed_python';assertOwner()
  process.execve(python, args, { PATH: path.join(root, '.execution-runtime/bin') + ':/usr/sbin:/usr/bin:/sbin:/bin',
    HOME: state, LANG: 'C.UTF-8', PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' })
} catch {
  const repair = stage === 'verify_host_namespace_reference'
    ? '请管理员检查 root 私有 host-netns/host-netns.json 的原只读引用、boot/Core/profile 绑定及宿主初始化前提；缺失时保留原准备记录，不自动补引用。'
    : '请管理员检查当前完整发行、原网络 anchor、私有身份记录和匹配内置运行时。'
  console.error('[crabot-execution] platform_bootstrap ' + stage + ' 失败；' + repair + '未自动重启或暴露宿主管理端口。')
  process.exitCode = 1
}
