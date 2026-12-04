// Offline build-only assembler. It never starts Docker, initializes a platform or publishes readiness.
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { verifyCoreRelease } from './lib/core-release.mjs'
import { digestFile } from './lib/product-prepare.mjs'
import { currentExecutionImageArch, fixedExecutionImageAssets, parseExecutionImages, readExecutionImages } from './lib/execution-images.mjs'
import product from './lib/product-runtime.cjs'
import { parseLinuxExecutionInstalledProfile } from '../crabot-core/dist/execution-installed-profile.js'

const root = path.resolve(fileURLToPath(new URL('../', import.meta.url)))
try {
  const required = ['--core', '--base', '--execd', '--egress', '--candidate', '--display-packages']
  const optional = ['--terminal-packages', '--codex-package', '--claude-executable']
  const options = new Map()
  for (const argument of process.argv.slice(2)) {
    const index = argument.indexOf('='), key = argument.slice(0, index)
    if (index < 0 || (!required.includes(key) && !optional.includes(key)) || options.has(key) || !argument.slice(index + 1)) throw new Error('构建输入仅接受固定路径参数 ' + [...required, ...optional].join('、') + '。')
    options.set(key, argument.slice(index + 1))
  }
  if (required.some(key => !options.has(key))) throw new Error('需要 Linux ARM64 或 x64 构建机，提供全部固定镜像、容量和桌面包材料。')
  const terminalPackages = options.has('--terminal-packages') ? await fs.realpath(options.get('--terminal-packages')) : undefined
  if (!terminalPackages && (options.has('--codex-package') || options.has('--claude-executable'))) {
    throw new Error('外部执行器材料需要匹配架构的固定 --terminal-packages。')
  }
  const arch = currentExecutionImageArch()
  try { await fs.lstat(path.join(root, '.execution-images'));throw new Error('固定镜像已存在；请使用新的构建目录，不覆盖原材料。') }
  catch (error) { if (error.code !== 'ENOENT') throw error }
  const core = await fs.realpath(options.get('--core')), release = await verifyCoreRelease(core)
  if (release.platform !== 'linux' || release.arch !== process.arch || release.source_dirty) throw new Error('工作镜像只接受已完整核验的本机架构干净 Linux Core。')
  const runtime = product.loadProductRuntime(root, { required: true, full: true })
  const candidateFile = await fs.realpath(options.get('--candidate')), info = await fs.lstat(candidateFile)
  if (!info.isFile() || info.size > 32768) throw new Error('容量候选材料无效。')
  const candidate = JSON.parse(await fs.readFile(candidateFile, 'utf8'))
  if (Object.keys(candidate).sort().join(',') !== 'host_reserve,profile') throw new Error('容量候选只接受 profile 和 host_reserve。')
  if (parseLinuxExecutionInstalledProfile(candidate.profile).arch !== arch) throw new Error('容量候选架构与构建机不一致。')
  const fixed = fixedExecutionImageAssets(arch), archives = {}
  const inputs = {}
  for (const kind of ['execd', 'egress']) {
    const { id, sha256 } = fixed[kind]
    inputs[kind] = await fs.realpath(options.get('--' + kind))
    if (await digestFile(inputs[kind]) !== sha256) throw new Error('固定 ' + kind + ' 镜像归档摘要不匹配。')
    archives[kind] = { id, sha256 }
  }
  const building = path.join(root, '.execution-images.building-' + randomUUID()), directory = path.join(building, '.execution-images')
  await fs.mkdir(building)
  try {
    await fs.mkdir(directory)
    const builderArgs = ['-I', '-B', path.join(root, 'scripts/execution/build-work-image.py'),
      '--core', core, '--base', await fs.realpath(options.get('--base')), '--display-packages', await fs.realpath(options.get('--display-packages')),
      '--out', path.join(directory, 'work.tar')]
    if (terminalPackages !== undefined) builderArgs.push('--terminal-packages', terminalPackages)
    for (const flag of ['--codex-package', '--claude-executable']) {
      if (options.has(flag)) builderArgs.push(flag, await fs.realpath(options.get(flag)))
    }
    const { stdout } = await promisify(execFile)(runtime.executables.python, builderArgs,
      { cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, timeout: 300000, maxBuffer: 32768 })
    const { source_core_id, worker_executors, ...material } = JSON.parse(stdout)
    if (source_core_id !== release.inventory_sha256) throw new Error('工作载荷源 Core 身份不匹配。')
    const profile = parseLinuxExecutionInstalledProfile({ ...candidate.profile, image: material.id })
    for (const [kind, row] of Object.entries(archives)) {
      const target = path.join(directory, kind + '.tar')
      await fs.copyFile(inputs[kind], target, fs.constants.COPYFILE_EXCL)
      row.bytes = (await fs.stat(target)).size
    }
    const manifest = parseExecutionImages({ version: 1, arch, source_core_id, host_reserve: candidate.host_reserve,
      images: { work: material, ...archives }, ...(worker_executors === undefined ? {} : { worker_executors }) }, profile)
    await fs.writeFile(path.join(directory, 'manifest.json'), JSON.stringify(manifest) + '\n', { flag: 'wx' })
    await fs.writeFile(path.join(directory, 'profile.json'), JSON.stringify(profile) + '\n', { flag: 'wx' })
    await readExecutionImages(building, { required: true })
    await verifyCoreRelease(core)
    await fs.rename(directory, path.join(root, '.execution-images'))
    console.log('固定工作镜像已组装并核验：' + JSON.stringify(manifest) + '；容量仍待真实链路资格验证。')
  } finally {
    await fs.rm(building, { recursive: true, force: true })
  }
} catch (error) {
  console.error('[crabot] 执行镜像构建失败，未覆盖原材料：' + error.message)
  process.exitCode = 1
}
