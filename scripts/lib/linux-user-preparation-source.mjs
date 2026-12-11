// Root prelude only. No Native, third-party package or personal data imports.
import fs from 'node:fs'
import path from 'node:path'
import { verifyRootOwnedPath } from './root-protected-path.mjs'
import { verifyRootReadonlyTree } from './root-readonly-payload.mjs'
import { verifyCoreRelease } from './core-release.mjs'
import product from './product-runtime.cjs'
import hostExecution from './system-host-execution.cjs'
import { assertExecutionHostMountNamespace } from './execution-host-namespace.mjs'

const unavailable = () => Object.assign(new Error('固定管理员准备的来源或有限运行环境尚未核验。'), { code: 'NOT_READY' })
const positive = value => /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value))

export function assertLinuxUserPreparationRole() {
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0
    || hostExecution.requiresManagedSystemExecution({ scope: 'user' })) throw unavailable()
  assertExecutionHostMountNamespace()
  const ownNetwork = fs.statSync('/proc/self/ns/net', { bigint: true }), hostNetwork = fs.statSync('/proc/1/ns/net', { bigint: true })
  if (ownNetwork.dev !== hostNetwork.dev || ownNetwork.ino !== hostNetwork.ino) throw unavailable()
  const status = fs.readFileSync('/proc/self/status', 'utf8')
  const cgroup = fs.readFileSync('/proc/self/cgroup', 'utf8')
  if (!/^NoNewPrivs:\s+1$/m.test(status) || !/^0::\/[^\n]+\n?$/.test(cgroup)) throw unavailable()
  const root = '/sys/fs/cgroup' + cgroup.trim().slice(3), read = name => fs.readFileSync(root + '/' + name, 'utf8').trim()
  const memory = read('memory.max'), pids = read('pids.max'), cpu = read('cpu.max').split(' ')
  if (!positive(memory) || Number(memory) > 1073741824 || read('memory.swap.max') !== '0'
    || !positive(pids) || Number(pids) > 256 || cpu.length !== 2 || !cpu.every(positive) || Number(cpu[0]) > Number(cpu[1])) throw unavailable()
}

export async function verifyLinuxUserPreparationSource(root) {
  assertLinuxUserPreparationRole()
  if (typeof root !== 'string' || root !== path.resolve(root) || fs.realpathSync(root) !== root) throw unavailable()
  verifyRootOwnedPath(root, true)
  for (let current = root;; current = path.dirname(current)) {
    if (!(fs.lstatSync(current).mode & 0o001)) throw unavailable()
    if (current === '/') break
  }
  await verifyRootReadonlyTree(root)
  const release = await verifyCoreRelease(root)
  const runtime = product.loadProductRuntime(root, { required: true }), node = path.join(root, '.product-runtime/node/bin/node')
  if (process.execPath !== node || runtime.executables.node !== node) throw unavailable()
  assertLinuxUserPreparationRole()
  return Object.freeze({ root, core_id: release.inventory_sha256, programs: Object.freeze({ node }) })
}
