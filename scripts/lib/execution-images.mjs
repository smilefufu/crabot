// Immutable build material only; neither this reader nor its manifest grants readiness.
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { digestFile } from './product-prepare.mjs'

const fail = () => { throw Object.assign(new Error('固定执行镜像材料无法核验；请使用匹配完整发行修复。'), { code: 'CRABOT_EXECUTION_INSTALL_UNVERIFIED' }) }
export function parseExecutionImages(value, profile) {
  if (!value || Object.keys(value).sort().join(',') !== 'arch,host_reserve,images,source_core_id,version' || value.version !== 1
    || value.arch !== profile.arch || !/^[a-f0-9]{64}$/.test(value.source_core_id ?? '')
    || !value.images || Object.keys(value.images).sort().join(',') !== 'egress,execd,work') fail()
  const reserve = value.host_reserve
  if (!reserve || Object.keys(reserve).sort().join(',') !== 'memory_bytes,nano_cpus,pids'
    || !Object.values(reserve).every(n => Number.isSafeInteger(n) && n > 0)) fail()
  for (const row of Object.values(value.images)) {
    if (!row || Object.keys(row).sort().join(',') !== 'bytes,id,sha256' || !/^sha256:[a-f0-9]{64}$/.test(row.id ?? '')
      || !/^[a-f0-9]{64}$/.test(row.sha256 ?? '') || !Number.isSafeInteger(row.bytes) || row.bytes < 1 || row.bytes > 8 * 1024 ** 3) fail()
  }
  if (value.images.work.id !== profile.image
    || value.images.execd.id !== 'sha256:e61e0af34f0be14f9e113fe28119fc4543c0985578ccc77ee1967274f1cd56fc'
    || value.images.egress.id !== 'sha256:da431f781e7a9018a5c03e5d685476e85c89fd9a6986a4e918782f4a676f6310') fail()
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
  if (process.platform !== 'linux' || manifest.arch !== (process.arch === 'x64' ? 'amd64' : process.arch)) fail()
  for (const [kind, row] of Object.entries(manifest.images)) {
    const file = path.join(directory, kind + '.tar'), info = await fs.lstat(file)
    if (!info.isFile() || info.size !== row.bytes || await digestFile(file) !== row.sha256) fail()
  }
  return { directory, manifest, profile, files }
}
