// Build-time backend payload only. This manifest never grants execution readiness.
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash, randomUUID } from 'node:crypto'
import { downloadProductAsset, digestFile } from './product-prepare.mjs'
import { runBounded } from './run-bounded.mjs'
import { selectPackageSource, withPackageSource, uvTransport } from './install-network.mjs'
import product from './product-runtime.cjs'

const payload = '.execution-runtime'
const commands = ['docker', 'dockerd', 'containerd', 'containerd-shim-runc-v2', 'runc', 'docker-proxy', 'docker-init', 'slirp4netns']
const required = [...commands.map(name => 'bin/' + name), 'server/opensandbox_server/main.py', 'python/site-packages/uvicorn/__init__.py']
const invalid = () => { throw new Error('固定执行后端载荷缺失或完整性不符；请重新准备匹配的完整发行。') }

async function inventory(directory, base = directory, files = {}) {
  for (const item of await fs.readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, item.name), relative = path.relative(base, file).split(path.sep).join('/')
    if (relative === 'ready.json') continue
    if (item.isDirectory()) await inventory(file, base, files)
    else if (item.isFile()) files[relative] = { size: (await fs.stat(file)).size, sha256: await digestFile(file) }
    else invalid()
  }
  return files
}

export async function readExecutionRuntime(root, { required: mandatory = false } = {}) {
  const directory = path.join(root, payload)
  try { await fs.lstat(directory) } catch (error) { if (error.code === 'ENOENT' && !mandatory) return null;throw error }
  return readDirectory(directory)
}

async function readDirectory(directory) {
  if (!(await fs.lstat(directory)).isDirectory() || await fs.realpath(directory) !== directory) invalid()
  const ready = path.join(directory, 'ready.json'), info = await fs.lstat(ready)
  if (!info.isFile() || info.size > 16 * 1024 * 1024) invalid()
  const manifest = JSON.parse(await fs.readFile(ready, 'utf8'))
  if (manifest.schema_version !== 1 || manifest.platform !== process.platform || manifest.arch !== process.arch
    || !/^[a-f0-9]{64}$/.test(manifest.input_fingerprint) || !manifest.files || typeof manifest.files !== 'object'
    || Array.isArray(manifest.files) || !required.every(file => Object.hasOwn(manifest.files, file))) invalid()
  const actual = await inventory(directory)
  if (JSON.stringify(Object.keys(actual).sort()) !== JSON.stringify(Object.keys(manifest.files).sort())) invalid()
  for (const [file, value] of Object.entries(actual)) {
    if (manifest.files[file]?.size !== value.size || manifest.files[file]?.sha256 !== value.sha256) invalid()
  }
  for (const command of commands) if (!((await fs.stat(path.join(directory, 'bin', command))).mode & 0o111)) invalid()
  return { directory, manifest }
}

export async function prepareExecutionRuntime(root, { cache, signal, logger = console } = {}) {
  root = await fs.realpath(root)
  const configFile = path.join(root, 'scripts/execution/runtime.json'), config = JSON.parse(await fs.readFile(configFile, 'utf8'))
  const assets = config[process.platform + '-' + process.arch]
  if (process.platform !== 'linux' || !assets) throw new Error('尚无已固定的本平台执行后端资产。')
  const runtime = product.loadProductRuntime(root, { required: true, full: true })
  const vendor = path.join(root, 'crabot-core/vendor/opensandbox'), hash = createHash('sha256')
  for (const file of [configFile, fileURLToPath(import.meta.url), path.join(vendor, 'patch.py'), path.join(vendor, 'crabot_policy.py')]) hash.update(await fs.readFile(file))
  for (const name of (await fs.readdir(path.join(vendor, 'security'))).sort()) hash.update(await fs.readFile(path.join(vendor, 'security', name)))
  hash.update(runtime.manifest.input_fingerprint)
  const fingerprint = hash.digest('hex'), previous = await readExecutionRuntime(root)
  if (previous) {
    if (previous.manifest.input_fingerprint !== fingerprint) throw new Error('后端输入已改变；请在新的构建目录准备，不覆盖原载荷。')
    return previous
  }
  cache ??= path.join(root, '.desktop-build/downloads')
  const building = path.join(root, payload + '.building-' + randomUUID()), directory = path.join(building, 'payload')
  await fs.mkdir(building)
  await fs.mkdir(directory)
  // A failed private build remains available for diagnosis; only success publishes the final directory.
  const run = (command, args, options = {}) => runBounded(command, args, { signal, ...options })
  const source = path.join(building, 'source'), bin = path.join(directory, 'bin')
  await fs.mkdir(source);await fs.mkdir(bin)
  const upstream = await downloadProductAsset(assets.opensandbox, cache, { signal })
  await run('/usr/bin/tar', ['-xf', upstream, '-C', source, '--strip-components=1'])
  await run(runtime.executables.python, ['-I', path.join(vendor, 'patch.py'), '--source', source])
  const docker = await downloadProductAsset(assets.docker, cache, { signal })
  await run('/usr/bin/tar', ['-xf', docker, '-C', bin, '--strip-components=1'])
  await fs.copyFile(await downloadProductAsset(assets.slirp4netns, cache, { signal }), path.join(bin, 'slirp4netns'))
  await fs.chmod(path.join(bin, 'slirp4netns'), 0o755)
  await fs.cp(path.join(source, 'server/opensandbox_server'), path.join(directory, 'server/opensandbox_server'), { recursive: true })
  const uv = runtime.executables.uv, project = path.join(source, 'server'), requirements = path.join(directory, 'requirements.txt')
  let env = { ...product.productEnvironment(runtime, building), UV_PYTHON_DOWNLOADS: 'never', PYTHONDONTWRITEBYTECODE: '1', PYTHONNOUSERSITE: '1' }
  env = { ...env, ...await uvTransport(uv, root, env) }
  await run(uv, ['export', '--quiet', '--frozen', '--no-dev', '--no-emit-project', '--output-file', requirements], { cwd: project, env })
  const sourceIndex = await selectPackageSource('python', { logger, env })
  const packages = path.join(directory, 'python/site-packages')
  await withPackageSource(sourceIndex, (index, child, timeout) => run(uv, ['pip', 'sync', '--python', runtime.executables.python,
    '--target', packages, '--only-binary', ':all:', '--require-hashes', '--index', index, '--default-index', index, requirements],
  { cwd: project, env: child, timeout, captureError: true }), { env, logger })
  await fs.mkdir(path.join(directory, 'licenses'))
  await fs.copyFile(path.join(source, 'server/LICENSE'), path.join(directory, 'licenses/OpenSandbox-LICENSE'))
  await fs.writeFile(path.join(directory, 'licenses/SOURCES.json'), JSON.stringify({ versions: config.versions, assets }, null, 2) + '\n')
  for (const command of ['dockerd', 'slirp4netns']) await run(path.join(bin, command), ['--version'], { env, timeout: 10000 })
  await run(runtime.executables.python, ['-I', '-c', 'import sys;sys.path[:0]=sys.argv[1:];import uvicorn,docker,opensandbox_server', packages, path.join(directory, 'server')], { env, timeout: 10000 })
  const manifest = { schema_version: 1, platform: process.platform, arch: process.arch, versions: config.versions,
    input_fingerprint: fingerprint, files: await inventory(directory) }
  await fs.writeFile(path.join(directory, 'ready.json'), JSON.stringify(manifest) + '\n', { flag: 'wx' })
  await readDirectory(directory)
  await fs.rename(directory, path.join(root, payload))
  return { directory: path.join(root, payload), manifest }
}
