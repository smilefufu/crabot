// Offline build-only assembler. It never starts Docker, initializes a platform or publishes readiness.
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { verifyCoreRelease } from './lib/core-release.mjs'
import { digestFile } from './lib/product-prepare.mjs'
import { parseExecutionImages, readExecutionImages } from './lib/execution-images.mjs'
import product from './lib/product-runtime.cjs'
import { parseLinuxExecutionInstalledProfile } from '../crabot-core/dist/execution-installed-profile.js'

const root = path.resolve(fileURLToPath(new URL('../', import.meta.url)))
try {
  const options = new Map()
  for (const argument of process.argv.slice(2)) {
    const index = argument.indexOf('='), key = argument.slice(0, index)
    if (index < 0 || !['--core', '--base', '--execd', '--egress', '--candidate'].includes(key) || options.has(key) || !argument.slice(index + 1)) throw new Error('只接受 --core/--base/--execd/--egress/--candidate=<构建输入>。')
    options.set(key, argument.slice(index + 1))
  }
  if (options.size !== 5 || process.platform !== 'linux' || process.arch !== 'arm64') throw new Error('需要 Linux ARM64 构建机和全部五个固定输入。')
  try { await fs.lstat(path.join(root, '.execution-images'));throw new Error('固定镜像已存在；请使用新的构建目录，不覆盖原材料。') }
  catch (error) { if (error.code !== 'ENOENT') throw error }
  const core = await fs.realpath(options.get('--core')), release = await verifyCoreRelease(core)
  if (release.platform !== 'linux' || release.arch !== 'arm64' || release.source_dirty) throw new Error('工作镜像只接受已完整核验的干净 Linux ARM64 Core。')
  const runtime = product.loadProductRuntime(root, { required: true, full: true })
  const candidateFile = await fs.realpath(options.get('--candidate')), info = await fs.lstat(candidateFile)
  if (!info.isFile() || info.size > 32768) throw new Error('容量候选材料无效。')
  const candidate = JSON.parse(await fs.readFile(candidateFile, 'utf8'))
  if (Object.keys(candidate).sort().join(',') !== 'host_reserve,profile') throw new Error('容量候选只接受 profile 和 host_reserve。')
  parseLinuxExecutionInstalledProfile(candidate.profile)
  const archives = { execd: { id: 'sha256:e61e0af34f0be14f9e113fe28119fc4543c0985578ccc77ee1967274f1cd56fc',
    sha256: '071341c5aff1cc25fa342278c147ccc753d3ef79abdaa762e800362012bcda6b' },
    egress: { id: 'sha256:da431f781e7a9018a5c03e5d685476e85c89fd9a6986a4e918782f4a676f6310',
      sha256: 'b0bb80f2261f5d66fde18a9c98d179f5a3325bf8b8ce7192cb1d76040d41ad9d' } }
  const inputs = {}
  for (const [kind, row] of Object.entries(archives)) {
    inputs[kind] = await fs.realpath(options.get('--' + kind))
    if (await digestFile(inputs[kind]) !== row.sha256) throw new Error('固定 ' + kind + ' 镜像归档摘要不匹配。')
  }
  const building = path.join(root, '.execution-images.building-' + randomUUID()), directory = path.join(building, '.execution-images')
  await fs.mkdir(building);await fs.mkdir(directory)
  const { stdout } = await promisify(execFile)(runtime.executables.python, ['-I', '-B', path.join(root, 'scripts/execution/build-work-image.py'),
    '--core', core, '--base', await fs.realpath(options.get('--base')), '--out', path.join(directory, 'work.tar')],
  { cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, timeout: 300000, maxBuffer: 32768 })
  const work = JSON.parse(stdout), { source_core_id, ...material } = work
  if (source_core_id !== release.inventory_sha256) throw new Error('工作载荷源 Core 身份不匹配。')
  const profile = parseLinuxExecutionInstalledProfile({ ...candidate.profile, image: work.id })
  for (const [kind, row] of Object.entries(archives)) {
    const target = path.join(directory, kind + '.tar')
    await fs.copyFile(inputs[kind], target, fs.constants.COPYFILE_EXCL)
    row.bytes = (await fs.stat(target)).size
  }
  const manifest = parseExecutionImages({ version: 1, arch: 'arm64', source_core_id, host_reserve: candidate.host_reserve,
    images: { work: material, ...archives } }, profile)
  await fs.writeFile(path.join(directory, 'manifest.json'), JSON.stringify(manifest) + '\n', { flag: 'wx' })
  await fs.writeFile(path.join(directory, 'profile.json'), JSON.stringify(profile) + '\n', { flag: 'wx' })
  await readExecutionImages(building, { required: true })
  await verifyCoreRelease(core)
  await fs.rename(directory, path.join(root, '.execution-images'))
  console.log('固定工作镜像已组装并核验：' + JSON.stringify(manifest) + '；容量仍待真实链路资格验证。')
} catch (error) {
  console.error('[crabot] 执行镜像构建失败，未覆盖原材料：' + error.message)
  process.exitCode = 1
}
