// Immutable build material only; neither this reader nor its manifest grants readiness.
import { promises as fs, readFileSync } from 'node:fs'
import path from 'node:path'
import { digestFile } from './product-prepare.mjs'

const fail = () => { throw Object.assign(new Error('固定执行镜像材料无法核验；请使用匹配完整发行修复。'), { code: 'CRABOT_EXECUTION_INSTALL_UNVERIFIED' }) }
const imageAssets = JSON.parse(readFileSync(new URL('../execution/image-assets.json', import.meta.url), 'utf8'))

export function currentExecutionImageArch() {
  const arch = process.arch === 'x64' ? 'amd64' : process.arch
  if (process.platform !== 'linux' || !Object.hasOwn(imageAssets, arch)) fail()
  return arch
}

export function fixedExecutionImageAssets(arch) {
  if (!Object.hasOwn(imageAssets, arch)) fail()
  return structuredClone(imageAssets[arch])
}

export function parseExecutionImages(value, profile) {
  const keys = value && Object.keys(value).sort().join(',')
  if ((keys !== 'arch,host_reserve,images,source_core_id,version' && keys !== 'arch,host_reserve,images,source_core_id,version,worker_executors') || value.version !== 1
    || value.arch !== profile.arch || !/^[a-f0-9]{64}$/.test(value.source_core_id ?? '')
    || !value.images || Object.keys(value.images).sort().join(',') !== 'egress,execd,work') fail()
  if (Object.hasOwn(value, 'worker_executors')) {
    const executors = value.worker_executors
    if (!Array.isArray(executors) || !executors.every(name => name === 'claude-code' || name === 'codex')
      || !['claude-code', 'codex', 'claude-code,codex'].includes(executors.join(','))) fail()
  }
  const reserve = value.host_reserve
  if (!reserve || Object.keys(reserve).sort().join(',') !== 'memory_bytes,nano_cpus,pids'
    || !Object.values(reserve).every(n => Number.isSafeInteger(n) && n > 0)) fail()
  for (const row of Object.values(value.images)) {
    if (!row || Object.keys(row).sort().join(',') !== 'bytes,id,sha256' || !/^sha256:[a-f0-9]{64}$/.test(row.id ?? '')
      || !/^[a-f0-9]{64}$/.test(row.sha256 ?? '') || !Number.isSafeInteger(row.bytes) || row.bytes < 1 || row.bytes > 8 * 1024 ** 3) fail()
  }
  const fixed = fixedExecutionImageAssets(value.arch)
  if (value.images.work.id !== profile.image) fail()
  for (const role of ['execd', 'egress']) {
    const row = value.images[role]
    if (row.id !== fixed[role].id || row.sha256 !== fixed[role].sha256) fail()
  }
  return structuredClone(value)
}

export async function readExecutionImages(root, { required = false } = {}) {
  const directory = path.join(root, '.execution-images')
  try { await fs.lstat(directory) } catch (error) { if (error.code === 'ENOENT' && !required) return null;throw error }
  if (!(await fs.lstat(directory)).isDirectory() || await fs.realpath(directory) !== directory) fail()
  const files = ['egress.tar', 'execd.tar', 'manifest.json', 'profile.json', 'work.tar']
  if ((await fs.readdir(directory)).sort().join(',') !== files.join(',')) fail()
  const json = async (name, maximum) => {
    const file = path.join(directory, name), info = await fs.lstat(file)
    if (!info.isFile() || info.size > maximum) fail()
    return JSON.parse(await fs.readFile(file, 'utf8'))
  }
  const profile = await json('profile.json', 32768), manifest = parseExecutionImages(await json('manifest.json', 8192), profile)
  if (manifest.arch !== currentExecutionImageArch()) fail()
  for (const [kind, row] of Object.entries(manifest.images)) {
    const file = path.join(directory, kind + '.tar'), info = await fs.lstat(file)
    if (!info.isFile() || info.size !== row.bytes || await digestFile(file) !== row.sha256) fail()
  }
  return { directory, manifest, profile, files }
}

// The managed installation already verifies its complete inventory and Work archive.
// Core only reads sealed metadata to reject absent material before domain admission.
export async function readInstalledWorkerExecutors(root, profile) {
  const directory = path.join(root, '.execution-images'), file = path.join(directory, 'manifest.json')
  try {
    const [dir, info] = await Promise.all([fs.lstat(directory), fs.lstat(file)])
    if (!dir.isDirectory() || !info.isFile() || dir.uid !== 0 || info.uid !== 0
      || (dir.mode | info.mode) & 0o7022 || info.size > 8192 || await fs.realpath(directory) !== directory) return []
    return parseExecutionImages(JSON.parse(await fs.readFile(file, 'utf8')), profile).worker_executors ?? []
  } catch {
    return []
  }
}
